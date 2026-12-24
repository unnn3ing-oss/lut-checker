'use strict'
// 回歸測試：載入 4 張照片與 1 支影片並來回切換，每次切換後主預覽都必須有影像內容（不能空白）。
// 影片是單一紅色系的純色畫面：每次切回時顏色必須一致，且紅色為主。
// 用法：node tests/ui/preview-switch.js（需要 xvfb-run、Electron、ffmpeg 與 python3＋Pillow）
// 環境變數：FFMPEG（ffmpeg 路徑，預設 ffmpeg）、ELECTRON（預設 app/node_modules/.bin/electron）、OUT（截圖輸出資料夾）。
const { spawn, execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ROOT = path.join(__dirname, '..', '..')
const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const ELECTRON = process.env.ELECTRON || path.join(ROOT, 'app', 'node_modules', '.bin', 'electron')
const PORT = 9333
const OUT = process.env.OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'cgl-preview-'))
const SOURCES = ['testsrc2', 'smptehdbars', 'mandelbrot', 'gradients']
const VIDEO_COLOUR = '0xC03020' // 影片的純色（紅色系）
const VIDEO_RGB = [0xC0, 0x30, 0x20] // 上面純色的 RGB
const SEQUENCE = [0, 1, 2, 3, 4, 1, 4, 0, 3, 4, 2]
const VIDEO_INDEX = 4

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function connect () {
  for (let i = 0; i < 120; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
      const page = list.find(t => t.type === 'page')
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
        let id = 0
        const pending = new Map()
        ws.onmessage = ev => {
          const m = JSON.parse(ev.data)
          if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result) }
        }
        const send = (method, params = {}) => new Promise((res, rej) => { const i2 = ++id; pending.set(i2, { res, rej }); ws.send(JSON.stringify({ id: i2, method, params })) })
        const evaluate = async expr => {
          const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
          if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400))
          return r.result.value
        }
        const shot = async file => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(file, Buffer.from(r.data, 'base64')) }
        return { ws, evaluate, shot }
      }
    } catch (_) { /* 尚未啟動 */ }
    await sleep(500)
  }
  throw new Error('無法連線到 Electron 除錯埠')
}

// 以 python（Pillow）計算主預覽區域的平均亮度與標準差。
function previewStats (file, rect) {
  const code = `
import sys, json
from PIL import Image, ImageStat
im = Image.open(sys.argv[1]).convert('RGB')
r = json.loads(sys.argv[2])
crop = im.crop((int(r['x']), int(r['y']), int(r['x'] + r['width']), int(r['y'] + r['height'])))
st = ImageStat.Stat(crop)
print(json.dumps({'mean': sum(st.mean) / 3, 'std': sum(st.stddev) / 3, 'rgb': st.mean}))
`
  return JSON.parse(execFileSync('python3', ['-I', '-c', code, file, JSON.stringify(rect)]).toString())
}

async function main () {
  const media = path.join(OUT, 'media')
  fs.mkdirSync(media, { recursive: true })
  const files = SOURCES.map((src, i) => {
    const f = path.join(media, `p${i}.png`)
    execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `${src}=size=640x480`, '-frames:v', '1', f])
    return f
  })
  const video = path.join(media, 'v0.mp4')
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${VIDEO_COLOUR}:size=640x480:rate=25:duration=2`, '-c:v', 'mpeg4', '-q:v', '3', '-pix_fmt', 'yuv420p', video])
  files.push(video)
  const env = { ...process.env, CGL_TEST_CDP: String(PORT), CGL_TEST_ADD: files.join(':'), P0_SOFTWARE_GPU: '1', FFMPEG }
  const flags = ['--no-sandbox', '--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-webgpu-adapter=swiftshader',
    '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--disable-vulkan-surface', '--use-angle=swiftshader', '--ignore-gpu-blocklist']
  const app = spawn('xvfb-run', ['-a', ELECTRON, path.join(ROOT, 'app'), ...flags], { env, detached: true, stdio: 'ignore' })
  let failed = 0
  let videoRgb = null
  try {
    const c = await connect()
    await sleep(3000)
    for (let i = 0; i < 120; i++) { if (await c.evaluate(`document.querySelectorAll('#list .media').length === ${files.length} && !document.querySelector('#s-exp').disabled`)) break; await sleep(500) }
    for (let n = 0; n < SEQUENCE.length; n++) {
      const idx = SEQUENCE[n]
      await c.evaluate(`document.querySelectorAll('#list .media')[${idx}].click(); 'ok'`)
      await sleep(2500)
      const rect = await c.evaluate(`(() => { const r = document.querySelector('#gpuStage').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`)
      const file = path.join(OUT, `switch-${n}-item${idx}.png`)
      await c.shot(file)
      const st = previewStats(file, rect)
      // 空白畫面平均亮度約 20（深色底）；有影像時平均亮度明顯較高。漸層等平滑影像標準差較小，因此兩者都檢查。
      // 照片：空白畫面平均亮度約 20；影像的平均亮度與標準差都較高。影片為純色，標準差天生很低，只檢查平均亮度。
      let ok = st.mean > 40 && (idx === VIDEO_INDEX || st.std > 5)
      let note = ''
      if (idx === VIDEO_INDEX) {
        // 影片：預覽的平均顏色應接近來源純色、紅色為主，且每次切回時與第一次相同（允許小誤差）
        const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 16)
        const redDominant = st.rgb[0] > st.rgb[1] + 20 && st.rgb[0] > st.rgb[2] + 20
        const same = !videoRgb || near(st.rgb, videoRgb)
        const matchesSource = near(st.rgb, VIDEO_RGB)
        if (!videoRgb) videoRgb = st.rgb
        ok = ok && redDominant && same && matchesSource
        note = ` rgb=${st.rgb.map(v => v.toFixed(0)).join(',')} 接近來源色=${matchesSource} 紅色為主=${redDominant} 與首次一致=${same}`
      }
      if (!ok) failed++
      console.log(`${ok ? 'PASS' : 'FAIL'} 切換到第 ${idx + 1} 項 mean=${st.mean.toFixed(1)} std=${st.std.toFixed(1)}${note} ${file}`)
    }
    c.ws.close()
  } finally {
    try { process.kill(-app.pid, 'SIGTERM') } catch (_) { /* 已結束 */ }
  }
  if (failed) { console.error(`${failed} 次切換後預覽空白或顏色不符`); process.exit(1) }
  console.log(`全部 ${SEQUENCE.length} 次切換後預覽都有影像，影片顏色一致。截圖：${OUT}`)
  process.exit(0)
}

main().catch(err => { console.error(err); process.exit(1) })
