'use strict'
// 色卡 LUT：makeChart() 產生 16-bit sRGB TIFF（33³ 恆等色塊，固定亂序，色塊間為中性灰），
// chartToCube() 讀回使用者在 Lightroom 調色後匯出的影像，輸出顯示域 .cube（LUT_3D_SIZE 33，紅色變化最快）。
// 解碼 TIFF／PNG／JPEG 為 rgb16 由呼叫端負責（core/photo.js）。

const N = 33
const TOTAL = N * N * N
const PATCH = 8            // 色塊邊長（像素）
const CENTRE_FROM = 2      // 8×8 色塊的中央 4×4：像素 2..5
const CENTRE_TO = 5
const GUTTER = 4           // 色塊之間的中性灰間距（像素）
const PITCH = PATCH + GUTTER
const COLS = 150
const ROWS = Math.ceil(TOTAL / COLS)
const WIDTH = GUTTER + COLS * PITCH
const HEIGHT = GUTTER + (ROWS + 1) * PITCH   // 第 0 列為標記列，色塊從第 1 列開始
const GREY = 0.5
const MARKERS = 8          // 標記列：8 個灰階色塊，亮度 k/7 由暗到亮
const MARKER_TOL = 0.02
const MARKER_MIN_SPAN = 0.3
const SHUFFLE_SEED = 0x51d2c0de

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

// ORDER[k] = 第 k 個色塊位置放的恆等索引（i = r + 33g + 1089b，紅色變化最快）；INV 為反向對照。
const ORDER = (() => {
  const perm = new Uint32Array(TOTAL)
  for (let i = 0; i < TOTAL; i++) perm[i] = i
  const rand = rng(SHUFFLE_SEED)
  for (let i = TOTAL - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    const t = perm[i]; perm[i] = perm[j]; perm[j] = t
  }
  return perm
})()
const INV = (() => {
  const inv = new Uint32Array(TOTAL)
  for (let k = 0; k < TOTAL; k++) inv[ORDER[k]] = k
  return inv
})()

const code16 = v => Math.round(v * 65535)

function dataOrigin(k) {
  return { x0: GUTTER + (k % COLS) * PITCH, y0: GUTTER + (1 + Math.floor(k / COLS)) * PITCH }
}
function markerOrigin(m) {
  return { x0: GUTTER + m * PITCH, y0: GUTTER }
}

// ICC 描述檔：與匯出共用 core/color/icc.js
const { srgbIccProfile } = require('./color/icc')
const { iccDescription } = require('./photo')

// ---------- TIFF（16-bit RGB，未壓縮，little-endian，內嵌 ICC） ----------
function encodeTiff16(rgb16, width, height, icc) {
  const pixBytes = width * height * 6
  const pix = Buffer.alloc(pixBytes)
  for (let i = 0; i < width * height * 3; i++) pix.writeUInt16LE(rgb16[i], i * 2)
  const bpsOff = 8 + pixBytes
  const iccOff = bpsOff + 6
  const ifdOff = iccOff + icc.length + ((icc.length % 2) ? 1 : 0)
  const bps = Buffer.alloc(6)
  bps.writeUInt16LE(16, 0); bps.writeUInt16LE(16, 2); bps.writeUInt16LE(16, 4)

  const entries = [
    [256, 4, 1, width],
    [257, 4, 1, height],
    [258, 3, 3, bpsOff],
    [259, 3, 1, 1],
    [262, 3, 1, 2],
    [273, 4, 1, 8],
    [277, 3, 1, 3],
    [278, 4, 1, height],
    [279, 4, 1, pixBytes],
    [284, 3, 1, 1],
    [34675, 7, icc.length, iccOff],
  ]
  const ifd = Buffer.alloc(2 + entries.length * 12 + 4)
  ifd.writeUInt16LE(entries.length, 0)
  entries.forEach(([tag, type, count, value], i) => {
    const o = 2 + i * 12
    ifd.writeUInt16LE(tag, o)
    ifd.writeUInt16LE(type, o + 2)
    ifd.writeUInt32LE(count, o + 4)
    if (type === 3 && count === 1) ifd.writeUInt16LE(value, o + 8)
    else ifd.writeUInt32LE(value, o + 8)
  })

  const head = Buffer.alloc(8)
  head.write('II', 0, 'latin1')
  head.writeUInt16LE(42, 2)
  head.writeUInt32LE(ifdOff, 4)
  const iccPad = icc.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)
  return Buffer.concat([head, pix, bps, icc, iccPad, ifd])
}

// ---------- 色卡 ----------
function paint(rgb16, width, x0, y0, rgb) {
  const px = rgb.map(code16)
  for (let y = 0; y < PATCH; y++) {
    for (let x = 0; x < PATCH; x++) {
      const o = ((y0 + y) * width + x0 + x) * 3
      rgb16[o] = px[0]; rgb16[o + 1] = px[1]; rgb16[o + 2] = px[2]
    }
  }
}

function makeChart() {
  const rgb16 = new Uint16Array(WIDTH * HEIGHT * 3).fill(code16(GREY))
  for (let m = 0; m < MARKERS; m++) {
    const { x0, y0 } = markerOrigin(m)
    const g = m / (MARKERS - 1)
    paint(rgb16, WIDTH, x0, y0, [g, g, g])
  }
  for (let k = 0; k < TOTAL; k++) {
    const i = ORDER[k]
    const rgb = [i % N, Math.floor(i / N) % N, Math.floor(i / (N * N))].map(q => q / (N - 1))
    const { x0, y0 } = dataOrigin(k)
    paint(rgb16, WIDTH, x0, y0, rgb)
  }
  const icc = srgbIccProfile()
  return { tiff: encodeTiff16(rgb16, WIDTH, HEIGHT, icc), width: WIDTH, height: HEIGHT, rgb16, icc }
}

// 色塊中央 4×4 的中位數（每通道），回傳 0–1。
function cellMedian(rgb16, width, x0, y0) {
  const buf = new Uint16Array(16)
  const out = [0, 0, 0]
  for (let c = 0; c < 3; c++) {
    let n = 0
    for (let y = CENTRE_FROM; y <= CENTRE_TO; y++) {
      for (let x = CENTRE_FROM; x <= CENTRE_TO; x++) {
        buf[n++] = rgb16[((y0 + y) * width + x0 + x) * 3 + c]
      }
    }
    buf.sort()
    out[c] = Math.min(1, Math.max(0, (buf[7] + buf[8]) / 2 / 65535))
  }
  return out
}

function checkGeometry(rgb16, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || rgb16.length !== width * height * 3) {
    throw Error('像素資料長度與圖片尺寸不符，請確認解碼是否正確。')
  }
  if (width === WIDTH && height === HEIGHT) return
  if (width === HEIGHT && height === WIDTH) {
    throw Error(`圖片尺寸為 ${width}×${height}，與色卡方向相反，疑似旋轉 90°，請旋轉回原方向後再試。`)
  }
  if (width < WIDTH || height < HEIGHT) {
    throw Error(`圖片尺寸不符：預期 ${WIDTH}×${HEIGHT}，收到 ${width}×${height}，疑似被裁切或縮放，請匯出完整色卡，並請勿縮放。`)
  }
  throw Error(`圖片尺寸不符：預期 ${WIDTH}×${HEIGHT}，收到 ${width}×${height}，請勿縮放或加上邊框，請以原始大小匯出。`)
}

// 依方向對應標記色塊位置：若圖片被旋轉或翻轉，標記會出現在對應的鏡射位置，依序讀出仍為由暗到亮。
const ORIENTATIONS = [
  ['', (x0, y0) => [x0, y0]],
  ['旋轉 180°', (x0, y0) => [WIDTH - PATCH - x0, HEIGHT - PATCH - y0]],
  ['左右翻轉', (x0, y0) => [WIDTH - PATCH - x0, y0]],
  ['上下翻轉', (x0, y0) => [x0, HEIGHT - PATCH - y0]],
]

function rampAt(rgb16, width, pos) {
  const mk = []
  for (let m = 0; m < MARKERS; m++) {
    const [x0, y0] = pos(markerOrigin(m).x0, markerOrigin(m).y0)
    const rgb = cellMedian(rgb16, width, x0, y0)
    mk.push((rgb[0] + rgb[1] + rgb[2]) / 3)
  }
  const span = mk[MARKERS - 1] - mk[0]
  const ascending = mk.every((v, i) => i === 0 || v - mk[i - 1] >= -MARKER_TOL)
  return span >= MARKER_MIN_SPAN && ascending
}

function checkMarkers(rgb16, width) {
  for (const [name, pos] of ORIENTATIONS) {
    if (!rampAt(rgb16, width, pos)) continue
    if (name) throw Error(`圖片方向不正確（${name}），請還原方向後再試。`)
    return
  }
  throw Error('找不到色卡標記列（由暗到亮的灰階），這可能不是本程式產生的色卡。')
}

function chartToCube(rgb16, width, height) {
  checkGeometry(rgb16, width, height)
  checkMarkers(rgb16, width)
  const lines = [
    'TITLE "Chart LUT 33"',
    `LUT_3D_SIZE ${N}`,
  ]
  // 恆等索引 i 由紅到藍排列（紅色最快），對應色塊位置 INV[i]。
  for (let i = 0; i < TOTAL; i++) {
    const { x0, y0 } = dataOrigin(INV[i])
    const [r, g, b] = cellMedian(rgb16, width, x0, y0)
    lines.push(`${r.toFixed(6)} ${g.toFixed(6)} ${b.toFixed(6)}`)
  }
  return lines.join('\n') + '\n'
}

// 讀取 TIFF 的 BitsPerSample（第一個通道）；不是 TIFF 或沒有該標籤時回傳 null。
function tiffBitsPerSample(buf) {
  const sig = buf.toString('latin1', 0, 2)
  if (sig !== 'II' && sig !== 'MM') return null
  const le = sig === 'II'
  const u16 = p => (le ? buf.readUInt16LE(p) : buf.readUInt16BE(p))
  const u32 = p => (le ? buf.readUInt32LE(p) : buf.readUInt32BE(p))
  const ifd = u32(4)
  const n = u16(ifd)
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12
    if (u16(e) !== 258) continue
    const count = u32(e + 4)
    const at = count * 2 <= 4 ? e + 8 : u32(e + 8)
    return u16(at)
  }
  return null
}

// Lightroom 匯出的色卡檢查：必須是 16-bit 的 sRGB TIFF。回傳 null 表示可以使用，否則回傳中文說明。
function checkLrChartTiff(buf) {
  try {
    return checkLrChartTiffUnsafe(buf)
  } catch (_) {
    return '色卡 TIFF 可能已損毀，無法讀取。請重新在 Lightroom 匯出。'
  }
}
function checkLrChartTiffUnsafe(buf) {
  const sig = buf.toString('latin1', 0, 2)
  if (sig !== 'II' && sig !== 'MM') return '請匯出 TIFF 格式（16-bit、sRGB）。'
  const bits = tiffBitsPerSample(buf)
  if (bits !== 16) return '請在 Lightroom 匯出 16-bit TIFF（目前為 ' + (bits || '未知') + '-bit）。'
  const icc = iccDescription(buf)
  if (!icc || !/sRGB/i.test(icc)) return '圖片不是 sRGB 色彩空間（或沒有色彩描述檔）。請在 Lightroom 匯出時選擇 sRGB。'
  return null
}

module.exports = {
  checkLrChartTiff, tiffBitsPerSample,
  makeChart, chartToCube, srgbIccProfile, encodeTiff16,
  CHART: { N, TOTAL, PATCH, GUTTER, PITCH, COLS, ROWS, WIDTH, HEIGHT, MARKERS, SHUFFLE_SEED },
  patchOrder: () => Uint32Array.from(ORDER),
}
