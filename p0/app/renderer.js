'use strict'
const { ipcRenderer } = require('electron')
const { spawn, spawnSync } = require('child_process')
const fs = require('fs'), path = require('path'), os = require('os')
const { ffmpegVersion, MEDIA, FFMPEG, FFPROBE, frameBytes, decodeArgs, framer, scrub } = require('./common')
const { chart, RAMP_CLIPS, PLAY_CLIPS } = require('./patterns')
const argv = new URLSearchParams(location.search).get('args') || ''
const seconds = Number((argv.match(/--seconds=(\d+)/) || [])[1] || 60)
// The software GPU used for code checks cannot present to a canvas, so skip presentation there.
const present = !process.env.P0_SOFTWARE_GPU
const report = { presented: present, date: new Date().toISOString(), machine: { cpu: os.cpus()[0].model, memGB: Math.round(os.totalmem() / 2 ** 30), os: os.platform() + ' ' + os.release(), electron: process.versions.electron }, failed: 0 }
const log = s => { document.getElementById('log').textContent += s + '\n'; ipcRenderer.send('log', s) }
function check(name, ok, detail) { if (!ok) report.failed++; log((ok ? 'PASS ' : 'FAIL ') + name + '  ' + detail) }
let lost = null // WebGPU device.lost reason, if any

// BT.709, narrow range, 10-bit; nearest co-sited chroma. Same maths on CPU (reference) and GPU.
const SHADER = `
@group(0) @binding(0) var yt: texture_2d<u32>;
@group(0) @binding(1) var ut: texture_2d<u32>;
@group(0) @binding(2) var vt: texture_2d<u32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let at = vec2u(p.xy); let c = vec2u(at.x / 2u, at.y);
  let y = (f32(textureLoad(yt, at, 0).r) - 64.0) / 876.0;
  let u = (f32(textureLoad(ut, c, 0).r) - 512.0) / 896.0;
  let v = (f32(textureLoad(vt, c, 0).r) - 512.0) / 896.0;
  return vec4f(y + 1.5748 * v, y - 0.187324 * u - 0.468124 * v, y + 1.8556 * u, 1.0);
}`
let device, pipeline, canvasPipeline, context, frameTex, W, H
async function initGpu() {
  const adapter = await navigator.gpu?.requestAdapter()
  if (!adapter) throw Error('WebGPU adapter unavailable')
  report.gpu = { vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description,
    maxTextureDimension2D: adapter.limits.maxTextureDimension2D, maxBufferSize: adapter.limits.maxBufferSize }
  report.display = { p3: matchMedia('(color-gamut: p3)').matches, hdr: matchMedia('(dynamic-range: high)').matches, colorDepth: screen.colorDepth }
  device = await adapter.requestDevice()
  device.lost.then(info => { lost = info.message || info.reason || 'unknown'; log('GPU device lost: ' + lost) })
  device.addEventListener('uncapturederror', e => { report.failed++; log('GPU error: ' + e.error.message) })
  const module = device.createShaderModule({ code: SHADER })
  const make = format => device.createRenderPipeline({ layout: 'auto', vertex: { module }, fragment: { module, targets: [{ format }] } })
  pipeline = make('rgba16float')
  canvasPipeline = make('rgba16float')
  context = document.getElementById('c').getContext('webgpu')
  context.configure({ device, format: 'rgba16float', colorSpace: 'srgb', alphaMode: 'opaque' })
}
function setSize(w, h) {
  W = w; H = h
  const canvas = document.getElementById('c'); canvas.width = w; canvas.height = h
  frameTex = [w, w / 2, w / 2].map(x => device.createTexture({ size: [x, h], format: 'r16uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST }))
}
function upload(f) {
  let offset = 0
  for (const t of frameTex) {
    device.queue.writeTexture({ texture: t }, f, { offset, bytesPerRow: t.width * 2 }, [t.width, H])
    offset += t.width * 2 * H
  }
}
function draw(pipe, view) {
  const bind = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: frameTex.map((t, i) => ({ binding: i, resource: t.createView() })) })
  const enc = device.createCommandEncoder()
  const pass = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] })
  pass.setPipeline(pipe); pass.setBindGroup(0, bind); pass.draw(3); pass.end()
  device.queue.submit([enc.finish()])
}
function show() { if (present) draw(canvasPipeline, context.getCurrentTexture().createView()) }
async function renderAndRead() {
  const target = device.createTexture({ size: [W, H], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
  draw(pipeline, target.createView())
  const bytesPerRow = Math.ceil(W * 8 / 256) * 256
  const buf = device.createBuffer({ size: bytesPerRow * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const enc = device.createCommandEncoder()
  enc.copyTextureToBuffer({ texture: target }, { buffer: buf, bytesPerRow }, [W, H])
  device.queue.submit([enc.finish()])
  await buf.mapAsync(GPUMapMode.READ)
  const data = new Float16Array(buf.getMappedRange().slice(0))
  buf.destroy(); target.destroy()
  return { data, stride: bytesPerRow / 2 }
}
function probe(file) {
  const r = spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' })
  return r.stdout.trim().split(',').map(Number)
}
function decodeOne(file, hw) {
  const [w, h] = probe(file)
  const r = spawnSync(FFMPEG, [...decodeArgs(file, hw).slice(0, -1), '-frames:v', '1', '-'], { maxBuffer: 1 << 28 })
  if (r.status !== 0 || r.stdout.length !== frameBytes(w, h)) throw Error('decode failed: ' + r.stderr)
  return { w, h, bytes: new Uint8Array(r.stdout) }
}
// Offscreen: the GPU result is read back into memory and never shown on the screen.
async function testReadback(name) {
  const file = path.join(MEDIA, name)
  const { w, h, bytes } = decodeOne(file, false)
  setSize(w, h); upload(bytes); show()
  const out = await renderAndRead()
  const u16 = new Uint16Array(bytes.buffer)
  const source = new Uint16Array(new Uint8Array(chart(w, h)).buffer) // the planes patterns.js generated
  let max = 0, srcMax = 0
  const levels = new Set()
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const y = (u16[j * w + i] - 64) / 876
    const c = j * (w / 2) + (i >> 1)
    const u = (u16[w * h + c] - 512) / 896, v = (u16[w * h + w * h / 2 + c] - 512) / 896
    const ref = [y + 1.5748 * v, y - 0.187324 * u - 0.468124 * v, y + 1.8556 * u]
    for (let k = 0; k < 3; k++) max = Math.max(max, Math.abs(out.data[j * out.stride + i * 4 + k] - ref[k]) * 1023)
    if (j === 0) levels.add(out.data[i * 4])
  }
  for (let i = 0; i < u16.length; i++) srcMax = Math.max(srcMax, Math.abs(u16[i] - source[i]))
  const result = { maxErrorCodes10bit: max, rampLevels: levels.size, maxSourceDiffCodes: srcMax }
  check('offscreen readback ' + name, max <= 1 && levels.size > 256, `max error ${max.toFixed(3)} codes, ${levels.size} grey levels`)
  if (name.includes('lossless')) check('offscreen 無損比對原始圖樣 ' + name, srcMax === 0, `max diff ${srcMax} codes`)
  else log(`INFO offscreen 與原始圖樣最大差 ${name}: ${srcMax} codes`)
  if (os.platform() === 'darwin') try {
    const hw = new Uint16Array(decodeOne(file, true).bytes.buffer)
    let diff = 0
    for (let i = 0; i < u16.length; i++) diff = Math.max(diff, Math.abs(u16[i] - hw[i]))
    result.hwVsSwMaxDiff = diff
    log('INFO hardware vs software decode max diff: ' + diff)
  } catch (e) {
    result.hwError = scrub(String(e.message)).slice(0, 300) // scrub first, then cut, so a cut path cannot leak
    log('UNSUPPORTED offscreen hw decode ' + name + '  硬解不支援或失敗：' + result.hwError) // not counted in failed
  }
  return result
}
let runId = 0
// One playback run. Frames carry the run id, and messages from other runs are ignored.
async function testPlayback(name, mode, hw) {
  const file = path.join(MEDIA, name)
  const [w, h] = probe(file)
  setSize(w, h)
  const id = ++runId
  const total = seconds * 24
  const queue = []
  let ended = false, endCode = 0, index = 0, stopped = false, ack = () => {}, stop
  const onFrame = f => { if (!stopped) queue.push({ index: index++, f }) }
  const onEnd = code => { if (!stopped) { ended = true; endCode = code } }
  if (mode === 'ipc') {
    const onMessage = (_, m) => { if (m.id !== id) return; if (m.end !== undefined) onEnd(m.end); else onFrame(m.f) }
    ipcRenderer.on('frame', onMessage)
    ipcRenderer.send('play-start', { id, file, width: w, height: h, hw })
    ack = () => ipcRenderer.send('play-ack', { id })
    stop = () => { stopped = true; ipcRenderer.removeListener('frame', onMessage); ipcRenderer.send('play-stop', { id }) }
  } else {
    const ff = spawn(FFMPEG, decodeArgs(file, hw), { stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = new Promise(r => ff.once('exit', r))
    const push = framer(frameBytes(w, h), onFrame)
    ff.stdout.on('data', d => { if (!stopped) { push(d); if (queue.length > 4) ff.stdout.pause() } })
    ff.on('close', code => onEnd(code ?? -1))
    ack = () => { if (queue.length <= 4) ff.stdout.resume() }
    stop = async () => { stopped = true; ff.kill('SIGKILL'); await exited }
  }
  let visible = true, start, shown = 0, last = -1
  const lateness = []
  const onVisibility = () => { if (document.visibilityState !== 'visible') visible = false }
  document.addEventListener('visibilitychange', onVisibility)
  const run = await new Promise(resolve => {
    let done = false
    const finish = r => { if (!done) { done = true; clearTimeout(deadline); resolve(r) } }
    // The deadline is a timer, not requestAnimationFrame, because rAF stops when the window is hidden.
    const deadline = setTimeout(() => finish({ error: '超過時限，播放迴圈未結束' }), (seconds + 30) * 1000)
    const tick = now => {
      if (done) return
      onVisibility()
      if (start === undefined && (queue.length >= 3 || ended)) start = now
      if (start !== undefined) {
        const due = Math.floor((now - start) / 1000 * 24)
        // skip frames that are already superseded; if decoding lags, still show the newest one we have
        while (queue.length > 1 && queue[1].index <= due) { queue.shift(); ack() }
        if (queue.length && queue[0].index <= due && queue[0].index > last) {
          const frame = queue.shift(); last = frame.index
          upload(frame.f); show(); shown++; ack()
          lateness.push(now - (start + frame.index * 1000 / 24))
        }
        if (due >= total || (ended && !queue.length)) return finish({ elapsedMs: now - start })
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  document.removeEventListener('visibilitychange', onVisibility)
  await stop()
  const decoded = index
  const dropPercent = 100 * (1 - Math.min(shown, total) / total)
  const late = lateness.slice().sort((a, b) => a - b)
  const maxLateMs = late.length ? late[late.length - 1] : NaN
  const p99LateMs = late.length ? late[Math.min(late.length - 1, Math.ceil(late.length * 0.99) - 1)] : NaN
  const decodedFps = run.elapsedMs ? decoded / (run.elapsedMs / 1000) : 0
  const endedEarly = ended && decoded < total
  const problems = []
  if (run.error) problems.push(run.error)
  if (!decoded) problems.push('沒有解碼出任何畫格')
  if (ended && endCode !== 0) problems.push(`ffmpeg 在停止前結束，結束碼 ${endCode}`)
  if (endedEarly) problems.push(`串流提早結束（${decoded}/${total} 格）`)
  if (!visible) problems.push('播放期間文件不是 visible')
  if (lost) problems.push('WebGPU device lost')
  if (dropPercent >= 1) problems.push(`掉幀 ${dropPercent.toFixed(2)}%`)
  const hwFailed = hw && (!!run.error || !decoded || (ended && endCode !== 0))
  const stats = `${dropPercent.toFixed(2)}% dropped of ${total}, decode ${decodedFps.toFixed(1)} fps, lateness max ${maxLateMs.toFixed(1)} ms / P99 ${p99LateMs.toFixed(1)} ms`
  const detail = (problems.length ? problems.join('；') + '  ' : '') + stats
  // Per-path row only. Failures are counted per clip in main(), not here.
  const label = `playback ${name} ${mode}${hw ? ' hw' : ' sw'}`
  if (hwFailed) log(`UNSUPPORTED ${label}  硬解不支援或失敗：${detail}`)
  else log(`${problems.length ? 'FAIL' : 'PASS'} ${label}  ${detail}`)
  return { expected: total, shown, decoded, dropPercent, decodedFps, maxLatenessMs: maxLateMs, p99LatenessMs: p99LateMs,
    endedEarly, endCode: ended ? endCode : 0, visible, hwFailed, pass: problems.length === 0 }
}
// One test failing must not stop the others. count=false: the caller decides how the failure counts.
async function attempt(label, fn, { count = true, tag = 'FAIL' } = {}) {
  try { return await fn() } catch (e) {
    const msg = scrub(String(e.message)).slice(0, 300) // scrub first, then cut
    if (count) report.failed++
    log(`${tag} ${label}  ${msg}`)
    return { error: msg }
  }
}
function clipPresent(f) {
  if (fs.existsSync(path.join(MEDIA, f))) return true
  report.failed++; log(`FAIL 缺少測試片段 ${f}（先執行 npm run patterns）`)
  return false
}
async function main() {
  report.ffmpeg = ffmpegVersion()
  report.machine.onBattery = await ipcRenderer.invoke('on-battery')
  await initGpu()
  log('GPU: ' + JSON.stringify(report.gpu))
  const dir = path.join(__dirname, '..', 'aces2')
  report.aces2 = await runAces2(device, fs.readFileSync(path.join(dir, 'shader.wgsl'), 'utf8'), JSON.parse(fs.readFileSync(path.join(dir, 'samples.json'), 'utf8')))
  const a = report.aces2
  check('ACES 2.0 shader vs OCIO CPU', a.pass, `main max ${a.main.max.toFixed(3)} / neutral max ${a.neutral.max.toFixed(3)} / stress max ${a.stress.max.toFixed(3)} (10-bit codes)`)
  report.readback = {}
  for (const f of RAMP_CLIPS) report.readback[f] = clipPresent(f) ? await attempt('offscreen readback ' + f, () => testReadback(f)) : { missing: true }
  report.playback = {}
  if (!argv.includes('--no-playback')) for (const f of PLAY_CLIPS) {
    const present = clipPresent(f)
    const keys = []
    for (const mode of ['direct', 'ipc']) for (const hw of os.platform() === 'darwin' ? [false, true] : [false]) {
      const key = `${f} ${mode} ${hw ? 'hw' : 'sw'}`
      keys.push(key)
      report.playback[key] = present ? await attempt('playback ' + key, () => testPlayback(f, mode, hw), { count: false, tag: hw ? 'UNSUPPORTED' : 'FAIL' }) : { missing: true }
    }
    // One verdict per clip, from ipc paths only (the product path; main.js does the decoding). direct rows are information only.
    if (present) {
      const ipcKeys = keys.filter(k => k.includes(' ipc '))
      const passed = ipcKeys.filter(k => report.playback[k].pass).map(k => k.slice(f.length + 1))
      check(`playback ${f} 片段判定（ipc）`, passed.length > 0, passed.length ? '通過路徑：' + passed.join('、') : '所有 ipc 路徑皆失敗')
    }
  }
  check('WebGPU device 未遺失', !lost, lost ? '遺失：' + lost : '正常')
  report.deviceLost = lost
  log(`SUMMARY 失敗 ${report.failed} 項；ACES stress max ${a.stress.max.toFixed(3)} 碼值；電池供電 ${report.machine.onBattery ? '是' : '否'}`)
  ipcRenderer.send('done', report)
}
main().catch(e => { report.failed++; report.error = e.stack; log('ERROR ' + e.stack); ipcRenderer.send('done', report) })
