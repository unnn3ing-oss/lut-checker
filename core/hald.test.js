'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('os')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const H = require('./hald')
const LUT = require('./color/lut')
const { iccDescription } = require('./photo')

const FFMPEG = process.env.FFMPEG
const skip = FFMPEG ? false : '需要 FFMPEG 環境變數'
const { WIDTH, HEIGHT } = H.CHART
const MAX_CODE = 255

function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function ff(args, input) {
  return execFileSync(FFMPEG, ['-v', 'error', '-y', ...args], { input, maxBuffer: 1 << 30 })
}

// TIFF → rgb16（ffmpeg 解碼，代表呼叫端的解碼）
function decodeTiff(buf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hald-'))
  const f = path.join(dir, 'in.tif')
  fs.writeFileSync(f, buf)
  const raw = ff(['-i', f, '-f', 'rawvideo', '-pix_fmt', 'rgb48le', 'pipe:1'])
  fs.rmSync(dir, { recursive: true, force: true })
  const out = new Uint16Array(raw.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = raw.readUInt16LE(i * 2)
  return out
}

// rgb16 → 8-bit JPEG（quality 100）→ rgb16（ffmpeg）
function jpegRoundTrip(rgb16, w, h) {
  const rgb8 = Buffer.alloc(w * h * 3)
  for (let i = 0; i < rgb8.length; i++) rgb8[i] = Math.round(rgb16[i] / 257)
  const jpg = ff(['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${w}x${h}`, '-i', 'pipe:0',
    '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '1', '-pix_fmt', 'yuvj444p', '-f', 'mjpeg', 'pipe:1'], rgb8)
  const dec = ff(['-f', 'jpeg_pipe', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], jpg)
  const out = new Uint16Array(dec.length)
  for (let i = 0; i < dec.length; i++) out[i] = dec[i] * 257
  return out
}

function rotate180(rgb16, w, h) {
  const out = new Uint16Array(rgb16.length)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = ((h - 1 - y) * w + (w - 1 - x)) * 3, d = (y * w + x) * 3
    out[d] = rgb16[s]; out[d + 1] = rgb16[s + 1]; out[d + 2] = rgb16[s + 2]
  }
  return out
}

function rotate90(rgb16, w, h) { // 順時針 90°：新尺寸為 h×w
  const out = new Uint16Array(rgb16.length)
  const nw = h
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const ny = x, nx = h - 1 - y
    const s = (y * w + x) * 3, d = (ny * nw + nx) * 3
    out[d] = rgb16[s]; out[d + 1] = rgb16[s + 1]; out[d + 2] = rgb16[s + 2]
  }
  return out
}

function cropRight(rgb16, w, h) {
  const nw = w - 1
  const out = new Uint16Array(nw * h * 3)
  for (let y = 0; y < h; y++) for (let x = 0; x < nw; x++) {
    for (let c = 0; c < 3; c++) out[(y * nw + x) * 3 + c] = rgb16[(y * w + x) * 3 + c]
  }
  return { rgb16: out, w: nw, h }
}

// 以 .cube 內容解析後取樣（parser + tetrahedral），輸入／輸出皆為 0–1。
function cubeSampler(cubeText) {
  const lut = LUT.parseCube(cubeText)
  return p => LUT.sample(lut, p)
}

function randomColours(n, seed) {
  const r = rng(seed)
  return Array.from({ length: n }, () => [r(), r(), r()])
}

// ---------- chart and TIFF ----------
test('chart geometry and TIFF metadata', { skip }, () => {
  const chart = H.makeChart()
  assert.equal(chart.width, WIDTH)
  assert.equal(chart.height, HEIGHT)
  assert.equal(chart.rgb16.length, WIDTH * HEIGHT * 3)
  assert.equal(chart.tiff.subarray(0, 4).toString('latin1'), 'II*\0')
  assert.equal(iccDescription(chart.tiff), 'sRGB IEC61966-2.1')
  const decoded = decodeTiff(chart.tiff)
  assert.equal(decoded.length, chart.rgb16.length)
  assert.deepEqual(decoded, chart.rgb16)
})

test('patch order is a deterministic permutation', () => {
  const a = H.patchOrder()
  const b = H.patchOrder()
  assert.deepEqual(a, b)
  const seen = new Uint8Array(H.CHART.TOTAL)
  for (const i of a) seen[i] = 1
  assert.ok(seen.every(v => v === 1))
  assert.notDeepEqual(Array.from(a.slice(0, 4)), [0, 1, 2, 3])
})

// ---------- untouched chart → identity ----------
test('untouched chart gives identity within 1 8-bit code (TIFF round trip)', { skip }, () => {
  const chart = H.makeChart()
  const cube = H.chartToCube(decodeTiff(chart.tiff), WIDTH, HEIGHT)
  const f = cubeSampler(cube)
  let max = 0
  for (const p of randomColours(2000, 7)) {
    const out = f(p)
    for (let c = 0; c < 3; c++) max = Math.max(max, Math.abs(out[c] - p[c]) * MAX_CODE)
  }
  console.log(`identity (TIFF) max error: ${max.toFixed(3)} 8-bit codes`)
  assert.ok(max <= 1, `max error ${max} codes`)
})

test('untouched chart: in-memory rgb16 gives identity at grid points', () => {
  const chart = H.makeChart()
  const f = cubeSampler(H.chartToCube(chart.rgb16, WIDTH, HEIGHT))
  let max = 0
  for (let k = 0; k < 33; k++) {
    const v = k / 32
    const out = f([v, 1 - v, 0.5])
    max = Math.max(max, Math.abs(out[0] - v) * MAX_CODE, Math.abs(out[1] - (1 - v)) * MAX_CODE)
  }
  assert.ok(max <= 1, `max error ${max} codes`)
})

// ---------- known grade applied to the chart ----------
// 通道混合（每列加總為 1，保留中性灰）加上 γ 曲線。
const MIX = [[0.9, 0.1, 0], [0.05, 0.9, 0.05], [0, 0.2, 0.8]]
const GAMMA = 1.3
function grade(rgb) {
  const g = rgb.map(x => Math.pow(Math.min(1, Math.max(0, x)), GAMMA))
  return MIX.map(row => row[0] * g[0] + row[1] * g[1] + row[2] * g[2])
}

test('known curve and channel mix reproduce on random colours within 2 codes', { skip }, () => {
  const chart = H.makeChart()
  const graded = new Uint16Array(chart.rgb16.length)
  for (let i = 0; i < chart.rgb16.length; i += 3) {
    const out = grade([chart.rgb16[i] / 65535, chart.rgb16[i + 1] / 65535, chart.rgb16[i + 2] / 65535])
    for (let c = 0; c < 3; c++) graded[i + c] = Math.round(Math.min(1, Math.max(0, out[c])) * 65535)
  }
  const f = cubeSampler(H.chartToCube(decodeTiff(encodeGraded(chart, graded)), WIDTH, HEIGHT))
  let max = 0
  for (const p of randomColours(3000, 11)) {
    const want = grade(p)
    const got = f(p)
    for (let c = 0; c < 3; c++) max = Math.max(max, Math.abs(got[c] - Math.min(1, Math.max(0, want[c]))) * MAX_CODE)
  }
  console.log(`graded (TIFF) max error: ${max.toFixed(3)} 8-bit codes`)
  assert.ok(max <= 2, `max error ${max} codes`)
})

function encodeGraded(chart, rgb16) {
  return H.encodeTiff16(rgb16, WIDTH, HEIGHT, chart.icc)
}

// ---------- 8-bit JPEG quality 100 ----------
test('8-bit JPEG quality 100 return is tolerated', { skip }, () => {
  const chart = H.makeChart()
  const back = jpegRoundTrip(chart.rgb16, WIDTH, HEIGHT)
  const f = cubeSampler(H.chartToCube(back, WIDTH, HEIGHT))
  let max = 0
  for (const p of randomColours(2000, 23)) {
    const out = f(p)
    for (let c = 0; c < 3; c++) max = Math.max(max, Math.abs(out[c] - p[c]) * MAX_CODE)
  }
  console.log(`identity (JPEG q100) max error: ${max.toFixed(3)} 8-bit codes`)
  // JPEG 為有損失回傳，此處只做寬鬆上限檢查；實測最大誤差見上方輸出。
  assert.ok(max <= 6, `max error ${max} codes`)
})

// ---------- rejection ----------
test('wrong size, cropped, rotated and foreign images are rejected with Chinese messages', () => {
  const chart = H.makeChart()
  const { rgb16 } = chart
  const flat = new Uint16Array(WIDTH * HEIGHT * 3).fill(32768)

  const cropped = cropRight(rgb16, WIDTH, HEIGHT)
  assert.throws(() => H.chartToCube(cropped.rgb16, cropped.w, cropped.h), /尺寸不符/)
  assert.throws(() => H.chartToCube(rgb16, WIDTH - 2, HEIGHT), /尺寸不符/)
  assert.throws(() => H.chartToCube(rgb16.subarray(0, 100), WIDTH, HEIGHT), /長度與圖片尺寸不符/)
  assert.throws(() => H.chartToCube(rotate90(rgb16, WIDTH, HEIGHT), HEIGHT, WIDTH), /旋轉 90/)
  assert.throws(() => H.chartToCube(rotate180(rgb16, WIDTH, HEIGHT), WIDTH, HEIGHT), /旋轉 180/)
  assert.throws(() => H.chartToCube(flat, WIDTH, HEIGHT), /找不到色卡標記列/)
  assert.throws(() => H.chartToCube(rgb16, WIDTH, HEIGHT + 10), /尺寸不符/)
})

test('rotated chart with matching size is still caught by the marker row', () => {
  const chart = H.makeChart()
  assert.throws(() => H.chartToCube(rotate180(chart.rgb16, WIDTH, HEIGHT), WIDTH, HEIGHT), /旋轉 180/)
})

// ---------- .cube output ----------
test('cube output header is a standard 33 display-domain LUT', () => {
  const chart = H.makeChart()
  const cube = H.chartToCube(chart.rgb16, WIDTH, HEIGHT)
  const lines = cube.trim().split('\n')
  assert.equal(lines[1], 'LUT_3D_SIZE 33')
  assert.equal(lines.length, 2 + 33 * 33 * 33)
  // red fastest: the second data row only changes red
  const row = l => l.split(' ').map(Number)
  assert.ok(row(lines[3])[0] > row(lines[2])[0])
  assert.equal(row(lines[3])[1], row(lines[2])[1])
  LUT.parseCube(cube)
})

// ---------- ICC ----------
test('generated sRGB profile has the expected size and tag table', () => {
  const icc = H.srgbIccProfile()
  assert.equal(icc.readUInt32BE(0), icc.length)
  assert.equal(icc.toString('latin1', 36, 40), 'acsp')
  assert.equal(icc.toString('latin1', 16, 20), 'RGB ')
  assert.equal(icc.toString('latin1', 20, 24), 'XYZ ')
})

test('Lightroom 色卡往返：未修改的色卡 → 解碼 → .cube 為恆等 LUT', async () => {
  const E = require('./engine')
  const chart = H.makeChart()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgl-rt-'))
  const f = path.join(dir, 'chart.tif')
  fs.writeFileSync(f, chart.tiff)
  assert.equal(H.checkLrChartTiff(chart.tiff), null, '色卡本身是 16-bit sRGB')
  const d = await E.decodeFile(f)
  assert.equal(d.width, H.CHART.WIDTH)
  assert.equal(d.height, H.CHART.HEIGHT)
  const cube = H.chartToCube(d.codes, d.width, d.height)
  const lines = cube.trim().split('\n').filter(l => /^[0-9.]+ [0-9.]+ [0-9.]+$/.test(l))
  const N = H.CHART.N
  assert.equal(lines.length, N * N * N)
  let worst = 0
  lines.forEach((l, i) => {
    const [r, g, b] = l.split(' ').map(Number)
    const exp = [i % N, Math.floor(i / N) % N, Math.floor(i / (N * N))].map(q => q / (N - 1))
    worst = Math.max(worst, Math.abs(r - exp[0]), Math.abs(g - exp[1]), Math.abs(b - exp[2]))
  })
  assert.ok(worst < 0.002, '最大誤差 ' + worst)
})

test('Lightroom 色卡檢查：8-bit、非 sRGB 或沒有描述檔都拒絕', () => {
  const chart = H.makeChart()
  const px = new Uint16Array(4 * 4 * 3).fill(30000)
  const noIcc = H.encodeTiff16(px, 4, 4, Buffer.from('not-a-profile'))
  assert.match(H.checkLrChartTiff(noIcc), /sRGB/)
  const eight = Buffer.from(chart.tiff)
  // 把 BitsPerSample 改成 8（第一個通道）
  const ifd = eight.readUInt32LE(4)
  for (let i = 0; i < eight.readUInt16LE(ifd); i++) {
    const e = ifd + 2 + i * 12
    if (eight.readUInt16LE(e) === 258) { const at = eight.readUInt32LE(e + 8); eight.writeUInt16LE(8, at) }
  }
  assert.equal(H.tiffBitsPerSample(eight), 8)
  assert.match(H.checkLrChartTiff(eight), /16-bit/)
  assert.match(H.checkLrChartTiff(Buffer.from('PNG?')), /TIFF/)
})

test('尺寸不符的訊息提醒請勿縮放（裁切、縮放與方向）', () => {
  const small = new Uint16Array((WIDTH - 10) * (HEIGHT - 10) * 3)
  assert.throws(() => H.chartToCube(small, WIDTH - 10, HEIGHT - 10), /請勿縮放/)
  const big = new Uint16Array((WIDTH + 10) * (HEIGHT + 10) * 3)
  assert.throws(() => H.chartToCube(big, WIDTH + 10, HEIGHT + 10), /請勿縮放或加上邊框/)
  const rot = new Uint16Array(HEIGHT * WIDTH * 3)
  assert.throws(() => H.chartToCube(rot, HEIGHT, WIDTH), /旋轉 90°/)
})

test('損毀的色卡 TIFF 回傳中文說明，不拋出英文例外', () => {
  const whole = H.makeChart().tiff
  const cut = whole.subarray(0, 60)
  const msg = H.checkLrChartTiff(cut)
  assert.equal(typeof msg, 'string')
  assert.match(msg, /[\u4e00-\u9fff]/)
  assert.doesNotThrow(() => H.checkLrChartTiff(Buffer.from('II*\0\xff\xff\xff\xff', 'latin1')))
  assert.match(H.checkLrChartTiff(Buffer.from('II*\0\xff\xff\xff\xff', 'latin1')), /[\u4e00-\u9fff]/)
})
