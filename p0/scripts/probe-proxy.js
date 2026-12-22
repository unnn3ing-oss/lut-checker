#!/usr/bin/env node
'use strict'
// P0: 半解析度代理檔（ProRes 422 Proxy 與 LT）檢查。只讀原檔；代理檔寫入暫存資料夾（--keep 時寫入 media/proxy/，同名會覆寫）。
// 代理檔只做縮放（area），不做色彩或範圍轉換。判定（10-bit 碼值）：
//   - 影格數 = 來源在同一時間窗內解碼出的影格數
//   - 時間對齊：Y 平面的平均絕對差，在同一幀最小（不可偏移 ±1 幀）
//   - 各平面平均差 ≤ 1 碼值
//   - Y 增益 cov(原檔, 代理檔) / var(原檔) 介於 0.98 與 1.02
//   - 代理檔解碼 ≥ 3 倍即時
// 影像接近平面（Y 變異 < 1）時，增益與時間對齊無法判定，整體判定為「無法判定」（平均差仍會判）。
// 色彩標記遺失只記為資訊（tags.lost）；App 一律從原檔讀取色彩標記。轉檔速度只記錄，不判定。
const fs = require('fs'), os = require('os'), path = require('path')
const { spawn } = require('child_process')
const { run, need, measure, files, save } = require('./common')
const FFMPEG = process.env.FFMPEG || 'ffmpeg', FFPROBE = process.env.FFPROBE || 'ffprobe'
const KEEP = process.argv.includes('--keep'), FULL = process.argv.includes('--full'), LT = process.argv.includes('--lt')
// 測試用：在 Linux 模擬 darwin 分支。VideoToolbox 編碼器換成 prores_ks；硬解在 Linux 上必定失敗，會走軟解退回。
const VT_SIM = !!process.env.P0_SIM_DARWIN
const DARWIN = os.platform() === 'darwin' || VT_SIM
const inputs = process.argv.slice(2).filter(a => !a.startsWith('--'))
if (!inputs.length) { console.error('用法：node probe-proxy.js <影片檔或資料夾>… [--keep] [--full] [--lt]'); process.exit(1) }
need(FFMPEG, 'brew install ffmpeg'); need(FFPROBE, 'brew install ffmpeg')
const version = run(FFMPEG, ['-version']).stdout.split('\n')[0]
if (!(Number((/version n?(\d+)/.exec(version) || [])[1]) >= 7)) { console.error('需要 FFmpeg 7 以上，目前：' + version); process.exit(1) }
const SECONDS = 10
const MIN_SPEED = 3 // 代理檔解碼速度（倍數即時）
const MAX_MEAN_DIFF = 1 // 各平面平均差上限（10-bit 碼值，取絕對值）
const GAIN_MIN = 0.98, GAIN_MAX = 1.02
// Y 變異（碼值²，以 16×16 區塊平均計）低於此值視為平面：增益與時間對齊無法判定。
// 注意：近乎無雜訊的靜態畫面，即使偏移一幀也量不出來，會判為平面或對齊通過。
const FLAT_VAR = 1
// 超亮／超暗：參考 8×8 區塊平均 ≥ 952 或 ≤ 52 的區塊；樣本不到全部 Y 的 0.05% 視為未測試；區塊平均差絕對值 > 3 碼值視為夾限
const HI_REF = 952, LO_REF = 52, CLIP_MIN_SHARE = 0.0005, CLIP_MEAN = 3
const PIX = 'yuv422p10le'
const HW_FORMAT = 'p210le' // hwdownload 輸出格式，對應 yuv422p10le
// 變體：ks = prores_ks（軟體，各平台）；vt = Apple prores_videotoolbox（僅 darwin）。LT 需 --lt。
const VARIANTS = [
  ...(DARWIN ? [{ key: 'apple', name: 'Proxy (Apple)', enc: 'vt', profile: 'proxy' }] : []),
  { key: 'proxy', name: 'Proxy (prores_ks)', enc: 'ks', profile: 0 },
  ...(LT ? [...(DARWIN ? [{ key: 'apple_lt', name: 'LT (Apple)', enc: 'vt', profile: 'lt' }] : []), { key: 'lt', name: 'LT (prores_ks)', enc: 'ks', profile: 1 }] : []),
]
// 色彩標記。primaries／transfer／matrix 由 setparams 寫在影格上（ProRes 編碼器忽略 -color_primaries 等選項）；
// range 必須用編碼器選項 -color_range 宣告，否則編碼器會把 pc 壓成 tv（實測 Y 平均偏移約 -7 碼值）。
const TAGS = [['color_primaries', 'color_primaries'], ['color_transfer', 'color_trc'], ['color_space', 'colorspace'], ['color_range', 'color_range']]
const declared = v => !!v && !['unknown', 'unspecified'].includes(v)
const PLANES = ['Y', 'Cb', 'Cr']
const win = FULL ? [] : ['-t', String(SECONDS)] // 輸入選項，須放在 -i 之前
let tempDir = null // 暫存資料夾：中斷時清掉
const cleanup = () => { if (!KEEP && tempDir) fs.rmSync(tempDir, { recursive: true, force: true }) }
process.on('SIGINT', () => { cleanup(); process.exit(130) })

// ffprobe 對 MPEG-TS 會把 stream 印兩次：只取第一次出現的值
const probe = (file, entries) => {
  const out = {}
  run(FFPROBE, ['-v', 'error', ...entries, '-of', 'default=noprint_wrappers=1', file]).stdout.split('\n').forEach(line => {
    const i = line.indexOf('=')
    if (i > 0 && !((line.slice(0, i)) in out)) out[line.slice(0, i)] = line.slice(i + 1).trim()
  })
  return out
}
const rate = r => { const [a, b] = (r || '').split('/').map(Number); return b ? a / b : NaN }
const half = n => 2 * Math.round(n / 4) // 寬高各取一半，取偶數
const filt = (W, H) => `scale=${W}:${H}:flags=area`
const tagFilter = src => {
  const kv = TAGS.filter(([k]) => k !== 'color_range' && declared(src[k])).map(([k, opt]) => `${opt}=${src[k]}`)
  return kv.length ? ',setparams=' + kv.join(':') : ''
}
// 來源在同一時間窗內解碼出的影格數（與轉檔、比對用同一組輸入選項）
function countDecoded(file) {
  const r = run(FFMPEG, ['-v', 'error', '-nostats', '-progress', 'pipe:1', ...win, '-noautorotate', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'null', '-'])
  const c = [...r.stdout.matchAll(/^frame=(\d+)/gm)]
  return c.length ? Number(c[c.length - 1][1]) : 0
}

// 單次轉檔。hw = true 時先試 VideoToolbox 硬解（失敗或影格不足由呼叫端改用軟解）。
// ks：range 以 -color_range 宣告（否則編碼器會壓縮 pc）。vt（Apple）：pc 來源只以 setparams=range=tv 改標記，不傳 -color_range；需 format=p210le 與 -allow_sw 1。
function transcodeOnce(file, out, src, W, H, v, hw) {
  const tags = tagFilter(src)
  const range = declared(src.color_range) ? ['-color_range', src.color_range] : []
  const map = ['-map', '0:v:0', ...(FULL ? ['-map', '0:a?', '-c:a', 'copy'] : [])]
  if (v.enc === 'ks') {
    return measure(FFMPEG, ['-v', 'error', '-nostats', ...win, '-noautorotate', '-i', file, ...map, '-vf', filt(W, H) + tags, '-fps_mode', 'passthrough',
      '-c:v', 'prores_ks', '-profile:v', String(v.profile), '-vendor', 'apl0', '-pix_fmt', PIX, ...range, '-y', out])
  }
  // Apple 變體：實機上全範圍（pc）來源經 VideoToolbox 會被抬高約 +64 碼值。改為只改標記、不改像素：
  // 濾鏡 setparams=range=tv（僅標記）並且不傳 -color_range。代理檔的 range 標記因此與 pc 來源不同（見 tags.lost）。
  const enc = VT_SIM ? ['-c:v', 'prores_ks', '-profile:v', v.profile === 'lt' ? '1' : '0', '-vendor', 'apl0', '-pix_fmt', PIX]
    : ['-c:v', 'prores_videotoolbox', '-profile:v', v.profile, '-allow_sw', '1']
  // 只有來源宣告了 range 才改標記（未宣告的來源不替它補上 tv 標記）
  const vf = filt(W, H) + ',format=p210le' + (declared(src.color_range) ? ',setparams=range=tv' : '') + tags
  return measure(FFMPEG, ['-v', 'error', '-nostats', ...win, ...(hw ? ['-hwaccel', 'videotoolbox'] : []), '-noautorotate', '-i', file, ...map,
    '-vf', vf, '-fps_mode', 'passthrough', ...enc, '-y', out])
}

// 逐幀讀取解碼後的原始影格（10-bit 4:2:2），不落地成檔案；結束或出錯時一律殺掉子行程
async function* rawFrames(args, size, procs) {
  const p = spawn(FFMPEG, ['-v', 'error', '-nostats', ...args, '-fps_mode', 'passthrough', '-pix_fmt', PIX, '-f', 'rawvideo', '-'], { stdio: ['ignore', 'pipe', 'ignore'] })
  procs.push(p)
  const exited = new Promise(r => p.on('close', r))
  try {
    let parts = [], len = 0
    for await (const c of p.stdout) {
      parts.push(c); len += c.length
      while (len >= size) {
        const all = Buffer.concat(parts, len)
        yield all.subarray(0, size)
        parts = [all.subarray(size)]; len = all.length - size
      }
    }
    if ((await exited) !== 0) throw new Error('FFmpeg 解碼失敗')
  } finally { p.kill('SIGKILL') }
}

// Y 平面平均絕對差（逐幀）
const mad = (a, b, N) => { let s = 0; for (let i = 0; i < N; i++) s += Math.abs(a[i] - b[i]); return s / N }

// 代理檔與「同一濾鏡處理的原檔」逐樣本比較
async function levels(refArgs, proxyArgs, W, H) {
  const size = 4 * W * H // 每張影格 Y + Cb + Cr，每樣本 2 bytes
  const counts = [W * H, (W / 2) * H, (W / 2) * H]
  const acc = counts.map(() => ({ sum: 0, sq: 0 }))
  const Y = { n: 0, sx: 0, sy: 0, sxx: 0, sxy: 0 } // 增益用：16×16 區塊平均
  // 超亮／超暗夾限檢查：原檔 Y ≥ 952 與 ≤ 52 兩區，代理檔是否夾在較窄的範圍
  const C = { hiN: 0, hiD: 0, loN: 0, loD: 0, refMin: 1023, refMax: 0, proMin: 1023, proMax: 0 }
  const al = { same: 0, prevRef: 0, nextRef: 0 } // 時間對齊：同幀、代理檔對上一幀原檔、代理檔對下一幀原檔
  const procs = []
  const ga = rawFrames(refArgs, size, procs), gb = rawFrames(proxyArgs, size, procs)
  let prevR = null, prevP = null, n = 0
  try {
    for (;;) {
      const [x, y] = await Promise.all([ga.next(), gb.next()])
      if (x.done || y.done) { if (x.done !== y.done) throw new Error('影格數不一致'); break }
      const r = new Uint16Array(new Uint8Array(x.value).buffer), p = new Uint16Array(new Uint8Array(y.value).buffer)
      // 原檔 Y 的真實極值（夾限前）；參考再夾到 ProRes 可儲存的 4–1019，避免飽和高光造成誤判
      for (let i = 0; i < W * H; i++) { const a = r[i]; if (a < C.refMin) C.refMin = a; if (a > C.refMax) C.refMax = a }
      for (let i = 0; i < r.length; i++) r[i] = Math.min(1019, Math.max(4, r[i]))
      let o = 0
      counts.forEach((c, k) => { for (let i = o; i < o + c; i++) { const d = p[i] - r[i]; acc[k].sum += d; acc[k].sq += d * d } o += c })
      for (let by = 0; by + 16 <= H; by += 16) for (let bx = 0; bx + 16 <= W; bx += 16) {
        let a = 0, b = 0
        for (let j = by; j < by + 16; j++) for (let i = j * W + bx, e = i + 16; i < e; i++) { a += r[i]; b += p[i] }
        a /= 256; b /= 256
        Y.n++; Y.sx += a; Y.sy += b; Y.sxx += a * a; Y.sxy += a * b
      }
      for (let i = 0; i < W * H; i++) { const b = p[i]; if (b < C.proMin) C.proMin = b; if (b > C.proMax) C.proMax = b }
      // 超亮／超暗夾限：以 8×8 區塊平均選區（參考區塊平均 ≥ 952 或 ≤ 52），累計 代理－參考 的區塊平均差
      for (let by = 0; by + 8 <= H; by += 8) for (let bx = 0; bx + 8 <= W; bx += 8) {
        let a = 0, b = 0
        for (let j = by; j < by + 8; j++) for (let i = j * W + bx, e = i + 8; i < e; i++) { a += r[i]; b += p[i] }
        a /= 64; b /= 64
        if (a >= HI_REF) { C.hiN += 64; C.hiD += 64 * (b - a) }
        if (a <= LO_REF) { C.loN += 64; C.loD += 64 * (b - a) }
      }
      al.same += mad(p, r, W * H)
      if (prevR) { al.prevRef += mad(p, prevR, W * H); al.nextRef += mad(prevP, r, W * H) }
      prevR = r; prevP = p; n++
    }
  } finally {
    procs.forEach(p => p.kill('SIGKILL'))
    await Promise.allSettled([ga.return(), gb.return()])
  }
  if (!n) throw new Error('沒有讀到影格')
  const meanDiff = {}, psnr = {}
  PLANES.forEach((name, k) => {
    const samples = counts[k] * n
    meanDiff[name] = +(acc[k].sum / samples).toFixed(3)
    const mse = acc[k].sq / samples
    psnr[name] = mse ? +(10 * Math.log10(1023 * 1023 / mse)).toFixed(2) : null // null 表示完全相同
  })
  const N = Y.n
  const mx = Y.sx / N, my = Y.sy / N
  const varRef = Y.sxx / N - mx * mx
  const gain = varRef > 0 ? (Y.sxy / N - mx * my) / varRef : null
  const alignment = n >= 2 ? { same: +(al.same / n).toFixed(3), prevRef: +(al.prevRef / (n - 1)).toFixed(3), nextRef: +(al.nextRef / (n - 1)).toFixed(3) } : null
  const total = W * H * n
  const region = (N, D, label) => {
    const share = N / total
    const meanDiff = N ? +(D / N).toFixed(3) : null
    const status = share < CLIP_MIN_SHARE ? 'untested' : Math.abs(D / N) > CLIP_MEAN ? 'clamped' : 'ok'
    return { label, count: N, share: +share.toFixed(5), meanDiff, status }
  }
  const clip = {
    hi: region(C.hiN, C.hiD, `≥${HI_REF}`), lo: region(C.loN, C.loD, `≤${LO_REF}`),
    refMin: C.refMin, refMax: C.refMax, proxyMin: C.proMin, proxyMax: C.proMax,
  }
  return { frames: n, meanDiff, psnr, varRefY: +varRef.toFixed(3), gainY: gain === null ? null : +gain.toFixed(4), alignment, clip }
}

// 解碼速度：與 probe-video 相同做法（含 hwdownload，硬解失敗不會無聲退回軟解）
function decodeBench(out, fps, hw) {
  const m = measure(FFMPEG, ['-v', 'error', '-nostats', '-progress', 'pipe:1', '-noautorotate', ...(hw ? ['-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld'] : []),
    '-i', out, '-map', '0:v:0', ...(hw ? ['-vf', 'hwdownload,format=' + HW_FORMAT] : []), '-fps_mode', 'passthrough', '-f', 'null', '-'])
  const counts = [...m.stdout.matchAll(/^frame=(\d+)/gm)]
  const frames = counts.length ? Number(counts[counts.length - 1][1]) : 0
  const decodeErrors = /error|invalid|corrupt|failed/i.test(m.stderr)
  return {
    ok: m.ok && !decodeErrors && frames > 0, frames, decodeErrors, stderrWarning: m.stderr.trim().length > 0,
    seconds: +m.seconds.toFixed(3), cpuSeconds: m.cpuSeconds === null ? null : +m.cpuSeconds.toFixed(3), speed: +(frames / m.seconds / fps).toFixed(2),
  }
}

async function checkVariant(file, src, idx, v, outDir, { W, H, fps, expected }) {
  const out = path.join(outDir, `${String(idx).padStart(3, '0')}_${path.parse(file).name}.${v.key}.mov`)
  // Apple 變體先試硬解；失敗（非零結束、有 stderr 或影格不足）改用軟解。參考影像一律為軟解。
  const attempts = v.enc === 'vt' ? [true, false] : [false]
  const log = []
  let tc = null, frames = NaN, seconds = 0, cpu = 0, cpuOk = true, decodePath = null
  for (const hw of attempts) {
    const t = transcodeOnce(file, out, src, W, H, v, hw)
    const f = t.ok && fs.existsSync(out) ? parseInt(run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', out]).stdout, 10) : NaN
    const path_ = hw ? 'hardware' : 'software'
    const warn = t.stderr.trim().length > 0
    const good = t.ok && !warn && f === expected
    log.push({ path: path_, ok: good, frames: Number.isNaN(f) ? null : f, seconds: +t.seconds.toFixed(3), stderrWarning: warn })
    // 只計入實際採用的那次嘗試的時間與 CPU
    seconds = t.seconds; cpuOk = t.cpuSeconds !== null; cpu = t.cpuSeconds || 0
    tc = t; frames = f; decodePath = path_
    if (good || !hw) break // 最後一次的輸出保留，讓後面的檢查給 FAIL
    fs.rmSync(out, { force: true })
  }
  const result = { name: v.name, transcode: { ok: tc.ok && fs.existsSync(out), decodePath, attempts: log, seconds: +seconds.toFixed(3), cpuSeconds: cpuOk ? +cpu.toFixed(3) : null } }
  if (!result.transcode.ok) return { ...result, verdict: 'FAIL', pass: false, reasons: ['轉檔失敗（未產生輸出）'], notes: [] }
  result.transcode.speed = +(frames / fps / seconds).toFixed(2)
  result.sizeMBPerMin = +((fs.statSync(out).size / 2 ** 20) / (frames / fps / 60)).toFixed(1)
  result.frames = frames
  const reasons = [] // 失敗原因（與內容無關的檢查，以及平面平均差）
  const notes = [] // 無法判定的原因
  const clipUntested = [] // 夾限區未測試：列印但不改變判定
  if (frames !== expected) reasons.push(`影格數 ${frames}，預期 ${expected}`)
  // 色彩標記：只記資訊，不進判定
  const pr = probe(out, ['-select_streams', 'v:0', '-show_entries', 'stream=color_range,color_space,color_transfer,color_primaries'])
  const declaredKeys = TAGS.map(([k]) => k).filter(k => declared(src[k]))
  const lost = declaredKeys.filter(k => pr[k] !== src[k])
  // 只記資訊，不進判定：ProRes MOV 不記錄 color_range，primaries／transfer／matrix 須三者俱全才寫入 colr
  result.tags = { declared: Object.fromEntries(declaredKeys.map(k => [k, src[k]])), preserved: lost.length === 0, lost,
    rangeRelabel: v.enc === 'vt' && src.color_range === 'pc' ? { source: src.color_range, proxy: 'tv', note: 'Apple 變體只改標記為 tv，像素未動；外部播放器會把這個代理檔當成 tv，App 必須使用原檔的 range' } : null,
    note: '代理檔不一定保留原檔標記（ProRes MOV 限制）；App 必須讀取原檔的色彩標記' }
  // 色階與時間對齊：代理檔 vs 同濾鏡處理的原檔（同一時間窗、--noautorotate）
  try {
    const lv = await levels(['-noautorotate', ...win, '-i', file, '-map', '0:v:0', '-vf', filt(W, H)], ['-noautorotate', '-i', out, '-map', '0:v:0'], W, H)
    const flat = lv.varRefY < FLAT_VAR
    result.levels = { meanDiff: lv.meanDiff, psnr: lv.psnr, varRefY: lv.varRefY, gainY: lv.gainY, alignment: lv.alignment, flat , clip: lv.clip }
    if (lv.frames !== expected) reasons.push(`比對影格 ${lv.frames}，預期 ${expected}`)
    PLANES.forEach(p => { if (Math.abs(lv.meanDiff[p]) > MAX_MEAN_DIFF) reasons.push(`${p} 平均差 ${lv.meanDiff[p]} 碼值，超過 ${MAX_MEAN_DIFF}`) })
    for (const k of ['hi', 'lo']) {
      const c = lv.clip[k]
      if (c.status === 'clamped') reasons.push(`原檔 Y ${c.label} 區被夾限：區塊平均差 ${c.meanDiff} 碼值，超過 ±${CLIP_MEAN}`)
      if (c.status === 'untested') clipUntested.push(`Y ${c.label} 未測試：樣本只佔 ${(c.share * 100).toFixed(3)}%（需 ≥ 0.05%）`)
    }
    if (flat) {
      notes.push(`影像接近平面（Y 變異 ${lv.varRefY} < ${FLAT_VAR}），增益與時間對齊無法判定`)
    } else {
      if (lv.gainY === null || lv.gainY < GAIN_MIN || lv.gainY > GAIN_MAX) reasons.push(`Y 增益 ${lv.gainY}，須在 ${GAIN_MIN}–${GAIN_MAX}`)
      const a = lv.alignment
      if (a && Math.min(a.prevRef, a.nextRef) < 0.8 * a.same) reasons.push(`時間偏移：Y 同幀差 ${a.same}，相鄰幀差 ${a.prevRef} / ${a.nextRef}`)
    }
  } catch (e) { reasons.push('色階比對失敗：' + e.message) }
  // 解碼速度：取成功路徑中最快者（與 probe-video 一致）
  const benches = { software: decodeBench(out, fps, false) }
  if (DARWIN) benches.videotoolbox = decodeBench(out, fps, true)
  result.decode = benches
  const speeds = Object.values(benches).filter(b => b.ok).map(b => b.speed)
  const best = speeds.length ? Math.max(...speeds) : 0
  result.decode.bestSpeed = best
  if (!(best >= MIN_SPEED)) reasons.push(`代理檔解碼 ${best}x，未達 ${MIN_SPEED}x`)
  if (!KEEP) fs.rmSync(out, { force: true }) // 代理檔在 --keep 時保留於 media/proxy/，否則隨暫存資料夾刪除
  const verdict = reasons.length ? 'FAIL' : notes.length ? 'UNDETERMINED' : 'PASS'
  return { ...result, verdict, pass: verdict === 'PASS', reasons, notes, clipUntested }
}

const LABEL = { PASS: 'PASS', FAIL: 'FAIL', UNDETERMINED: '無法判定' }

async function main() {
  const outDir = KEEP ? path.join(__dirname, '..', 'media', 'proxy') : fs.mkdtempSync(path.join(os.tmpdir(), 'p0-proxy-'))
  if (!KEEP) tempDir = outDir
  fs.mkdirSync(outDir, { recursive: true })
  const results = []
  try {
    let idx = 0
    // 略過 media/proxy（本工具的輸出），避免把代理檔當成原檔
    const list = files(inputs, /\.(mp4|mov|mxf|mkv|webm|m4v|avi|mts|m2ts)$/i).filter(f => !/[\\/]media[\\/]proxy[\\/]/.test(f))
    for (const file of list) {
      idx++
      const name = path.basename(file)
      const s = probe(file, ['-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,pix_fmt,avg_frame_rate,r_frame_rate,color_range,color_space,color_transfer,color_primaries'])
      const fps = rate(s.avg_frame_rate) || rate(s.r_frame_rate)
      if (!s.pix_fmt || !(fps > 0)) { results.push({ file: name, verdict: 'FAIL', pass: false, error: 'FFmpeg 無法讀取' }); console.log('FAIL', name, 'FFmpeg 無法讀取'); continue }
      const expected = countDecoded(file)
      const W = half(Number(s.width)), H = half(Number(s.height))
      const entry = { file: name, source: { codec: s.codec_name, pix_fmt: s.pix_fmt, width: Number(s.width), height: Number(s.height), fps: +fps.toFixed(3), tags: Object.fromEntries(TAGS.map(([k]) => k).filter(k => declared(s[k])).map(k => [k, s[k]])) }, proxy: { width: W, height: H }, expectedFrames: expected, window: FULL ? '全長' : `前 ${SECONDS} 秒` }
      entry.variants = []
      for (const v of VARIANTS) {
        const r = await checkVariant(file, s, idx, v, outDir, { W, H, fps, expected })
        entry.variants.push(r)
        const lv = r.levels, dec = r.decode
        const psnrY = lv ? (lv.psnr.Y === null ? '無差異' : lv.psnr.Y) : '—'
        console.log(`${LABEL[r.verdict]} ${name}  ${v.name} ${W}x${H}  轉檔 ${r.transcode.speed ?? '—'}x（CPU ${r.transcode.cpuSeconds ?? '未量到'} s）  讀取 ${r.transcode.decodePath ?? '—'}  ${r.sizeMBPerMin ?? '—'} MB/分  影格 ${r.frames ?? '—'}/${expected}  ` +
          `平均差 Y ${lv ? lv.meanDiff.Y : '—'} / Cb ${lv ? lv.meanDiff.Cb : '—'} / Cr ${lv ? lv.meanDiff.Cr : '—'} 碼值  增益 ${lv ? lv.gainY : '—'}  PSNR Y ${psnrY} dB  解碼 ${dec ? dec.bestSpeed : '—'}x`)
        r.reasons.forEach(t => console.log('     原因：' + t))
        r.notes.forEach(t => console.log('     註：' + t))
        r.clipUntested.forEach(t => console.log('     未測試：' + t + '（不代表通過）'))
        if (lv) console.log(`     夾限：超亮 ${lv.clip.hi.status} 區塊差 ${lv.clip.hi.meanDiff}；超暗 ${lv.clip.lo.status} 區塊差 ${lv.clip.lo.meanDiff}；原檔 ${lv.clip.refMin}–${lv.clip.refMax}，代理檔 ${lv.clip.proxyMin}–${lv.clip.proxyMax}`)
      }
      entry.pass = entry.variants.every(v => v.pass)
      entry.verdict = entry.variants.some(v => v.verdict === 'FAIL') ? 'FAIL' : entry.variants.some(v => v.verdict === 'UNDETERMINED') ? 'UNDETERMINED' : 'PASS'
      results.push(entry)
    }
  } finally {
    cleanup()
  }
  if (!results.length) console.log('沒有找到影片檔')
  else console.log('\n注意：代理檔遺失的色彩標記不影響判定。App 必須從原檔讀取色彩標記，不可從代理檔讀取。')
  if (KEEP) console.log('--keep：代理檔保留於 media/proxy/，同名檔案會被覆寫。')
  save('proxy.json', { ffmpeg: version, benchmark: `半解析度 ProRes 代理檔（${FULL ? '全長' : `前 ${SECONDS} 秒`}）；判定：影格數、時間對齊、平均差 ≤ ${MAX_MEAN_DIFF} 碼值、Y 增益 ${GAIN_MIN}–${GAIN_MAX}、解碼 ≥ ${MIN_SPEED}x；色彩標記遺失只記為資訊；轉檔速度只記錄`, keep: KEEP, results })
}
main().catch(e => { cleanup(); console.error('錯誤：' + e.message); process.exit(1) })
