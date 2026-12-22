'use strict'
// 媒體引擎：管理清單中每個檔案的播放路線（直接播原檔或代理檔），以及預覽畫面。
// 只用 Node 內建模組。項目（item）為純 JSON，不含絕對路徑；實際路徑只留在引擎內部。
// 測速一次只跑一個檔案；轉檔一次只跑一個檔案；測速期間暫停（SIGSTOP）正在進行的轉檔，測完再繼續（SIGCONT）。
const { EventEmitter } = require('events')
const crypto = require('crypto')
const fs = require('fs'), os = require('os'), path = require('path')
const { spawn } = require('child_process')
const route = require('./route/route')

const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const FRAME_MAX_W = 1280
const PHOTO = new Set(['arw', 'cr2', 'cr3', 'nef', 'raf', 'dng', 'orf', 'rw2', 'jpg', 'jpeg', 'png', 'tif', 'tiff', 'heic', 'heif'])
const RAW = new Set(['arw', 'cr2', 'cr3', 'nef', 'raf', 'dng', 'orf', 'rw2'])
const ROTATE_FILTER = { 90: 'transpose=2', 180: 'hflip,vflip', 270: 'transpose=1' } // 逆時針角度對應的 ffmpeg 濾鏡
const DECODE_WARN = '解碼時有警告輸出（影格數正確，檔案可能有損壞）'
const JUDGE_TEXT = { probe: '測速中（硬解與軟解）', remeasure: '第一次結果偏慢，再量一次', cached: '沿用先前的判斷' }
const ACTIVE = ['waiting', 'judging', 'queued', 'transcoding'] // waiting：等待測速；queued：已判斷，等待轉檔
const HOLD_TEXT = '播放中，測速等待播放結束'
const PLAY_WAIT = new Set(['waiting', 'judging']) // 這些狀態下還不能播放（判斷尚未完成）

// 依序執行的佇列：前一項完成後才執行下一項。已取消的項目會很快回傳，不會卡住後面的項目。
class Queue {
  constructor() { this.tail = Promise.resolve() }
  run(fn) {
    const p = this.tail.then(fn)
    this.tail = p.then(() => {}, () => {})
    return p
  }
}

const progressOf = (frame, expected, started) => {
  const percent = expected > 0 ? Math.min(100, Math.round((frame / expected) * 100)) : 0
  const elapsed = (Date.now() - started) / 1000
  const perSec = frame > 0 && elapsed > 0 ? frame / elapsed : 0
  const etaSec = perSec > 0 && expected > 0 ? Math.max(0, Math.round((expected - frame) / perSec)) : null
  return { frame, expected, percent, etaSec }
}

// 執行外部程式並收集二進位標準輸出（PNG 不能轉成字串）。children 供 close() 結束。
function runBin(children, cmd, args, { cwd } = {}) {
  return new Promise(resolve => {
    let child
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd }) } catch { return resolve({ code: -1, missing: true, stdout: Buffer.alloc(0), stderr: '' }) }
    children.add(child)
    const out = [], err = []
    child.stdout.on('data', d => out.push(d))
    child.stderr.on('data', d => err.push(d))
    let done = false
    const finish = r => { if (done) return; done = true; children.delete(child); resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString(), ...r }) }
    child.on('error', e => finish({ code: -1, missing: e.code === 'ENOENT' }))
    child.on('close', code => finish({ code, missing: false }))
  })
}

function coded(code, message) {
  const e = new Error(message)
  e.code = code
  return e
}

// 色彩資訊（預覽與播放共用）：一律回傳明確的範圍與矩陣，不交給 ffmpeg 的預設值。
// 範圍：只有 pc 是全範圍，其餘（含未標記）為 tv。矩陣：來源是 YUV 矩陣就照用（RGB 或未標記則依高度判斷）；
// 未標記時，高度 720 以上為 bt709，其餘為 bt601（smpte170m）。
const YUV_MATRIX = new Set(['bt709', 'bt470bg', 'smpte170m', 'smpte240m', 'bt2020nc', 'bt2020c', 'fcc'])
function colourOf(source) {
  const c = source && source.colour ? source.colour : {}
  const range = c.range === 'pc' ? 'pc' : 'tv'
  const tagged = YUV_MATRIX.has(c.space) ? c.space : null
  const space = tagged || (source && source.height >= 720 ? 'bt709' : 'smpte170m')
  return { range, space }
}

// 以 ffmpeg 取一張影格，寬度上限 1280，輸出 PNG。
// rotate：逆時針角度（代理檔用）；colour：來源的色彩範圍與色彩空間，代理檔要先宣告，才與原檔的預覽一致。
// plain：影片畫格用。不寫入原色域與傳遞特性（PNG 的 cICP／gAMA 等標記），瀏覽器就不會另外做色彩轉換，
// 讓靜態畫格與 WebGPU 播放的數值顯示一致（都以 sRGB 顯示 FFmpeg 轉出的 RGB）。
async function ffFrame(children, file, { rotate = 0, noAutorotate = false, colour = {}, plain = false }) {
  const setp = [colour.range ? `range=${colour.range}` : null, colour.space ? `colorspace=${colour.space}` : null,
    plain ? 'color_primaries=unknown' : null, plain ? 'color_trc=unknown' : null].filter(Boolean)
  const vf = [ROTATE_FILTER[rotate], setp.length ? `setparams=${setp.join(':')}` : null, `scale=w=min(${FRAME_MAX_W}\\,iw):h=-2`].filter(Boolean).join(',')
  const args = ['-v', 'error', ...(noAutorotate ? ['-noautorotate'] : []), '-i', file, '-map', '0:v:0', '-frames:v', '1',
    '-vf', vf, '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1']
  const r = await runBin(children, FFMPEG, args)
  if (r.code !== 0 || r.stdout.length === 0) throw coded('DECODE', '無法產生預覽畫面')
  return r.stdout
}

// RAW：用 simple_dcraw 取出內嵌預覽。在暫存資料夾內以符號連結操作，不會在原檔旁邊產生檔案。
// 找不到 simple_dcraw（LibRaw）時回傳 NEED_LIBRAW；RAW 沒有內嵌預覽時回傳 NO_PREVIEW。
async function rawFrame(children, file) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgl-raw-'))
  try {
    const name = 'src' + path.extname(file)
    fs.symlinkSync(file, path.join(tmp, name))
    const r = await runBin(children, process.env.SIMPLE_DCRAW || 'simple_dcraw', ['-e', name], { cwd: tmp })
    if (r.missing) throw coded('NEED_LIBRAW', '需要 LibRaw（simple_dcraw）才能預覽 RAW')
    const out = fs.readdirSync(tmp).find(n => n !== name && /\.(jpe?g|ppm|pgm|tiff?)$/i.test(n))
    if (r.code !== 0 || !out) throw coded('NO_PREVIEW', '此 RAW 沒有可用的內嵌預覽')
    return await ffFrame(children, path.join(tmp, out), {})
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// HEIC：macOS 用 sips 轉成 PNG，輸出在暫存資料夾，不在原檔旁邊。其他平台交給 ffmpeg 嘗試。
async function heicFrame(children, file) {
  if (process.platform !== 'darwin') return ffFrame(children, file, {})
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgl-heic-'))
  try {
    const out = path.join(tmp, 'frame.png')
    const r = await runBin(children, 'sips', ['-s', 'format', 'png', file, '--out', out])
    if (r.code !== 0 || !fs.existsSync(out)) throw coded('DECODE', '無法產生預覽畫面')
    return await ffFrame(children, out, {})
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// 項目的快照：remeasure 被取消時用來還原。若快照時是進行中的狀態，還原為「已取消」。
function snapshotOf(rec) {
  const active = ACTIVE.includes(rec.state)
  return {
    state: active ? 'cancelled' : rec.state,
    progress: active ? null : rec.progress,
    reason: active ? '已取消' : rec.reason,
    warning: active ? null : rec.warning,
    canBuildProxy: active ? !!(rec.judgement && rec.judgement.mode === 'proxy') : rec.canBuildProxy,
    proxy: rec.proxy,
    speeds: rec.speeds,
    source: rec.source,
    decisionCached: rec.decisionCached,
    proxyPath: rec.proxyPath,
    judgement: rec.judgement,
    stage: rec.stage,
  }
}

function createEngine(opts = {}) {
  const cacheDir = opts.cacheDir || route.defaultCacheDir()
  const probeFn = opts.probeFn
  const diskFreeFn = opts.diskFreeFn
  const ee = new EventEmitter()
  const items = new Map() // id -> 內部紀錄（含實際路徑，不對外）
  const byReal = new Map() // 真實路徑 -> id
  const measureQ = new Queue()
  const measureAborters = new Set() // 進行中的測速（hold 開始時中止，之後重新排隊）
  const transcodeQ = new Queue()
  const children = new Set() // 預覽用的子行程（close 時結束）
  let closed = false
  let measuring = false // 測速進行中：轉檔的 ffmpeg 暫停
  let held = false // 播放中（hold）：不開始新的測速，轉檔的 ffmpeg 暫停
  let holdWaiters = [] // 等待 hold 解除的測速
  let activeChild = null // 目前轉檔的 ffmpeg
  let pausedChild = null // 因測速或播放而暫停的轉檔 ffmpeg

  // 清掉中斷執行留下超過 24 小時的暫存檔（只動快取資料夾內符合格式的檔案）
  try { route.cleanLeftovers(cacheDir) } catch { /* 快取資料夾不可用時忽略 */ }

  const view = rec => ({
    id: rec.id,
    name: rec.name,
    state: rec.state,
    preview: rec.state === 'proxy' && rec.pref === 'proxy' ? 'proxy' : 'original',
    progress: rec.progress,
    reason: rec.reason,
    speeds: rec.speeds,
    source: rec.source,
    proxy: rec.proxy,
    decisionCached: rec.decisionCached,
    warning: rec.warning,
    canBuildProxy: rec.canBuildProxy,
  })
  const emit = rec => ee.emit('change', view(rec))
  // 寫入狀態並通知；pipeline 已被取消（signal 已中止）時不再寫入，避免舊工作覆蓋新狀態
  const put = (rec, sig, patch) => {
    if (sig.aborted) return
    Object.assign(rec, patch)
    emit(rec)
  }
  const need = id => {
    const rec = items.get(id)
    if (!rec) throw new Error('找不到此項目')
    return rec
  }
  const abortRec = (rec, reason) => {
    if (rec.ctl && !rec.ctl.signal.aborted) {
      rec.abortReason = reason
      rec.ctl.abort()
    }
  }
  // 開始一條新的 pipeline。fn 同步執行到第一個 await，所以狀態在呼叫者返回前就已寫入。
  const begin = (rec, fn) => {
    const ctl = new AbortController()
    rec.ctl = ctl
    let p
    try { p = Promise.resolve(fn(ctl.signal)) } catch (e) { p = Promise.reject(e) }
    rec.pipeline = p.then(
      () => { if (!ctl.signal.aborted) rec.snapshot = null },
      e => { if (!ctl.signal.aborted) put(rec, ctl.signal, { state: 'fallback', progress: null, canBuildProxy: !!(rec.judgement && rec.judgement.mode === 'proxy'), reason: '發生未預期的錯誤', warning: `內部錯誤（${(e && e.code) || 'UNKNOWN'}）` }) },
    )
    return rec.pipeline
  }

  // 轉檔的暫停規則：測速中或播放中，轉檔的 ffmpeg 都要暫停（SIGSTOP）；兩者都結束後才繼續（SIGCONT）。
  const shouldPause = () => measuring || held
  const syncPause = () => {
    if (shouldPause()) {
      const c = activeChild
      if (c && pausedChild !== c && c.exitCode === null && c.signalCode === null) {
        c.kill('SIGSTOP')
        pausedChild = c
      }
    } else if (pausedChild) {
      pausedChild.kill('SIGCONT')
      pausedChild = null
    }
  }
  // 轉檔的 ffmpeg 出現時記下；若正在測速或播放，立即暫停。
  const onChild = c => {
    activeChild = c
    c.once('close', () => {
      if (activeChild === c) activeChild = null
      if (pausedChild === c) pausedChild = null
    })
    if (shouldPause()) { c.kill('SIGSTOP'); pausedChild = c }
  }
  const pauseTranscode = () => { measuring = true; syncPause() }
  const resumeTranscode = () => { measuring = false; syncPause() }
  // 播放中不開始新的測速：等到 hold(false) 才繼續。
  // 取消（abort）也會解除等待，否則取消排隊中的測速會卡到播放結束。
  const whenUnheld = sig => new Promise(resolve => {
    if (!held || sig.aborted) return resolve()
    const done = () => { sig.removeEventListener('abort', done); resolve() }
    holdWaiters.push(done)
    sig.addEventListener('abort', done, { once: true })
  })
  const hold = on => {
    held = !!on
    if (held) for (const c of measureAborters) c.abort() // 播放開始：中止進行中的測速，播放結束後再重新測速
    syncPause()
    if (!held) { const ws = holdWaiters; holdWaiters = []; ws.forEach(w => w()) }
  }

  async function startBuild(rec, sig) {
    const j = rec.judgement
    rec.stage = 'transcode'
    rec.snapshot = null // 進入轉檔後，取消即為「已取消」並寫入旗標，不再還原重新測速前的狀態
    put(rec, sig, { state: 'queued', reason: '等待轉檔', progress: null, canBuildProxy: false, warning: null })
    const r = await transcodeQ.run(() => {
      if (sig.aborted) return { mode: 'cancelled' }
      const started = Date.now()
      let expected = null
      put(rec, sig, { state: 'transcoding', reason: '轉檔中', progress: progressOf(0, null, started) })
      return route.buildProxy(j, {
        signal: sig,
        diskFreeFn,
        onChild,
        onProgress: e => {
          if (e.stage === 'encode') { expected = e.expected; put(rec, sig, { progress: progressOf(e.frame, e.expected, started) }) }
          else if (e.stage === 'verify') put(rec, sig, { progress: progressOf(expected, expected, started) })
        },
      })
    })
    if (sig.aborted) return
    if (r.mode === 'proxy') {
      rec.proxyPath = r.playPath
      return put(rec, sig, {
        state: 'proxy', progress: null, reason: '代理檔已就緒，播放與預覽使用代理檔', canBuildProxy: false,
        proxy: { width: r.proxy.width, height: r.proxy.height, frames: r.proxy.frames, bytes: r.proxy.sizeBytes, reused: false },
        warning: r.decodeWarning ? DECODE_WARN : null,
      })
    }
    if (r.mode === 'fallback' && r.code === 'ENOSPC') {
      route.setNoProxy(j)
      return put(rec, sig, { state: 'no-proxy', progress: null, reason: '磁碟空間不足，未建立代理檔', canBuildProxy: true, warning: r.warning })
    }
    return put(rec, sig, { state: 'fallback', progress: null, reason: '代理檔建立失敗，改播原檔', canBuildProxy: true, warning: r.warning || null })
  }

  async function judgeAndBuild(rec, sig, fresh) {
    rec.stage = 'judge'
    if (rec.photo) return put(rec, sig, { state: 'photo', reason: rec.raw ? 'RAW 照片，不需測速' : '靜態照片，不需測速', canBuildProxy: false })
    put(rec, sig, { state: 'waiting', reason: held ? HOLD_TEXT : '排隊等待測速' })
    const j = await measureQ.run(async () => {
      for (;;) {
        if (sig.aborted) return null
        await whenUnheld(sig)
        if (sig.aborted) return null
        const hc = new AbortController()
        const link = () => hc.abort()
        sig.addEventListener('abort', link, { once: true })
        measureAborters.add(hc)
        let r
        pauseTranscode()
        try {
          put(rec, sig, { state: 'judging', reason: JUDGE_TEXT.probe })
          r = await route.judge(rec.originalPath, {
            cacheDir, signal: hc.signal, fresh, probeFn,
            onProgress: e => put(rec, sig, { reason: JUDGE_TEXT[e.stage] || rec.reason }),
          })
        } finally {
          resumeTranscode()
          measureAborters.delete(hc)
          sig.removeEventListener('abort', link)
        }
        if (!sig.aborted && hc.signal.aborted) { // 被播放中止：排隊等播放結束後重測
          put(rec, sig, { state: 'waiting', reason: HOLD_TEXT })
          continue
        }
        return r
      }
    })
    if (sig.aborted || !j) return
    rec.judgement = j
    const common = { speeds: j.speeds, source: j.source || null, decisionCached: !!j.decisionCached, reason: j.reason, proxy: null, progress: null }
    if (j.mode === 'unsupported') return put(rec, sig, { ...common, state: 'unsupported', warning: null, canBuildProxy: false })
    if (j.mode === 'direct-hw' || j.mode === 'direct-sw') {
      return put(rec, sig, { ...common, state: 'direct', warning: j.decodeWarning ? DECODE_WARN : null, canBuildProxy: false })
    }
    if (j.mode !== 'proxy') return
    const hit = route.lookupProxy(j)
    if (hit) {
      rec.proxyPath = hit.path
      return put(rec, sig, {
        ...common, state: 'proxy', canBuildProxy: false,
        proxy: { width: hit.width, height: hit.height, frames: hit.frames, bytes: hit.sizeBytes, reused: true },
        warning: hit.decodeWarning ? DECODE_WARN : null,
      })
    }
    if (route.hasNoProxy(j)) {
      return put(rec, sig, { ...common, state: 'no-proxy', reason: '已取消代理檔，需要時再手動建立', canBuildProxy: true, warning: null })
    }
    put(rec, sig, { ...common, canBuildProxy: false }) // 測速結果先寫入，排隊與取消後仍可看到
    await startBuild(rec, sig)
  }

  function addOne(p) {
    const abs = path.resolve(p)
    let real = abs
    try { real = fs.realpathSync(abs) } catch { /* 不存在的路徑照收，判斷時回報找不到檔案 */ }
    const existing = byReal.get(real)
    if (existing) {
      const rec = items.get(existing)
      // 取消後又沒有判斷結果的項目，重新開始
      if (rec.state === 'cancelled' && !rec.judgement) begin(rec, sig => judgeAndBuild(rec, sig, false))
      return view(rec)
    }
    const id = 'f' + crypto.createHash('sha256').update(real).digest('hex').slice(0, 12)
    const ext = path.extname(real).slice(1).toLowerCase()
    const rec = {
      id, name: path.basename(real), real, originalPath: real, pref: 'proxy',
      state: 'waiting', progress: null, reason: '', speeds: { hw: null, sw: null }, source: null, proxy: null,
      decisionCached: false, warning: null, canBuildProxy: false,
      photo: PHOTO.has(ext), raw: RAW.has(ext), judgement: null, stage: null, proxyPath: null,
      ctl: null, pipeline: null, snapshot: null,
    }
    items.set(id, rec)
    byReal.set(real, id)
    begin(rec, sig => judgeAndBuild(rec, sig, false))
    return view(rec)
  }

  async function cancel(id) {
    const rec = need(id)
    // 取消的是「重新測速」：還原到重新測速前的狀態
    if (rec.snapshot && ACTIVE.includes(rec.state)) {
      abortRec(rec, 'user')
      Object.assign(rec, rec.snapshot)
      rec.snapshot = null
      emit(rec)
    } else if (ACTIVE.includes(rec.state)) {
      const inTranscode = rec.stage === 'transcode' && rec.judgement && rec.judgement._p
      // 使用者取消轉檔（或正排隊等待轉檔）：記下旗標，之後不自動重建
      if (inTranscode) route.setNoProxy(rec.judgement)
      abortRec(rec, 'user')
      rec.state = 'cancelled'
      rec.progress = null
      rec.reason = '已取消'
      rec.warning = null
      rec.canBuildProxy = !!inTranscode
      emit(rec)
    }
    if (rec.pipeline) await rec.pipeline
    return view(rec)
  }

  function buildProxy(id) {
    const rec = need(id)
    const j = rec.judgement
    if (!j || j.mode !== 'proxy') return Promise.reject(new Error('此檔案不需要代理檔'))
    if (rec.state === 'proxy') return Promise.resolve(view(rec))
    if (ACTIVE.includes(rec.state)) return rec.pipeline.then(() => view(rec))
    route.clearNoProxy(j)
    rec.stage = 'transcode'
    rec.snapshot = null
    begin(rec, sig => startBuild(rec, sig)) // 同步進入，狀態立即變為 queued，不會重複轉檔
    return rec.pipeline.then(() => view(rec))
  }

  async function remeasure(id) {
    const rec = need(id)
    if (rec.photo) return view(rec)
    if (!rec.snapshot) rec.snapshot = snapshotOf(rec)
    abortRec(rec, 'restart')
    begin(rec, sig => judgeAndBuild(rec, sig, true))
    await rec.pipeline
    return view(rec)
  }

  async function deleteProxy(id) {
    const rec = need(id)
    const j = rec.judgement
    if (!j || j.mode !== 'proxy') throw new Error('此檔案沒有代理檔可刪除')
    if (ACTIVE.includes(rec.state)) await cancel(id)
    route.removeProxy(j)
    route.setNoProxy(j)
    rec.snapshot = null
    rec.proxyPath = null
    rec.state = 'no-proxy'
    rec.proxy = null
    rec.progress = null
    rec.warning = null
    rec.reason = '代理檔已刪除，需要時再手動建立'
    rec.canBuildProxy = true
    emit(rec)
    return view(rec)
  }

  async function remove(id) {
    const rec = need(id)
    abortRec(rec, 'remove')
    items.delete(id) // 先從清單移除，再等待工作結束
    byReal.delete(rec.real)
    if (rec.pipeline) await rec.pipeline
    return true
  }

  // 播放用的來源（只在主程序使用，路徑不會送到 renderer）。判斷尚未完成時拋出 NOT_READY。
  function playSource(id) {
    const rec = need(id)
    if (rec.photo) throw coded('PHOTO', '靜態照片沒有影片播放')
    if (PLAY_WAIT.has(rec.state)) throw coded('NOT_READY', '判斷完成後才能播放')
    if (!rec.source || !rec.judgement || rec.state === 'unsupported') throw coded('UNSUPPORTED', '此檔案無法播放')
    const colour = colourOf(rec.source)
    if (rec.pref === 'proxy' && rec.state === 'proxy' && rec.proxyPath && rec.proxy) {
      return {
        id: rec.id, kind: 'proxy', path: rec.proxyPath, rotate: rec.source.rotation || 0, colour,
        width: rec.proxy.width, height: rec.proxy.height, fps: rec.source.fps, hardware: false,
      }
    }
    return {
      id: rec.id, kind: 'original', path: rec.originalPath, rotate: rec.source.rotation || 0, colour,
      width: rec.source.width, height: rec.source.height, fps: rec.source.fps, hardware: rec.judgement.mode === 'direct-hw',
    }
  }

  function setPreview(id, mode) {
    if (mode !== 'original' && mode !== 'proxy') throw new Error('預覽只能是 original 或 proxy')
    const rec = need(id)
    rec.pref = mode
    emit(rec)
    return view(rec)
  }

  async function frame(id) {
    const rec = need(id)
    const v = view(rec)
    if (rec.photo) {
      if (rec.raw) return rawFrame(children, rec.originalPath)
      if (['.heic', '.heif'].includes(path.extname(rec.originalPath).toLowerCase())) return heicFrame(children, rec.originalPath)
      return ffFrame(children, rec.originalPath, {})
    }
    if (v.preview === 'proxy' && rec.proxyPath) {
      const rotate = rec.source ? rec.source.rotation : 0
      return ffFrame(children, rec.proxyPath, { rotate, noAutorotate: true, colour: colourOf(rec.source), plain: true })
    }
    return ffFrame(children, rec.originalPath, { colour: colourOf(rec.source), plain: true })
  }

  function add(paths) {
    if (closed) throw new Error('引擎已關閉')
    return paths.map(addOne)
  }

  async function close() {
    closed = true
    const pending = []
    for (const rec of items.values()) {
      abortRec(rec, 'close')
      if (rec.pipeline) pending.push(rec.pipeline)
    }
    if (activeChild) { activeChild.kill('SIGCONT'); activeChild.kill('SIGKILL') }
    for (const c of children) { c.kill('SIGCONT'); c.kill('SIGKILL') }
    await Promise.all(pending)
  }

  return Object.assign(ee, {
    add, list: () => Array.from(items.values(), view), cancel, buildProxy, remeasure, deleteProxy, remove, setPreview, frame, close,
    hold, playSource,
  })
}

module.exports = { createEngine }
