'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const os = require('os')
const fs = require('fs')
const { EventEmitter } = require('events')
const { PassThrough } = require('stream')
const { spawnSync, execFileSync } = require('child_process')
const { createEngine } = require('./engine')
const route = require('./route/route')
const { createPlayer, buildPlayArgs, fitSize, frameBytes, seekSeconds, framer, IN_FLIGHT, PAUSE_READ_AT, PLAY_MAX_W, PLAY_MAX_H } = require('./player')
const Yuv = require('../app/yuv.js')

const FFMPEG = process.env.FFMPEG || 'ffmpeg', FFPROBE = process.env.FFPROBE || 'ffprobe'
const HAVE_FFMPEG = !spawnSync(FFMPEG, ['-version']).error && !spawnSync(FFPROBE, ['-version']).error
const tmp = name => fs.mkdtempSync(path.join(os.tmpdir(), name))

function ffmake(dir, name, args) {
  const out = path.join(dir, name)
  const r = spawnSync(FFMPEG, ['-v', 'error', ...args, '-y', out])
  assert.equal(r.status, 0, 'fixture failed: ' + name + ' ' + String(r.stderr))
  return out
}
// 2 秒、24 fps、共 48 張的 4:2:2 10-bit 影片
const clip = (dir, name, extra = [], size = '320x180') => ffmake(dir, name, ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=24:duration=2`,
  '-c:v', 'libx264', '-profile:v', 'high422', '-pix_fmt', 'yuv422p10le', ...extra])

// 測速注入（與 engine.test.js 相同）：快的檔案直接播放，名稱含 slow 的需要代理檔
function speedProbe(slowNames) {
  return async (f, o) => {
    const real = await route.probe(f, o)
    const slow = slowNames.some(n => path.basename(f).includes(n))
    return real.ok ? { ...real, hw: null, sw: { ok: true, warning: false, frames: 10, expected: 10, speed: slow ? 1.0 : 3.0 } } : real
  }
}
const waitFor = (engine, id, pred, ms = 60000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout waiting for state')), ms)
  const check = item => { if (item.id === id && pred(item)) { clearTimeout(t); engine.off('change', check); resolve(item) } }
  engine.on('change', check)
  for (const it of engine.list()) check(it)
})

// 收集播放訊息；自動確認每一張影格（模擬 renderer 立即顯示）。stopAfter 指定收到幾張後停止。
function collect(getPlayer, msgs) {
  return msg => {
    msgs.push(msg)
    if (msg.t === 'frame') getPlayer().ack(msg.run)
  }
}
const until = (pred, ms = 60000) => new Promise((resolve, reject) => {
  const t0 = Date.now()
  const tick = () => {
    if (pred()) return resolve()
    if (Date.now() - t0 > ms) return reject(new Error('timeout'))
    setTimeout(tick, 5)
  }
  tick()
})

test('fitSize：縮小到 1920×1080 之內，不放大，寬高皆為偶數', () => {
  assert.deepEqual(fitSize(3840, 2160, 0), { width: 1920, height: 1080 })
  assert.deepEqual(fitSize(640, 360, 0), { width: 640, height: 360 })
  assert.deepEqual(fitSize(1001, 555, 0), { width: 1000, height: 554 })
  assert.deepEqual(fitSize(3000, 2000, 0), { width: 1620, height: 1080 })
})

test('串流播放上限 1280×720；靜態畫格仍為 1920×1080', () => {
  assert.deepEqual([PLAY_MAX_W, PLAY_MAX_H], [1280, 720])
  assert.deepEqual(fitSize(3840, 2160, 0, { w: PLAY_MAX_W, h: PLAY_MAX_H }), { width: 1280, height: 720 })
  assert.deepEqual(fitSize(640, 360, 0, { w: PLAY_MAX_W, h: PLAY_MAX_H }), { width: 640, height: 360 }, '不放大')
  assert.deepEqual(fitSize(3840, 2160, 0), { width: 1920, height: 1080 }, '預設仍是靜態上限')
  assert.deepEqual(fitSize(2160, 3840, 90, { w: PLAY_MAX_W, h: PLAY_MAX_H }), { width: 1280, height: 720 }, '旋轉後以顯示方向（3840×2160）縮放')
})

test('背壓參數：未確認上限 8 張，暫停讀取門檻為一半', () => {
  assert.equal(IN_FLIGHT, 8)
  assert.equal(PAUSE_READ_AT, 4)
})

test('buildPlayArgs：可指定上限，串流用 1280×720 的 scale，輸出端仍是同一組矩陣與範圍', () => {
  const a = buildPlayArgs({ path: '/x/a.mov', kind: 'original', width: 1920, height: 1080, fps: 24, maxW: PLAY_MAX_W, maxH: PLAY_MAX_H, colour: { range: 'pc', space: 'bt709' } })
  const vf = a[a.indexOf('-vf') + 1]
  assert.match(vf, /scale=1280:720:flags=bicubic:out_color_matrix=bt709:out_range=pc/)
  const b = buildPlayArgs({ path: '/x/a.mov', kind: 'original', width: 1920, height: 1080, fps: 24 })
  assert.match(b[b.indexOf('-vf') + 1], /scale=1920:1080/)
})

test('fitSize：旋轉 90 或 270 時對調寬高後再縮放', () => {
  assert.deepEqual(fitSize(3840, 2160, 90), { width: 606, height: 1080 })
  assert.deepEqual(fitSize(3840, 2160, 270), { width: 606, height: 1080 })
  assert.deepEqual(fitSize(640, 360, 180), { width: 640, height: 360 })
})

test('frameBytes：yuv422p10le 每像素 4 位元組', () => {
  assert.equal(frameBytes(1920, 1080), 1920 * 1080 * 4)
})

test('seekSeconds：第 0 張從頭開始；其餘取前一張與本張之間的中點', () => {
  assert.equal(seekSeconds(0, 24), 0)
  assert.ok(Math.abs(seekSeconds(30, 24) - 29.5 / 24) < 1e-9)
})

test('buildPlayArgs：輸出 yuv422p10le，-ss 在 -i 之前，只在 macOS 硬解時加 -hwaccel', () => {
  const a = buildPlayArgs({ path: '/x/a.mov', kind: 'original', width: 1920, height: 1080, startFrame: 30, fps: 24, hardware: true, platform: 'darwin' })
  assert.ok(a.includes('-hwaccel') && a[a.indexOf('-hwaccel') + 1] === 'videotoolbox')
  assert.ok(a.indexOf('-ss') < a.indexOf('-i'), '-ss 必須在 -i 之前')
  assert.equal(a[a.indexOf('-pix_fmt') + 1], 'yuv422p10le')
  const linux = buildPlayArgs({ path: '/x/a.mov', kind: 'original', width: 640, height: 360, fps: 24, hardware: true, platform: 'linux' })
  assert.equal(linux.includes('-hwaccel'), false)
  const sw = buildPlayArgs({ path: '/x/a.mov', kind: 'original', width: 640, height: 360, fps: 24, hardware: false, platform: 'darwin' })
  assert.equal(sw.includes('-hwaccel'), false)
  assert.equal(sw.includes('-ss'), false, '從頭播放不需要 -ss')
})

test('buildPlayArgs：代理檔不自動旋轉，旋轉用濾鏡；原檔不加旋轉濾鏡', () => {
  const p = buildPlayArgs({ path: '/x/p.mov', kind: 'proxy', rotate: 90, width: 960, height: 540, fps: 24 })
  assert.ok(p.includes('-noautorotate'))
  assert.match(p[p.indexOf('-vf') + 1], /^transpose=2,/)
  const o = buildPlayArgs({ path: '/x/o.mov', kind: 'original', rotate: 90, width: 960, height: 540, fps: 24 })
  assert.equal(o.includes('-noautorotate'), false)
  assert.doesNotMatch(o[o.indexOf('-vf') + 1], /transpose/)
})

test('buildPlayArgs：單張畫格用 -frames:v，串流不加', () => {
  const still = buildPlayArgs({ path: '/x/a.mov', kind: 'original', width: 640, height: 360, fps: 24, frames: 1 })
  assert.equal(still[still.indexOf('-frames:v') + 1], '1')
  const stream = buildPlayArgs({ path: '/x/a.mov', kind: 'original', width: 640, height: 360, fps: 24 })
  assert.equal(stream.includes('-frames:v'), false)
})

test('framer：依固定大小切分，跨越區塊邊界也正確', () => {
  const out = []
  const push = framer(4, f => out.push([...f]))
  push(Uint8Array.from([1, 2, 3]))
  push(Uint8Array.from([4, 5, 6, 7, 8, 9]))
  assert.deepEqual(out, [[1, 2, 3, 4], [5, 6, 7, 8]])
})

test('播放（真實 FFmpeg）：張數等於影格總數，每張大小正確，序號連續', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('play-stream-')
  const f = clip(dir, 'a.mov')
  const holds = []
  const engine = { hold: on => holds.push(on), playSource: () => ({ id: 'x', kind: 'original', path: f, rotate: 0, colour: {}, width: 320, height: 180, fps: 24, hardware: false }) }
  const msgs = []
  const player = createPlayer({ engine, send: collect(() => player, msgs) })
  await player.start({ id: 'x', frame: 0 })
  await until(() => msgs.some(m => m.t === 'end'))
  const frames = msgs.filter(m => m.t === 'frame')
  assert.equal(frames.length, 48)
  assert.ok(frames.every(m => m.buf.length === frameBytes(320, 180)))
  assert.deepEqual(frames.map(m => m.abs), Array.from({ length: 48 }, (_, i) => i))
  assert.equal(msgs.find(m => m.t === 'started').total, 48)
  assert.deepEqual(holds, [true, false], '播放時 hold，結束後解除')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('播放：從第 30 張開始，第一張的序號是 30（-ss 逐張精確）', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('play-seek-')
  const f = clip(dir, 'a.mov')
  const engine = { hold: () => {}, playSource: () => ({ id: 'x', kind: 'original', path: f, rotate: 0, colour: {}, width: 320, height: 180, fps: 24, hardware: false }) }
  const msgs = []
  const player = createPlayer({ engine, send: collect(() => player, msgs) })
  await player.start({ id: 'x', frame: 30 })
  await until(() => msgs.some(m => m.t === 'end'))
  const frames = msgs.filter(m => m.t === 'frame')
  assert.equal(frames.length, 18)
  assert.equal(frames[0].abs, 30)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('播放：循環時重新從 0 開始（送出 loop 訊息，序號歸零），hold 維持', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('play-loop-')
  const f = clip(dir, 'a.mov')
  const holds = []
  const engine = { hold: on => holds.push(on), playSource: () => ({ id: 'x', kind: 'original', path: f, rotate: 0, colour: {}, width: 320, height: 180, fps: 24, hardware: false }) }
  const msgs = []
  const player = createPlayer({ engine, send: collect(() => player, msgs) })
  await player.start({ id: 'x', frame: 40, loop: true })
  await until(() => msgs.filter(m => m.t === 'loop').length >= 1 && msgs.filter(m => m.t === 'frame').length >= 8 + 1)
  const run = msgs.find(m => m.t === 'started').run
  player.stop()
  const loopAt = msgs.findIndex(m => m.t === 'loop')
  const afterLoop = msgs.slice(loopAt + 1).find(m => m.t === 'frame')
  assert.equal(afterLoop.seg, 1)
  assert.equal(afterLoop.abs, 0)
  assert.equal(afterLoop.n, 0)
  assert.equal(msgs.some(m => m.t === 'end'), false, '循環中不送 end')
  assert.deepEqual(holds, [true, false], '停止後解除 hold')
  assert.ok(run > 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('背壓：未確認的影格最多 IN_FLIGHT 張，確認後才繼續送', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('play-bp-')
  const f = clip(dir, 'a.mov')
  const engine = { hold: () => {}, playSource: () => ({ id: 'x', kind: 'original', path: f, rotate: 0, colour: {}, width: 320, height: 180, fps: 24, hardware: false }) }
  const msgs = []
  let maxOutstanding = 0, outstanding = 0
  const player = createPlayer({ engine, send: msg => {
    msgs.push(msg)
    if (msg.t === 'frame') { outstanding++; maxOutstanding = Math.max(maxOutstanding, outstanding) }
  } })
  await player.start({ id: 'x', frame: 0 })
  await new Promise(r => setTimeout(r, 1500))
  assert.equal(msgs.filter(m => m.t === 'frame').length, IN_FLIGHT, '沒有確認時只送出 IN_FLIGHT 張')
  // 逐張確認直到結束
  for (let i = 0; i < 200 && !msgs.some(m => m.t === 'end'); i++) {
    const last = msgs.filter(m => m.t === 'frame' && !m.acked)
    if (last.length) { for (const m of last.splice(0, 1)) { m.acked = true; outstanding--; player.ack(m.run) } }
    await new Promise(r => setTimeout(r, 2))
  }
  assert.ok(msgs.some(m => m.t === 'end'))
  assert.ok(maxOutstanding <= IN_FLIGHT, '未確認數不超過上限：' + maxOutstanding)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('停止：之後不再送出影格；過期的確認被忽略', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('play-stop-')
  const f = clip(dir, 'a.mov')
  const holds = []
  const engine = { hold: on => holds.push(on), playSource: () => ({ id: 'x', kind: 'original', path: f, rotate: 0, colour: {}, width: 320, height: 180, fps: 24, hardware: false }) }
  const msgs = []
  const player = createPlayer({ engine, send: msg => msgs.push(msg) })
  await player.start({ id: 'x', frame: 0 })
  await until(() => msgs.filter(m => m.t === 'frame').length >= 2)
  const run = msgs.find(m => m.t === 'started').run
  player.stop()
  const countAtStop = msgs.length
  player.ack(run)
  await new Promise(r => setTimeout(r, 400))
  assert.equal(msgs.length, countAtStop, '停止後沒有新訊息')
  assert.equal(player.current(), 0)
  assert.deepEqual(holds, [true, false])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('單張畫格：只送一張、不 hold，之後送 end（reason limit）', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('play-still-')
  const f = clip(dir, 'a.mov')
  const holds = []
  const engine = { hold: on => holds.push(on), playSource: () => ({ id: 'x', kind: 'original', path: f, rotate: 0, colour: {}, width: 320, height: 180, fps: 24, hardware: false }) }
  const msgs = []
  const player = createPlayer({ engine, send: collect(() => player, msgs) })
  await player.start({ id: 'x', frame: 10, count: 1 })
  await until(() => msgs.some(m => m.t === 'end'))
  const frames = msgs.filter(m => m.t === 'frame')
  assert.equal(frames.length, 1)
  assert.equal(frames[0].abs, 10)
  assert.equal(msgs.find(m => m.t === 'end').reason, 'limit')
  assert.deepEqual(holds, [], '單張不 hold')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('判斷中：播放等待，判斷完成後自動開始', async () => {
  const msgs = []
  let state = 'judging'
  const engine = {
    hold: () => {},
    playSource: () => {
      if (state === 'judging') { const e = new Error('not ready'); e.code = 'NOT_READY'; throw e }
      return { id: 'x', kind: 'original', path: '/nonexistent/x.mov', rotate: 0, colour: {}, width: 320, height: 180, fps: 24, hardware: false }
    },
  }
  const player = createPlayer({ engine, send: m => msgs.push(m), spawnFn: () => { const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.kill = () => {}; setImmediate(() => c.emit('close', 1)); return c } })
  const r = await player.start({ id: 'x', frame: 0 })
  assert.equal(r.status, 'waiting')
  assert.equal(msgs[0].t, 'waiting')
  state = 'direct'
  player.handleEngineChange({ id: 'x', state: 'direct' })
  await until(() => msgs.some(m => m.t === 'started' || m.t === 'error'))
  player.stop()
})

test('硬解失敗（開始前）：改用軟解重試一次，並送出提示', async () => {
  const msgs = []
  const holds = []
  const spawned = []
  const engine = { hold: on => holds.push(on), playSource: () => ({ id: 'x', kind: 'original', path: '/nonexistent/x.mov', rotate: 0, colour: {}, width: 320, height: 180, fps: 24, hardware: true }) }
  const spawnFn = (cmd, args) => {
    spawned.push(args)
    const c = new EventEmitter()
    c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.kill = () => {}
    setImmediate(() => c.emit('close', args.includes('-hwaccel') ? 1 : 1))
    return c
  }
  const player = createPlayer({ engine, send: m => msgs.push(m), spawnFn, platform: 'darwin' })
  await player.start({ id: 'x', frame: 0 })
  await until(() => msgs.some(m => m.t === 'error'))
  assert.equal(spawned.length, 2, '第一次硬解、第二次軟解')
  assert.ok(spawned[0].includes('-hwaccel'))
  assert.equal(spawned[1].includes('-hwaccel'), false)
  assert.ok(msgs.some(m => m.t === 'notice' && /軟解/.test(m.text)))
  assert.deepEqual(holds, [true, false], '失敗後解除 hold')
})

test('引擎 playSource：路徑不出現在項目中；代理檔就緒且預覽代理檔時使用代理檔', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('play-engine-')
  const slow = clip(dir, 'slow.mov', [], '640x360')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe(['slow']) })
  const [it] = e.add([slow])
  const done = await waitFor(e, it.id, x => x.state === 'proxy', 120000)
  assert.equal(done.preview, 'proxy')
  const src = e.playSource(it.id)
  assert.equal(src.kind, 'proxy')
  assert.equal(src.hardware, false)
  assert.equal(JSON.stringify(e.list()).includes(dir), false)
  e.setPreview(it.id, 'original')
  assert.equal(e.playSource(it.id).kind, 'original')
  await e.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('引擎 hold：播放中不開始新的測速，解除後才測速', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('play-hold-')
  const f = clip(dir, 'fast.mov')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  e.hold(true)
  const [it] = e.add([f])
  await new Promise(r => setTimeout(r, 300))
  const waiting = e.list().find(x => x.id === it.id)
  assert.equal(waiting.state, 'waiting')
  assert.match(waiting.reason, /播放中/)
  assert.throws(() => e.playSource(it.id), err => err.code === 'NOT_READY')
  e.hold(false)
  const done = await waitFor(e, it.id, x => x.state === 'direct', 60000)
  assert.equal(done.preview, 'original')
  assert.equal(e.playSource(it.id).kind, 'original')
  await e.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('引擎 hold：取消排隊中的測速不會卡住到播放結束', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('play-holdcancel-')
  const f = clip(dir, 'fast.mov')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  e.hold(true)
  const [it] = e.add([f])
  await new Promise(r => setTimeout(r, 200))
  await e.cancel(it.id)
  assert.equal(e.list().find(x => x.id === it.id).state, 'cancelled')
  e.hold(false)
  await e.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('色彩：引擎的 PNG 畫格與播放用的參考轉換在 2/255 之內（限制範圍、全範圍、bt601、未標記、HD 預設）', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('play-color-')
  const cases = [
    { name: 'tv709', extra: ['-vf', 'setparams=range=tv:colorspace=bt709', '-color_range', 'tv', '-colorspace', 'bt709'], size: '640x360' },
    { name: 'pc709', extra: ['-vf', 'setparams=range=pc:colorspace=bt709', '-color_range', 'pc', '-colorspace', 'bt709'], size: '640x360' },
    { name: 'pc601', extra: ['-vf', 'setparams=range=pc:colorspace=smpte170m', '-color_range', 'pc', '-colorspace', 'smpte170m'], size: '640x360' },
    { name: 'untagged', extra: [], size: '640x360' },
    { name: 'hdUntagged', extra: [], size: '1280x720' },
  ]
  for (const c of cases) {
    const f = clip(dir, c.name + '.mov', c.extra, c.size)
    const engine = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
    const [it] = engine.add([f])
    await waitFor(engine, it.id, x => x.state === 'direct', 60000)
    const png = await engine.frame(it.id)
    const pngPath = path.join(dir, c.name + '.png')
    fs.writeFileSync(pngPath, png)
    const rgb = execFileSync(FFMPEG, ['-v', 'error', '-i', pngPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 1 << 28 })
    const src = engine.playSource(it.id)
    const msgs = []
    const player = createPlayer({ engine, send: collect(() => player, msgs) })
    await player.start({ id: it.id, frame: 0, count: 1 })
    await until(() => msgs.some(m => m.t === 'end'))
    const frame = msgs.find(m => m.t === 'frame')
    const u = Yuv.uniformsFor({ range: src.colour.range, space: src.colour.space, height: src.height })
    const w = msgs.find(m => m.t === 'started').width, h = msgs.find(m => m.t === 'started').height
    const rgba = Yuv.frameToRgba8(Buffer.from(frame.buf), w, h, u)
    let max = 0
    for (let i = 0; i < w * h; i++) for (let k = 0; k < 3; k++) max = Math.max(max, Math.abs(rgba[i * 4 + k] - rgb[i * 3 + k]))
    assert.ok(max <= 2, `${c.name} 最大誤差 ${max}（需要 ≤ 2）`)
    await engine.close()
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

const HOLD_WAIT_TEXT = '播放中，測速等待播放結束'
test('播放開始時進行中的測速會中止，播放結束後重新測速', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('hold-requeue-')
  const f = clip(dir, 'a.mov', [], '320x180')
  const sp = speedProbe([])
  let calls = 0, firstAborted = false
  const probeFn = (file, o) => {
    calls++
    if (calls === 1) {
      // 第一次測速阻塞，直到被中止（hold 開始）
      return new Promise(resolve => {
        const done = () => { firstAborted = o.signal.aborted; resolve({ ok: false, error: '已中止' }) }
        if (o.signal.aborted) return done()
        o.signal.addEventListener('abort', done, { once: true })
      })
    }
    return sp(file, o)
  }
  const engine = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn })
  const [it] = engine.add([f])
  await waitFor(engine, it.id, x => x.state === 'judging', 30000)
  engine.hold(true)
  await waitFor(engine, it.id, x => x.state === 'waiting' && x.reason === HOLD_WAIT_TEXT, 30000)
  assert.ok(firstAborted, '播放開始時，進行中的測速應被中止')
  engine.hold(false)
  const done = await waitFor(engine, it.id, x => ['direct', 'proxy', 'fallback', 'unsupported'].includes(x.state), 60000)
  assert.ok(calls >= 2, '播放結束後應重新測速')
  assert.ok(done.state, '重新測速完成')
  await engine.close()
  fs.rmSync(dir, { recursive: true, force: true })
})
