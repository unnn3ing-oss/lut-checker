'use strict'
// 播放（只在主程序使用）：FFmpeg 解碼成 yuv422p10le 原始影格，依序交給 renderer。一次只播一個；每次播放有 run 編號，過期的訊息與確認會被忽略。
// 背壓：每張影格送出後 renderer 要回傳 ack；未確認最多 IN_FLIGHT 張。排隊超過 PAUSE_READ_AT 張時暫停讀取 FFmpeg 的輸出。
// hold：串流播放期間 engine.hold(true)（不開始新的測速，轉檔暫停）；停止、結束或出錯時 hold(false)。單張靜態畫格不 hold。
// 不含音訊。引擎只提供 playSource(id)，路徑與中繼資料留在主程序，不送到 renderer。
const { spawn, execFile } = require('child_process')

const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const FFPROBE = process.env.FFPROBE || 'ffprobe'
const MAX_W = 1920          // 靜態畫格（暫停、逐格）上限
const MAX_H = 1080
const PLAY_MAX_W = 1280    // 串流播放上限：降低每張 GPU 工作量與傳輸量，暫停後會以靜態畫格回到 1920×1080
const PLAY_MAX_H = 720
const IN_FLIGHT = 8        // 未確認的影格上限
const PAUSE_READ_AT = IN_FLIGHT / 2 // 排隊超過這個張數就暫停讀取 FFmpeg
const ROTATE_FILTER = { 90: 'transpose=2', 180: 'hflip,vflip', 270: 'transpose=1' } // 逆時針角度（與 engine.frame 相同）
const PIX_FMT = 'yuv422p10le'
// 輸出矩陣：與 engine.colourOf 的矩陣對應（scale 的 out_color_matrix 名稱）。
const OUT_MATRIX = { bt709: 'bt709', smpte170m: 'bt601', bt470bg: 'bt601', bt2020nc: 'bt2020', bt2020c: 'bt2020', smpte240m: 'smpte240m', fcc: 'fcc' }

const even = n => Math.max(2, n - (n % 2))
const quarter = rotate => Math.abs(Number(rotate) || 0) % 180 === 90

// 顯示尺寸：依旋轉角度對調寬高，縮放到 1920×1080 之內（只縮小不放大），寬高皆為偶數。
function fitSize(width, height, rotate = 0, max = { w: MAX_W, h: MAX_H }) {
  const dw = quarter(rotate) ? height : width
  const dh = quarter(rotate) ? width : height
  const k = Math.min(1, max.w / dw, max.h / dh)
  return { width: even(Math.floor(dw * k)), height: even(Math.floor(dh * k)) }
}

// 一張 yuv422p10le 影格的位元組數：Y（寬×高×2）＋ Cb、Cr（各 寬/2×高×2）。
const frameBytes = (width, height) => width * height * 4

// 從第 frame 張開始的 -ss（秒）。取前一張與本張之間的中點，-ss 在輸入端時第一張輸出即為第 frame 張。
const seekSeconds = (frame, fps) => (frame > 0 ? Math.max(0, (frame - 0.5) / fps) : 0)

// FFmpeg 參數（純函式，不含執行檔）。
//   kind 'proxy'：代理檔不自動旋轉，旋轉用濾鏡（與 engine.frame 相同）；'original'：原檔由 FFmpeg 自動旋轉。
//   hardware：只有 macOS 且測速判定為硬解時才加 -hwaccel videotoolbox。
//   frames：只輸出這麼多張（單張畫格用）；省略則串流到結尾。
//   colour：{range, space}（engine.colourOf）。輸入端先宣告色彩，輸出端指定相同的矩陣與範圍，
  //   讓 renderer 的著色器用同一組參數解讀，與靜態畫格一致。
function buildPlayArgs({ path, kind, rotate = 0, width, height, startFrame = 0, fps, hardware = false, platform = process.platform, frames = null, colour = null, maxW = MAX_W, maxH = MAX_H }) {
  const out = fitSize(width, height, rotate, { w: maxW, h: maxH })
  const proxy = kind === 'proxy'
  const range = colour && colour.range === 'pc' ? 'pc' : 'tv'
  const matrix = colour && colour.space ? colour.space : null
  const filters = [
    proxy && ROTATE_FILTER[rotate] ? ROTATE_FILTER[rotate] : null,
    colour ? `setparams=range=${range}${matrix ? ':colorspace=' + matrix : ''}` : null,
    `scale=${out.width}:${out.height}:flags=bicubic` + (colour ? `:out_color_matrix=${OUT_MATRIX[matrix] || 'bt601'}:out_range=${range}` : ''),
    `format=${PIX_FMT}`,
  ].filter(Boolean)
  return [
    '-v', 'error', '-nostats',
    ...(hardware && platform === 'darwin' ? ['-hwaccel', 'videotoolbox'] : []),
    ...(proxy ? ['-noautorotate'] : []),
    ...(startFrame > 0 ? ['-ss', seekSeconds(startFrame, fps).toFixed(6)] : []),
    '-i', path,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', filters.join(','),
    ...(frames ? ['-frames:v', String(frames)] : []),
    '-f', 'rawvideo', '-pix_fmt', PIX_FMT, 'pipe:1',
  ]
}

// 依固定大小切分位元組串流（每張影格一個新的 Uint8Array，可安全保存）。
function framer(size, onFrame) {
  let buf = new Uint8Array(size), used = 0
  return chunk => {
    let at = 0
    while (at < chunk.length) {
      const n = Math.min(size - used, chunk.length - at)
      buf.set(chunk.subarray(at, at + n), used)
      used += n
      at += n
      if (used === size) { onFrame(buf); buf = new Uint8Array(size); used = 0 }
    }
  }
}

// 影格總數：優先用 nb_frames，沒有時用長度乘以影格率。失敗回傳 0（畫面會顯示未知）。
function probeTotal(file, fps, ffprobe) {
  return new Promise(resolve => {
    execFile(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames,duration', '-of', 'default=nw=1', file],
      { encoding: 'utf8', timeout: 10000 }, (err, out) => {
        if (err) return resolve(0)
        const nb = Number(/nb_frames=(\d+)/.exec(out)?.[1] || 0)
        const dur = Number(/duration=([\d.]+)/.exec(out)?.[1] || 0)
        resolve(nb > 0 ? nb : dur > 0 && fps > 0 ? Math.round(dur * fps) : 0)
      })
  })
}

// 建立播放器。deps：engine（需要 playSource、hold）、send(msg) 把訊息送到 renderer、spawnFn（測試用）。
function createPlayer({ engine, send, ffmpeg = FFMPEG, ffprobe = FFPROBE, platform = process.platform, spawnFn = spawn }) {
  const totals = new Map() // 路徑＋影格率 -> 影格總數（只探測一次；拖曳時不再每張都叫 ffprobe）
  let counter = 0
  let seq = 0 // 每次 start 遞增，讓較晚的 start 取代較早還在探測中的 start
  let run = null
  let pending = null // 等待測速完成的播放要求

  const emit = msg => { try { send(msg) } catch { /* 視窗已關閉 */ } }

  function release(r) {
    if (r.holding) { r.holding = false; engine.hold(false) }
  }
  function finish(r) {
    r.stopped = true
    if (run === r) run = null
    release(r)
  }

  function stop() {
    seq++
    pending = null
    if (!run) return
    const r = run
    r.stopped = true
    r.queue = []
    if (r.child) { r.child.kill('SIGKILL'); r.child = null }
    run = null
    release(r)
  }

  function spawnChild(r, hardware) {
    const startFrame = r.seg === 0 ? r.from + r.n : 0
    const args = buildPlayArgs({
      path: r.src.path, kind: r.src.kind, rotate: r.src.rotate, width: r.src.width, height: r.src.height, maxW: r.limit.w, maxH: r.limit.h,
      startFrame, fps: r.src.fps, hardware, platform, frames: r.count, colour: r.src.colour,
    })
    const child = spawnFn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    r.child = child
    r.hwNow = hardware
    r.childFrames = 0
    child.stderr.on('data', d => { r.stderr = (r.stderr + d).slice(-2000) })
    const push = framer(frameBytes(r.src.outW, r.src.outH), buf => {
      if (r.stopped || r.child !== child) return
      r.childFrames++
      const abs = (r.seg === 0 ? r.from : 0) + r.n
      r.queue.push({ seg: r.seg, n: r.n, abs, buf })
      r.n++
      pump(r)
    })
    child.stdout.on('data', chunk => { if (!r.stopped && r.child === child) push(chunk) })
    child.on('error', () => onClose(r, child, -1))
    child.on('close', code => onClose(r, child, code))
  }

  function onClose(r, child, code) {
    if (r.stopped || r.child !== child) return
    r.child = null
    if (code !== 0 || r.n === 0) {
      if (r.hwNow && !r.retried && r.n === 0) {
        r.retried = true
        emit({ t: 'notice', run: r.id, text: '硬解失敗，已改用軟解播放' })
        spawnChild(r, false)
        return
      }
      emit({ t: 'error', run: r.id, text: r.n === 0 ? '無法解碼此檔案，沒有畫格可播放' : '解碼中途失敗，播放已停止' })
      finish(r)
      return
    }
    r.eof = true
    pump(r)
  }

  // 送出尚未確認的影格；排隊太長時暫停讀取；串流結束且排隊清空時，送 loop 或 end。
  function pump(r) {
    if (r.stopped || run !== r) return
    while (r.queue.length && r.inflight < IN_FLIGHT) {
      const f = r.queue.shift()
      r.inflight++
      emit({ t: 'frame', run: r.id, seg: f.seg, n: f.n, abs: f.abs, buf: f.buf })
    }
    if (r.child && r.child.stdout) {
      if (r.queue.length > PAUSE_READ_AT) r.child.stdout.pause()
      else r.child.stdout.resume()
    }
    if (r.eof && r.child === null && r.queue.length === 0) {
      if (r.loop && !r.stopped) {
        r.seg++
        r.n = 0
        r.eof = false
        emit({ t: 'loop', run: r.id, seg: r.seg })
        spawnChild(r, r.hwNow)
      } else {
        emit({ t: 'end', run: r.id, reason: r.count ? 'limit' : 'eof' })
        finish(r)
      }
    }
  }

  async function start({ id, frame = 0, loop = false, count = null }) {
    stop()
    const token = seq
    let src
    try {
      src = engine.playSource(id)
    } catch (err) {
      if (err && err.code === 'NOT_READY') {
        pending = { id, frame, loop, count }
        emit({ t: 'waiting', id })
        return { status: 'waiting' }
      }
      emit({ t: 'error', run: 0, text: (err && err.message) || '無法播放' })
      return { status: 'error' }
    }
    const key = src.path + '|' + src.fps
    if (!totals.has(key)) totals.set(key, await probeTotal(src.path, src.fps, ffprobe))
    const total = totals.get(key)
    if (token !== seq) return { status: 'superseded' }
    const from = Math.min(Math.max(0, Math.floor(Number(frame) || 0)), Math.max(0, total - 1))
    const holding = count == null // 串流播放
    const limit = holding ? { w: PLAY_MAX_W, h: PLAY_MAX_H } : { w: MAX_W, h: MAX_H }
    const out = fitSize(src.width, src.height, src.rotate, limit)
    const r = {
      id: ++counter, src: { ...src, outW: out.width, outH: out.height }, total, from, seg: 0, n: 0, limit,
      loop: !!loop && count == null, count: count || null, queue: [], inflight: 0, stopped: false,
      holding: count == null, hardware: !!src.hardware, hwNow: false, retried: false, child: null, eof: false, stderr: '',
    }
    run = r
    if (r.holding) engine.hold(true)
    emit({ t: 'started', run: r.id, id: src.id, width: out.width, height: out.height, fps: src.fps, total, from, hardware: r.hardware, kind: src.kind, colour: src.colour || {}, count: r.count })
    spawnChild(r, r.hardware)
    return { status: 'started', run: r.id }
  }

  // renderer 確認一張影格（顯示或略過）。過期的 run 會被忽略。
  function ack(runId) {
    if (!run || run.id !== runId) return
    run.inflight = Math.max(0, run.inflight - 1)
    pump(run)
  }

  // 判斷完成（或改變）後，若有等待中的播放，就自動開始。
  function handleEngineChange(item) {
    if (!pending || !item || item.id !== pending.id) return
    if (item.state === 'waiting' || item.state === 'judging') return
    const p = pending
    pending = null
    start(p).catch(() => {})
  }

  return {
    start, stop, ack, handleEngineChange,
    current: () => (run ? run.id : 0),
    _run: () => run,
    close: () => stop(),
  }
}

module.exports = { createPlayer, buildPlayArgs, fitSize, frameBytes, seekSeconds, framer, IN_FLIGHT, PAUSE_READ_AT, PLAY_MAX_W, PLAY_MAX_H, MAX_W, MAX_H, PIX_FMT }
