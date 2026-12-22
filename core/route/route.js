'use strict'
// 播放路由：決定直接播原檔（硬解或軟解），或先建立半解析度代理檔。只用 Node 內建模組，不依賴 Electron。
// 代理檔不保證色彩標記與旋轉：App 一律從原檔讀取（result.source），匯出也要從 result.originalPath 進行。
// 判斷（judge）與建檔（buildProxy）分開，讓 engine 可以在一個檔案轉檔時，繼續判斷其他檔案。
const { spawn } = require('child_process')
const crypto = require('crypto')
const fs = require('fs'), os = require('os'), path = require('path')

const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const FFPROBE = process.env.FFPROBE || 'ffprobe'
const HW_MIN_SPEED = 1.5 // 硬解速度須達影格率的倍數，才直接播原檔
const SW_MIN_SPEED = 2 // 軟解速度須達影格率的倍數，才直接播原檔
const BENCH_SECONDS = 3 // 測速只解前 3 秒，縮短開啟檔案的時間
const MIN_FRAME_SHARE = 0.9 // 測速時解出的影格不到預期的 90% 視為失敗
const PROXY_VERSION = 2 // 代理檔的設定改變時遞增，舊快取會自動失效（v2：清掉旋轉矩陣）
// 建檔前的磁碟空間估計：每像素每影格 0.12 位元組（ProRes proxy 實測約 0.09 至 0.1，略為保留餘量），另保留 1 GB
const PROXY_BYTES_PER_PIXEL = 0.12
const DISK_RESERVE = 1024 ** 3
// hwdownload 輸出格式（對應 ffmpeg 的 pix_fmt 名稱）；沒有對應的格式不做硬解測試
const HW_FORMAT = {
  yuv420p: 'nv12', yuvj420p: 'nv12', yuv420p10le: 'p010le', yuv420p12le: 'p012le',
  yuv422p: 'nv16', yuvj422p: 'nv16', yuv422p10le: 'p210le', yuv422p12le: 'p212le',
  yuv444p: 'nv24', yuvj444p: 'nv24', yuv444p10le: 'p410le', yuv444p12le: 'p412le',
}
const TAG_OPTS = { primaries: 'color_primaries', transfer: 'color_trc', space: 'colorspace' }
// 錯誤代碼對應的中文說明。路徑與系統訊息不寫入結果，只用代碼。
const CODE_TEXT = {
  TRANSCODE: '轉檔失敗', COUNT: '影格數與原檔不符', DECODE: '原檔無法解碼', ENOTDIR: '快取路徑不可用',
  EACCES: '快取資料夾無法寫入', EPERM: '快取資料夾無法寫入', ENOSPC: '磁碟空間不足', UNKNOWN: '未知錯誤', ABORTED: '已取消',
}

const running = new Set() // 執行中的 FFmpeg 子行程（SIGINT 時一併結束）
const partials = new Set() // 轉檔中的暫存檔（SIGINT 時刪除）
const inflight = new Map() // 同一快取鍵的轉檔工作：同時發出的請求共用一份
const declared = v => !!v && v !== 'unknown' && v !== 'unspecified'
const pick = v => (declared(v) ? v : null)
const rate = r => { const [a, b] = String(r || '').split('/').map(Number); return b ? a / b : NaN }
const half = n => 2 * Math.round(n / 4) // 寬高各取一半，取偶數
const lastFrame = text => { const c = [...String(text).matchAll(/^frame=(\d+)/gm)]; return c.length ? Number(c[c.length - 1][1]) : 0 }
// ffprobe 的 csv 輸出在有旋轉資訊時會帶尾隨逗號（例如 "72,"），所以用 parseInt
const parseCount = text => parseInt(String(text).split('\n')[0], 10) || 0
const hwFormat = pix => HW_FORMAT[pix] || null
const isNoSpace = text => /No space left on device|ENOSPC/i.test(String(text))
// 回傳逆時針旋轉角度（0／90／180／270），與 ffprobe 的 side_data rotation 同號（ffprobe 輸出為 -90 時即 270）。
// 舊式 rotate 標籤是順時針角度，所以取負號後統一成逆時針。
const rotationOf = s => {
  const side = (s.side_data_list || []).find(d => d.rotation !== undefined)
  const ccw = side ? Number(side.rotation) : s.tags && s.tags.rotate !== undefined ? -Number(s.tags.rotate) : 0
  return ((Math.round(ccw) % 360) + 360) % 360
}

// 純函式：依硬解與軟解的測速結果決定路線。hw 為 null 表示沒有硬解測試（非 macOS）。
function decide({ hw, sw }) {
  if (hw && hw.ok && hw.speed >= HW_MIN_SPEED) return 'direct-hw'
  if (sw && sw.ok && sw.speed >= SW_MIN_SPEED) return 'direct-sw'
  if ((hw && hw.ok) || (sw && sw.ok)) return 'proxy'
  return 'unsupported'
}

function explain(decision, { hw, sw }) {
  const hwText = hw && hw.ok ? `硬解 ${hw.speed}x` : '硬解不可用'
  const swText = sw && sw.ok ? `軟解 ${sw.speed}x` : '軟解不可用'
  if (decision === 'direct-hw') return `${hwText}，達 ${HW_MIN_SPEED}x，直接播放原檔`
  if (decision === 'direct-sw') return `${hwText}（未達 ${HW_MIN_SPEED}x 或不可用），${swText} 達 ${SW_MIN_SPEED}x，直接播放原檔`
  if (decision === 'proxy') return `${hwText}，${swText}，皆未達直接播放門檻，改用半解析度代理檔`
  return '硬解與軟解都無法解碼此檔案'
}

// 轉檔指令（純函式）。Apple（darwin）：全範圍來源只改標記（setparams=range=tv），不傳 -color_range，
// 因為實機上 pc 來源經 VideoToolbox 會被抬高約 +64 碼值。其他平台：prores_ks，range 以 -color_range 宣告。
// -display_rotation:v:0 0 是輸入選項：清掉來源的旋轉矩陣，代理檔的像素保持未旋轉，旋轉角度由 source.rotation 提供。
function transcodeArgs({ platform, input, out, info, W, H, hwDecode }) {
  const c = info.colour
  const apple = platform === 'darwin'
  const kv = [...(apple && c.range ? ['range=tv'] : []), ...Object.entries(TAG_OPTS).filter(([k]) => c[k]).map(([k, opt]) => `${opt}=${c[k]}`)]
  const vf = [`scale=${W}:${H}:flags=area`, ...(apple ? ['format=p210le'] : []), ...(kv.length ? [`setparams=${kv.join(':')}`] : [])].join(',')
  const hwIn = apple && hwDecode ? ['-hwaccel', 'videotoolbox'] : []
  const enc = apple
    ? ['-c:v', 'prores_videotoolbox', '-profile:v', 'proxy', '-allow_sw', '1']
    : ['-c:v', 'prores_ks', '-profile:v', '0', '-vendor', 'apl0', '-pix_fmt', 'yuv422p10le', ...(c.range ? ['-color_range', c.range] : [])]
  return ['-v', 'error', '-nostats', '-progress', 'pipe:1', ...hwIn, '-noautorotate', '-display_rotation:v:0', '0', '-i', input,
    '-map', '0:v:0', '-map', '0:a?', '-c:a', 'copy', '-vf', vf, '-fps_mode', 'passthrough', ...enc, '-f', 'mov', '-y', out]
}

// 執行外部程式，回傳結束碼、標準輸出、標準錯誤（只在內部用，不寫入結果）、耗時（秒）。
// missing 表示找不到執行檔。aborted 表示由 signal 終止（子行程以 SIGKILL 結束後才回傳）。
// onSpawn(child) 讓呼叫者取得子行程（engine 用來暫停轉檔）。
function runTool(cmd, args, onStdout, signal, onSpawn) {
  return new Promise(resolve => {
    if (signal && signal.aborted) return resolve({ stdout: '', stderr: '', seconds: 0, code: -1, missing: false, aborted: true })
    const t0 = Date.now()
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    running.add(child)
    if (onSpawn) onSpawn(child)
    let stdout = '', stderr = '', killed = false
    child.stdout.on('data', d => { const s = d.toString(); stdout += s; if (onStdout) onStdout(s) })
    child.stderr.on('data', d => { stderr += d })
    // 先 SIGCONT 再 SIGKILL：被 SIGSTOP 暫停的行程也能確實結束
    const onAbort = () => { killed = true; child.kill('SIGCONT'); child.kill('SIGKILL') }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    let done = false
    const finish = r => {
      if (done) return
      done = true
      running.delete(child)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve({ stdout, stderr, seconds: (Date.now() - t0) / 1000, aborted: killed, ...r })
    }
    child.on('error', e => finish({ code: -1, missing: e.code === 'ENOENT' }))
    child.on('close', code => finish({ code, missing: false }))
  })
}

// 執行檔是否存在，以及 ffmpeg 版本字串（判斷紀錄的快取鍵用）。每個行程只查一次，約幾十毫秒。
let toolPromise = null
function toolInfo() {
  if (!toolPromise) {
    toolPromise = (async () => {
      for (const cmd of [FFMPEG, FFPROBE]) if ((await runTool(cmd, ['-version'])).missing) return { missing: true, version: null }
      const v = await runTool(FFMPEG, ['-version'])
      return { missing: false, version: (v.stdout.split('\n')[0] || '').trim() }
    })()
    // 找不到執行檔的結果不留在記憶體裡，下次呼叫會重新檢查
    toolPromise.then(r => { if (r.missing) toolPromise = null })
  }
  return toolPromise
}

// 整個檔案的 packet 數（視訊一個 packet 一張影格）；seconds 有值時只數前幾秒
async function countPackets(file, seconds, signal) {
  const r = await runTool(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-count_packets',
    ...(seconds ? ['-read_intervals', `%+${seconds}`] : []), '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file], undefined, signal)
  return parseCount(r.stdout)
}

// 整段來源解出的影格數；只在 packet 數與代理檔影格數不一致時才用，失敗回傳 -1
async function countDecoded(file, signal) {
  const r = await runTool(FFMPEG, ['-v', 'error', '-nostats', '-progress', 'pipe:1', '-noautorotate', '-i', file, '-map', '0:v:0',
    '-fps_mode', 'passthrough', '-f', 'null', '-'], undefined, signal)
  return r.code === 0 ? lastFrame(r.stdout) : -1
}

// 測速：只解前 BENCH_SECONDS 秒。hwFmt 有值時走 VideoToolbox 硬解（hwdownload 取回像素）。
// 硬解要求標準錯誤完全沒有輸出；軟解只要影格數足夠即可，有輸出則記為 warning（資料可能有損壞）。
async function bench(file, { fps, expected, hwFmt, signal }) {
  const hwIn = hwFmt ? ['-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld'] : []
  const r = await runTool(FFMPEG, ['-v', 'error', '-nostats', '-progress', 'pipe:1', ...hwIn, '-noautorotate', '-t', String(BENCH_SECONDS), '-i', file,
    '-map', '0:v:0', ...(hwFmt ? ['-vf', `hwdownload,format=${hwFmt}`] : []), '-fps_mode', 'passthrough', '-f', 'null', '-'], undefined, signal)
  const frames = lastFrame(r.stdout)
  const warning = r.stderr.trim() !== ''
  const enough = r.code === 0 && expected > 0 && frames >= MIN_FRAME_SHARE * expected
  return { ok: enough && !(hwFmt && warning), warning, frames, expected, speed: frames > 0 && r.seconds > 0 ? +(frames / r.seconds / fps).toFixed(2) : null }
}

// 探測：串流資訊，以及前幾秒的硬解（僅 macOS）與軟解測速。失敗時 ok 為 false，不丟例外。
async function probe(file, { signal } = {}) {
  const fail = error => ({ ok: false, error, info: null, hw: null, sw: null })
  const meta = await runTool(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_streams', '-of', 'json', file], undefined, signal)
  let s = null
  try { s = JSON.parse(meta.stdout).streams[0] } catch { s = null }
  if (!s) return fail('無法讀取影像串流（不是影片檔，或檔案已損壞）')
  const fps = rate(s.avg_frame_rate) || rate(s.r_frame_rate)
  if (!s.pix_fmt || !(fps > 0)) return fail('無法讀取影格率或像素格式')
  const info = {
    codec: s.codec_name, profile: s.profile || null, pixFmt: s.pix_fmt, width: Number(s.width), height: Number(s.height),
    fps: +fps.toFixed(3), rotation: rotationOf(s),
    colour: { primaries: pick(s.color_primaries), transfer: pick(s.color_transfer), space: pick(s.color_space), range: pick(s.color_range) },
  }
  const expected = await countPackets(file, BENCH_SECONDS, signal)
  const hwFmt = os.platform() === 'darwin' ? hwFormat(s.pix_fmt) : null
  const hw = hwFmt ? await bench(file, { fps, expected, hwFmt, signal }) : null
  const sw = await bench(file, { fps, expected, hwFmt: null, signal })
  return { ok: true, error: null, info, hw, sw }
}

function defaultCacheDir(platform = os.platform(), home = os.homedir(), env = process.env) {
  const base = platform === 'darwin' ? path.join(home, 'Library', 'Caches') : env.XDG_CACHE_HOME || path.join(home, '.cache')
  return path.join(base, 'ColorGradeLab', 'proxy')
}

// 快取鍵：真實路徑 + 大小 + 修改時間 + 編碼設定。同一檔案換了內容或設定，就不會誤用舊代理檔。
function cacheKey({ real, size, mtimeMs, settings }) {
  return crypto.createHash('sha256').update(JSON.stringify({ real, size, mtimeMs, settings })).digest('hex').slice(0, 32)
}

// 每次轉檔用唯一的暫存檔名（行程編號 + 隨機值），同一快取鍵的並行工作不會互相覆寫
// 格式：<32 位十六進位鍵>.<行程編號>.<8 位十六進位>.<partial.mov 或 json.tmp>，清理只認這個格式
function uniqueName(dir, key, ext) {
  return path.join(dir, `${key}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.${ext}`)
}
function partialPath(cacheDir, key) {
  return uniqueName(cacheDir, key, 'partial.mov')
}

// 快取命中：代理檔與紀錄檔都在，且大小與紀錄相符
function reuse(dir, key) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, key + '.json'), 'utf8'))
    const mov = path.join(dir, key + '.mov')
    if (fs.statSync(mov).size === m.sizeBytes) return { ...m, path: mov }
  } catch { /* 沒有有效快取 */ }
  return null
}

// 刪除暫存檔；清理失敗（例如快取路徑不可用）不可丟出例外
function rmQuiet(file) {
  try { fs.rmSync(file, { force: true }) } catch { /* 忽略 */ }
}

// 目前路徑所在磁碟的可用位元組數；路徑不存在時往上找到存在的資料夾。查不到回傳 null（不擋轉檔）。
function freeBytes(dir) {
  let d = path.resolve(dir)
  for (;;) {
    try { const st = fs.statfsSync(d); return st.bavail * st.bsize } catch {
      const up = path.dirname(d)
      if (up === d) return null
      d = up
    }
  }
}
// 代理檔所需空間的上限估計（影格數 × 寬 × 高 × 每像素位元組 + 保留空間）
const estimateProxyBytes = (frames, W, H) => Math.ceil(frames * W * H * PROXY_BYTES_PER_PIXEL) + DISK_RESERVE

// 判斷紀錄：同一檔案（真實路徑、大小、修改時間）在相同規則與 ffmpeg 版本下，不必重新測速。
const DECISION_VERSION = 2 // 判斷規則或測速方法改變時遞增（v2：代理檔判斷會量兩次）
const DECISIONS = ['direct-hw', 'direct-sw', 'proxy']
function decisionKey({ real, size, mtimeMs, ffmpeg }) {
  const thresholds = { HW_MIN_SPEED, SW_MIN_SPEED, BENCH_SECONDS, MIN_FRAME_SHARE }
  return crypto.createHash('sha256').update(JSON.stringify({ v: DECISION_VERSION, real, size, mtimeMs, thresholds, ffmpeg })).digest('hex').slice(0, 32)
}
// 讀不到、格式不對或版本不同都視為沒有紀錄
function readDecision(dir, dkey) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, dkey + '.decision.json'), 'utf8'))
    const ok = r && r.v === DECISION_VERSION && DECISIONS.includes(r.decision) && r.info && r.info.colour && r.speeds && typeof r.reason === 'string'
      && (r.decision !== 'proxy' || (r.info.width > 0 && r.info.height > 0))
    return ok ? r : null
  } catch { return null }
}
// 先寫唯一暫存檔再改名（原子寫入）；寫不進去就不快取，不影響結果
function writeDecision(dir, dkey, record) {
  const tmp = uniqueName(dir, dkey, 'json.tmp')
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify({ v: DECISION_VERSION, ...record }, null, 2))
    fs.renameSync(tmp, path.join(dir, dkey + '.decision.json'))
  } catch { rmQuiet(tmp) }
}

// 「不要自動重建代理檔」旗標：使用者取消、刪除代理檔，或磁碟空間不足之後設定。鍵與判斷紀錄相同。
const noProxyFile = j => path.join(j._p.cacheDir, j._p.dkey + '.no-proxy')
function setNoProxy(j) {
  try {
    fs.mkdirSync(j._p.cacheDir, { recursive: true })
    fs.writeFileSync(noProxyFile(j), JSON.stringify({ v: 1, at: new Date().toISOString() }))
  } catch { /* 寫不進去時下次仍會自動建立，可接受 */ }
}
const hasNoProxy = j => !!j._p && fs.existsSync(noProxyFile(j))
const clearNoProxy = j => rmQuiet(noProxyFile(j))

const LEFTOVER_AGE_MS = 24 * 3600 * 1000
// 清除中斷執行留下的暫存檔（超過 24 小時）。只看快取資料夾本身，只動 *.partial.mov 與 *.json.tmp。
function cleanLeftovers(dir, now = Date.now()) {
  let names = []
  try { names = fs.readdirSync(dir) } catch { return 0 }
  let n = 0
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.\d+\.[0-9a-f]{8}\.(partial\.mov|json\.tmp)$/.test(name)) continue
    const f = path.join(dir, name)
    try {
      const st = fs.statSync(f)
      if (st.isFile() && now - st.mtimeMs > LEFTOVER_AGE_MS) { fs.rmSync(f); n++ }
    } catch { /* 忽略 */ }
  }
  return n
}

class RouteError extends Error {
  constructor(code) { super(code); this.code = code }
}

// 轉檔到暫存檔。先試硬解（僅在探測時硬解成功才試），失敗改軟解。
// 影格數須與 packet 數相同；不同時才以整段解碼數驗證。Error 只帶代碼，不帶訊息。
async function encodeProxy(file, info, { platform, hwAllowed, partial, packets, onProgress, signal, onChild }) {
  const W = half(info.width), H = half(info.height)
  const attempts = platform === 'darwin' && hwAllowed ? [true, false] : [false]
  for (const hwDecode of attempts) {
    if (signal && signal.aborted) throw new RouteError('ABORTED')
    onProgress({ stage: 'encode', frame: 0, expected: packets })
    const r = await runTool(FFMPEG, transcodeArgs({ platform, input: file, out: partial, info, W, H, hwDecode }), chunk => {
      const m = /frame=(\d+)/.exec(chunk)
      if (m) onProgress({ stage: 'encode', frame: Number(m[1]), expected: packets })
    }, signal, onChild)
    if (r.aborted) { rmQuiet(partial); throw new RouteError('ABORTED') }
    if (isNoSpace(r.stderr)) { rmQuiet(partial); throw new RouteError('ENOSPC') }
    // 硬解嘗試：標準錯誤必須完全沒有輸出；軟解嘗試：有輸出只記為 warning
    const warning = r.stderr.trim() !== ''
    if (r.code !== 0 || (hwDecode && warning)) { rmQuiet(partial); continue }
    onProgress({ stage: 'verify' })
    const frames = await runTool(FFPROBE, ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', partial], undefined, signal)
      .then(x => parseCount(x.stdout))
    if (signal && signal.aborted) { rmQuiet(partial); throw new RouteError('ABORTED') }
    if (frames !== packets) {
      const decoded = await countDecoded(file, signal)
      if (signal && signal.aborted) { rmQuiet(partial); throw new RouteError('ABORTED') }
      if (decoded !== frames) { rmQuiet(partial); continue }
    }
    return { frames, decodePath: hwDecode ? 'hardware' : 'software', decodeWarning: warning, W, H }
  }
  throw new RouteError('TRANSCODE')
}

// 轉檔並寫入快取。永不丟例外，失敗回傳代碼。取消時子行程已結束、暫存檔已刪除才回傳。
async function buildAndStore(j, { signal, onProgress, diskFreeFn, onChild }) {
  const p = j._p
  const { cacheDir, proxyKey: key, platform, info, hwOk } = p
  const partial = partialPath(cacheDir, key)
  let mov = null
  partials.add(partial)
  try {
    fs.mkdirSync(cacheDir, { recursive: true })
    const packets = await countPackets(j.originalPath, undefined, signal)
    if (signal && signal.aborted) throw new RouteError('ABORTED')
    const free = diskFreeFn(cacheDir)
    if (free !== null && free < estimateProxyBytes(packets, half(info.width), half(info.height))) throw new RouteError('ENOSPC')
    const built = await encodeProxy(j.originalPath, info, { platform, hwAllowed: hwOk, partial, packets, onProgress, signal, onChild })
    mov = path.join(cacheDir, key + '.mov')
    fs.renameSync(partial, mov)
    partials.delete(partial)
    const manifest = { frames: built.frames, decodePath: built.decodePath, width: built.W, height: built.H, sizeBytes: fs.statSync(mov).size, decodeWarning: built.decodeWarning }
    const tmp = uniqueName(cacheDir, key, 'json.tmp')
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2))
    fs.renameSync(tmp, path.join(cacheDir, key + '.json'))
    onProgress({ stage: 'done' })
    return { ok: true, manifest: { ...manifest, path: mov }, decodeWarning: built.decodeWarning }
  } catch (e) {
    rmQuiet(partial)
    partials.delete(partial)
    if (mov) rmQuiet(mov) // 成品已改名但紀錄寫入失敗：不留下沒有紀錄的代理檔
    if (signal && signal.aborted) return { ok: false, code: 'ABORTED' }
    const code = e instanceof RouteError ? e.code : /^E[A-Z]+$/.test(e && e.code) ? e.code : 'UNKNOWN'
    return { ok: false, code }
  }
}

// 同一快取鍵的轉檔共用一份。每個呼叫者取消時自己先回傳 ABORTED；最後一位呼叫者取消時才真正終止工作，
// 並等工作清理完（子行程結束、暫存檔刪除）才回傳。
function joinJob(key, make, signal) {
  let job = inflight.get(key)
  if (!job) {
    const ctl = new AbortController()
    job = { ctl, refs: 0 }
    job.promise = make(ctl.signal)
    inflight.set(key, job)
    job.promise.then(() => { if (inflight.get(key) === job) inflight.delete(key) })
  }
  job.refs++
  return new Promise(resolve => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      job.refs--
      if (job.refs === 0) {
        if (inflight.get(key) === job) inflight.delete(key)
        job.ctl.abort()
        job.promise.then(resolve) // 等清理完成
      } else {
        resolve({ ok: false, code: 'ABORTED' })
      }
    }
    if (signal && signal.aborted) onAbort()
    else if (signal) signal.addEventListener('abort', onAbort, { once: true })
    job.promise.then(r => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      job.refs--
      resolve(r)
    })
  })
}

// 取兩次測速的最佳值：以速度較快、且成功的那次為準
function bestOf(a, b) {
  if (!a) return b
  if (!b) return a
  const oks = [a, b].filter(x => x.ok)
  if (!oks.length) return a
  return oks.reduce((x, y) => (y.speed > x.speed ? y : x))
}
const speedsOf = p => ({ hw: p.hw && p.hw.ok ? p.hw.speed : null, sw: p.sw && p.sw.ok ? p.sw.speed : null })

// judge(file, { cacheDir, onProgress, force, fresh, probeFn, signal })：只判斷，不轉檔。
// 回傳 mode：'direct-hw' | 'direct-sw' | 'proxy' | 'unsupported' | 'cancelled'。
// mode 為 proxy 時，結果帶有內部欄位 _p，供 lookupProxy／buildProxy／setNoProxy 等使用（不含在 route() 的輸出中）。
// force: 'proxy' 時強制走代理檔路徑（測試用）；強制的結果不讀也不寫判斷紀錄。
// fresh: 跳過判斷紀錄重新測速，結果仍寫入紀錄。
// 第一次測速的結果若是 proxy，會再量一次，兩次取最佳值（記入 runs）。直接播放的判斷不量第二次。
async function judge(file, opts = {}) {
  const signal = opts.signal
  const onProgress = opts.onProgress || (() => {})
  const cacheDir = opts.cacheDir || defaultCacheDir()
  const probeFn = opts.probeFn || probe
  const originalPath = path.resolve(file)
  const none = { hw: null, sw: null }
  const cancelled = () => ({ mode: 'cancelled', reason: '已取消', originalPath, source: null, speeds: none, decisionCached: false, remeasured: false, runs: null, decodeWarning: false, playPath: null, proxy: null, warning: null, code: null })
  const unsupported = (reason, extra = {}) => ({ ...cancelled(), mode: 'unsupported', reason, ...extra })
  if (signal && signal.aborted) return cancelled()

  const tools = await toolInfo()
  if (tools.missing) return unsupported('找不到 FFmpeg')
  let stat
  try { stat = fs.statSync(originalPath) } catch { return unsupported('找不到檔案') }
  const real = fs.realpathSync(originalPath)
  const dkey = decisionKey({ real, size: stat.size, mtimeMs: stat.mtimeMs, ffmpeg: tools.version })

  let decision, reason, info, speeds, hwOk, decodeWarning, runs = null, decisionCached = false, remeasured = false
  const rec = !opts.force && !opts.fresh ? readDecision(cacheDir, dkey) : null
  if (rec) {
    ({ decision, reason, info, speeds, hwOk, decodeWarning } = rec)
    decisionCached = true
    runs = rec.runs || null
    remeasured = !!runs
    onProgress({ stage: 'cached', file: path.basename(originalPath) })
  } else {
    onProgress({ stage: 'probe', file: path.basename(originalPath) })
    let p = await probeFn(originalPath, { signal })
    if (signal && signal.aborted) return cancelled()
    if (!p.ok) return unsupported(p.error)
    let natural = decide({ hw: p.hw, sw: p.sw })
    if (natural === 'proxy' && !opts.force) {
      onProgress({ stage: 'remeasure', file: path.basename(originalPath) })
      const p2 = await probeFn(originalPath, { signal })
      if (signal && signal.aborted) return cancelled()
      if (p2.ok) {
        runs = [speedsOf(p), speedsOf(p2)]
        p = { ...p, hw: bestOf(p.hw, p2.hw), sw: bestOf(p.sw, p2.sw) }
        natural = decide({ hw: p.hw, sw: p.sw })
      }
    }
    const naturalReason = explain(natural, { hw: p.hw, sw: p.sw })
    speeds = speedsOf(p)
    if (natural === 'unsupported') return unsupported(naturalReason, { source: p.info, speeds })
    const forced = opts.force === 'proxy'
    decision = forced ? 'proxy' : natural
    reason = (forced ? '強制走代理檔（測試用）；' : '') + naturalReason
    info = p.info
    hwOk = !!(p.hw && p.hw.ok)
    decodeWarning = decision === 'direct-hw' ? !!p.hw.warning : decision === 'direct-sw' ? !!p.sw.warning : false
    remeasured = !!runs
    // 只快取真實測得的結果；強制的結果不寫入。fallback 與 unsupported 不寫入（可能是暫時性的）
    if (!forced) writeDecision(cacheDir, dkey, { decision, reason, info, speeds, hwOk, decodeWarning, runs })
  }

  const common = { originalPath, source: info, speeds, reason, decisionCached, remeasured, runs, decodeWarning, proxy: null, warning: null, code: null }
  if (decision !== 'proxy') return { ...common, mode: decision, playPath: originalPath }

  // 代理檔路徑：快取在 cacheDir，絕不放在原檔旁邊。
  const platform = os.platform()
  const settings = { v: PROXY_VERSION, platform, enc: platform === 'darwin' ? 'prores_videotoolbox proxy' : 'prores_ks 0', W: half(info.width), H: half(info.height) }
  const proxyKey = cacheKey({ real, size: stat.size, mtimeMs: stat.mtimeMs, settings })
  return { ...common, mode: 'proxy', playPath: null, _p: { cacheDir, dkey, proxyKey, platform, info, hwOk, real } }
}

// 查快取：代理檔與紀錄都有效就回傳 { path, frames, width, height, sizeBytes, decodeWarning }，否則 null。不轉檔。
function lookupProxy(j) {
  if (!j || !j._p) return null
  return reuse(j._p.cacheDir, j._p.proxyKey)
}

// 建立代理檔（會轉檔）。回傳 mode：'proxy'（含 playPath、proxy）、'fallback'（含 code、warning，改播原檔）、'cancelled'。
// diskFreeFn 只供測試注入。
async function buildProxy(j, opts = {}) {
  if (!j || !j._p) throw new Error('此判斷結果不需要代理檔')
  const { signal, onProgress = () => {}, diskFreeFn = freeBytes, onChild } = opts
  if (signal && signal.aborted) return { mode: 'cancelled', code: null, warning: null, playPath: null, proxy: null, decodeWarning: false }
  const r = await joinJob(j._p.proxyKey, sig => buildAndStore(j, { signal: sig, onProgress, diskFreeFn, onChild }), signal)
  if (r.code === 'ABORTED' || (signal && signal.aborted)) return { mode: 'cancelled', code: null, warning: null, playPath: null, proxy: null, decodeWarning: false }
  if (r.ok) return { mode: 'proxy', code: null, warning: null, playPath: r.manifest.path, proxy: { ...r.manifest, reused: false }, decodeWarning: r.decodeWarning }
  const text = CODE_TEXT[r.code] || CODE_TEXT.UNKNOWN
  return { mode: 'fallback', code: r.code, warning: `代理檔建立失敗：${text}（${r.code}），改播原檔`, playPath: j.originalPath, proxy: null, decodeWarning: false }
}

// 結束所有執行中的子行程（SIGCONT 後 SIGKILL）並刪除轉檔暫存檔。供 cli 的 SIGINT／SIGTERM 處理使用。
function shutdown() {
  for (const c of running) { c.kill('SIGCONT'); c.kill('SIGKILL') }
  for (const f of partials) rmQuiet(f)
}

// 刪除代理檔（.mov 與紀錄）。不動判斷紀錄。
function removeProxy(j) {
  if (!j || !j._p) return
  rmQuiet(path.join(j._p.cacheDir, j._p.proxyKey + '.mov'))
  rmQuiet(path.join(j._p.cacheDir, j._p.proxyKey + '.json'))
}

// route(file, opts)：judge，再依需要查快取或建檔。opts 同 judge，另加 signal 與 diskFreeFn。
// 輸出不含內部欄位 _p；proxy.path 為代理檔實際位置，只供 cli 印在終端機，不寫入結果檔。
async function route(file, opts = {}) {
  const t0 = Date.now()
  const j = await judge(file, opts)
  const { _p, ...out } = j
  let result = out
  if (j.mode === 'proxy') {
    const hit = lookupProxy(j)
    const r = hit
      ? { mode: 'proxy', playPath: hit.path, proxy: { ...hit, reused: true }, decodeWarning: !!hit.decodeWarning, code: null, warning: null }
      : await buildProxy(j, opts)
    const { mode, code, warning, playPath, proxy, decodeWarning } = r
    result = { ...out, mode, code, warning, playPath, proxy, decodeWarning: mode === 'proxy' ? !!decodeWarning : false }
  }
  return { ...result, seconds: +((Date.now() - t0) / 1000).toFixed(2) }
}

module.exports = {
  decide, explain, probe, judge, route, lookupProxy, buildProxy, removeProxy, setNoProxy, hasNoProxy, clearNoProxy,
  freeBytes, estimateProxyBytes, isNoSpace, transcodeArgs, cacheKey, decisionKey, rotationOf, half, parseCount, hwFormat,
  partialPath, uniqueName, defaultCacheDir, toolInfo, cleanLeftovers, DECISION_VERSION, HW_MIN_SPEED, SW_MIN_SPEED,
  PROXY_BYTES_PER_PIXEL, shutdown,
}
