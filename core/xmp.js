'use strict'
// Lightroom（Camera Raw）preset（.xmp）→ 3D LUT（.cube，顯示域，33³）。
//
// 重要：Adobe 的演算法不公開，這裡是以 sRGB 顯示值上的全域運算近似，不是逐像素相同的重現。近似如下：
//  - 一維部分（曝光、白平衡增益、對比、高光／陰影／白色／黑色、參數曲線、色調曲線、R／G／B 曲線）：
//    每個通道合併成一張一維表，並強制單調（只增不減）。曲線端點保持原樣；缺少端點時以端點值延伸（水平）。
//    參數曲線只在 0 與 1 之間作用（區段邊界由 Split 決定），0 與 1 固定不變。
//  - HSL 八色段：以色相距離的升餘弦權重（半徑 45°）加權，權重正規化。明亮度只作用在有彩度且不接近黑白的像素上，
//    所以中性灰與極亮、極暗處不動。
//  - 自然飽和度、飽和度：HSL 飽和度乘上 (1 + 量)；自然飽和度只作用在較不飽和的顏色上。
//  - 相機校正（紅／綠／藍原色）：以三個原色為中心的升餘弦權重（半徑 120°）插值，調整色相與飽和度。
//  - 分離色調、色彩分級、陰影色調：依亮度權重，把對應色相的顏色偏移（幅度係數 0.25）加在 RGB 上。
//    分離色調與色彩分級會讓灰階帶色，這是設計上的效果。
//  - 白平衡：只支援相對值（IncrementalTemperature／IncrementalTint），每單位約 0.15% 的紅藍／綠增益。
//  - 強度（0–100）：最終結果與恆等（不套用）之間線性混合。
// 無法對應的設定（需要空間濾波、遮罩、原始檔、相機資料，或舊版參數）不會默默被忽略：
// 只要值不是預設值，就會列在 ignored，附中文名稱與原因。

const CONVERTER_VERSION = 'xmp-2'
const MAX_BYTES = 1024 * 1024
const MAX_DEPTH = 256
const SIZE = 33
const N1D = 4096
const BANDS = ['Red', 'Orange', 'Yellow', 'Green', 'Aqua', 'Blue', 'Purple', 'Magenta']
const BAND_HUE = [0, 30, 60, 120, 180, 240, 270, 300]
const PRIMARY_HUE = [0, 120, 240]
const K_TONE = 0.25 // 高光／陰影／白色／黑色的幅度
const K_PARA = 0.25 // 參數曲線的幅度
const K_HUE = 0.3 // 色相滑桿：每單位 0.3 度
const K_LUM = 0.2 // 明亮度滑桿：每 100 單位 ±0.2
const K_TINT = 0.25 // 分離色調與色彩分級的偏移幅度
const HSL_RADIUS = 45
const CAL_RADIUS = 120

function fail (msg) { throw new Error(msg) }
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const clamp01 = v => clamp(v, 0, 1)

// ---------- XML：小型的線性時間分詞器 ----------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
function decode (s) {
  if (s.indexOf('&') < 0) return s
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (all, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, e) ? ENTITIES[e] : all
  })
}

// 回傳樹狀節點 { name, attrs, children, text }。單引號與雙引號的屬性值都可以；屬性值內的 '>' 不會結束標籤；
// 註解、處理指令與 CDATA 會略過；DOCTYPE 與其他宣告直接拒絕（不展開任何實體）。
function parseXml (text) {
  const root = { name: '#root', attrs: {}, children: [], text: '' }
  const stack = [root]
  const n = text.length
  let i = 0
  const NAME = /[A-Za-z_][\w.:-]*/y
  const ATTR = /\s*([A-Za-z_][\w.:-]*)\s*=\s*/y
  const WS = /\s*/y
  while (i < n) {
    const lt = text.indexOf('<', i)
    const stop = lt < 0 ? n : lt
    if (stop > i) stack[stack.length - 1].text += decode(text.slice(i, stop))
    if (lt < 0) break
    if (text.startsWith('<!--', lt)) {
      const e = text.indexOf('-->', lt + 4); if (e < 0) fail('註解未結束'); i = e + 3; continue
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const e = text.indexOf(']]>', lt); if (e < 0) fail('CDATA 未結束')
      stack[stack.length - 1].text += text.slice(lt + 9, e); i = e + 3; continue
    }
    if (text.startsWith('<?', lt)) {
      const e = text.indexOf('?>', lt + 2); if (e < 0) fail('處理指令未結束'); i = e + 2; continue
    }
    if (text.startsWith('<!', lt)) fail('不接受 DOCTYPE 或其他宣告')
    if (text[lt + 1] === '/') {
      const e = text.indexOf('>', lt); if (e < 0) fail('結束標籤未結束')
      const name = text.slice(lt + 2, e).trim()
      const top = stack.pop()
      if (stack.length === 0 || top.name !== name) fail('標籤不成對：' + name)
      i = e + 1
      continue
    }
    NAME.lastIndex = lt + 1
    const nm = NAME.exec(text)
    if (!nm) fail('XML 語法錯誤（位置 ' + lt + '）')
    const name = nm[0]
    let j = NAME.lastIndex
    const attrs = {}
    let selfClose = false
    for (;;) {
      WS.lastIndex = j; WS.exec(text); j = WS.lastIndex
      if (j >= n) fail('標籤未結束：' + name)
      if (text[j] === '>') { j++; break }
      if (text[j] === '/' && text[j + 1] === '>') { selfClose = true; j += 2; break }
      ATTR.lastIndex = j
      const a = ATTR.exec(text)
      if (!a) fail('屬性格式錯誤：' + name)
      j = ATTR.lastIndex
      const q = text[j]
      if (q !== '"' && q !== "'") fail('屬性值需要引號：' + a[1])
      const e = text.indexOf(q, j + 1)
      if (e < 0) fail('屬性值未結束：' + a[1])
      if (Object.prototype.hasOwnProperty.call(attrs, a[1])) fail('重複的屬性：' + a[1])
      attrs[a[1]] = decode(text.slice(j + 1, e))
      j = e + 1
    }
    const node = { name, attrs, children: [], text: '' }
    const parent = stack[stack.length - 1]
    parent.children.push(node)
    if (!selfClose) {
      if (stack.length >= MAX_DEPTH) fail('XML 巢狀層數過深')
      stack.push(node)
    }
    i = j
  }
  if (stack.length !== 1) fail('標籤未結束：' + stack[stack.length - 1].name)
  return root
}

// ---------- 讀出設定 ----------

const COMPLEX = '<complex>'
const META = new Set(['PresetType', 'Version', 'ProcessVersion', 'ToneCurveName2012', 'UUID', 'Name', 'Group', 'Copyright',
  'Amount', 'SupportsAmount', 'SupportsMonochrome', 'SupportsOutputReferred', 'Stubbed'])
// 預設值不同才算「有設定」的例外（其餘預設為 0、False 或空白）
const DEFAULTS = {
  CropRight: '1', CropBottom: '1', SharpenRadius: '1', SharpenDetail: '25', SharpenEdgeMasking: '0',
  ColorGradeBlending: '50', ParametricShadowSplit: '25', ParametricMidtoneSplit: '50', ParametricHighlightSplit: '75',
}

function isDefault (key, value) {
  if (value === COMPLEX) return false
  if (Object.prototype.hasOwnProperty.call(DEFAULTS, key)) return Number(value) === Number(DEFAULTS[key]) && value.trim() !== ''
  const v = value.trim()
  if (/^(true|false)$/i.test(v)) return v.toLowerCase() === 'false'
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(v)) return Number(v) === 0
  return ['', 'Custom', 'Normal', 'Off', 'None'].includes(v)
}

// 已由本程式處理的設定（不論值為何都不列為未支援）
const HANDLED = new RegExp('^(' + [
  'Exposure2012', 'Contrast2012', 'Highlights2012', 'Shadows2012', 'Whites2012', 'Blacks2012',
  'Parametric(Shadows|Darks|Lights|Highlights|ShadowSplit|MidtoneSplit|HighlightSplit)',
  'Vibrance', 'Saturation',
  '(Hue|Saturation|Luminance)Adjustment(Red|Orange|Yellow|Green|Aqua|Blue|Purple|Magenta)',
  '(Red|Green|Blue)(Hue|Saturation)', 'ShadowTint',
  'SplitToning(Shadow|Highlight)(Hue|Saturation)', 'SplitToningBalance',
  'ColorGrade(Shadow|Midtone|Highlight|Global)(Hue|Sat|Lum)',
  'ConvertToGrayscale', 'IncrementalTemperature', 'IncrementalTint',
  'ToneCurvePV2012(Red|Green|Blue)?',
].join('|') + ')$')

function categoryOf (key) {
  if (/^(Temperature|Tint)$/.test(key)) return ['白平衡（絕對色溫）', '需要原始檔的白平衡，只支援相對值（IncrementalTemperature／IncrementalTint）']
  if (/^PostCropVignette/.test(key)) return ['暈影', '依位置變化的效果，尚未支援']
  if (/^Mask/.test(key)) return ['遮罩（局部調整）', '局部遮罩需要空間資料，尚未支援']
  if (/^(Lens|Chromatic|Defringe|Perspective|Transform|Distortion|Vignette)/.test(key)) return ['鏡頭校正', '需要鏡頭資料，尚未支援']
  if (/^(LuminanceSmoothing|ColorNoise|LuminanceNoise|Noise)/.test(key)) return ['雜訊降低', '需要空間濾波，尚未支援']
  if (/^(Crop|HasCrop|Straighten|ConstrainToWarp|Aspect)/.test(key)) return ['裁切／拉直', '幾何變換，尚未支援']
  if (/^Grain/.test(key)) return ['顆粒', '隨機雜訊，尚未支援']
  if (/^(Sharpen|Sharpness)/.test(key)) return ['銳利化', '空間濾波，尚未支援（輸出時的銳利化請在 Lightroom 關閉）']
  if (/^Clarity/.test(key)) return ['清晰度', '需要空間濾波，尚未支援']
  if (/^Dehaze/.test(key)) return ['去朦朧', '需要空間濾波，尚未支援']
  if (/^Texture/.test(key)) return ['紋理', '需要空間濾波，尚未支援']
  if (/^(GrayMixer|Gray)/.test(key)) return ['黑白混色', 'B&W 混色尚未支援']
  if (/^ColorGradeBlending/.test(key)) return ['色彩分級混合', '色彩分級的混合量尚未支援']
  if (/^CameraProfile|^Profile/.test(key)) return ['相機設定檔', '設定檔需要相機的色彩資料，尚未支援']
  if (/^(Exposure|Contrast|Highlights|Shadows|Whites|Blacks|Brightness|Saturation|Vibrance|Hue|Luminance|Clarity|ToneCurve)$/.test(key)) return ['舊版（非 2012）設定', '舊版參數，本程式只支援 2012 系列']
  return ['其他設定', '尚未支援']
}

function readSettings (text) {
  const root = parseXml(text)
  const values = new Map()
  const curves = {}
  let look = null
  let hasNs = false
  const setVal = (key, v) => { if (!values.has(key)) values.set(key, v) }
  const liTexts = node => {
    const out = []
    const walk = nd => { for (const c of nd.children) { if (c.name === 'rdf:li') out.push(c.text.trim()); else walk(c) } }
    walk(node)
    return out
  }
  const visit = node => {
    for (const c of node.children) {
      if (c.name === 'crs:Look') {
        const find = nd => { if (nd.attrs['crs:Name'] !== undefined) return nd.attrs['crs:Name']; for (const x of nd.children) { const r = find(x); if (r !== null) return r } return null }
        const nm = find(c)
        look = nm === null ? 'Look' : nm
        continue
      }
      if (c.name === 'rdf:Description') {
        for (const [k, v] of Object.entries(c.attrs)) {
          if (k === 'xmlns:crs') hasNs = true
          if (k.startsWith('crs:')) { hasNs = true; setVal(k.slice(4), v) }
        }
        visit(c)
        continue
      }
      if (c.name.startsWith('crs:')) {
        hasNs = true
        const key = c.name.slice(4)
        if (/^ToneCurvePV2012(Red|Green|Blue)?$/.test(key)) {
          const pts = []
          for (const t of liTexts(c)) {
            const m = /^([+-]?[\d.]+)\s*,\s*([+-]?[\d.]+)$/.exec(t)
            if (!m) fail('曲線點格式錯誤：' + key)
            const x = Number(m[1]), y = Number(m[2])
            if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 255 || y < 0 || y > 255) fail('曲線點超出範圍：' + key)
            pts.push([x / 255, y / 255])
          }
          if (pts.length > 64) fail('曲線點過多：' + key)
          pts.sort((a, b) => a[0] - b[0])
          const dedup = []
          for (const p of pts) if (!dedup.length || p[0] > dedup[dedup.length - 1][0]) dedup.push(p)
          curves[key] = dedup
          setVal(key, COMPLEX)
          continue
        }
        setVal(key, c.children.length === 0 ? c.text.trim() : COMPLEX)
        continue
      }
      visit(c)
    }
  }
  visit(root)
  if (!hasNs) fail('找不到 crs: 設定（這不是 Lightroom 的 preset 檔）')
  return { values, curves, look }
}

// ---------- 參數 ----------

function buildParams (values, curves, look) {
  const num = (k, lo, hi, d = 0) => {
    const raw = values.get(k)
    if (raw === undefined || raw === COMPLEX) return d
    const t = raw.trim()
    if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) fail('數值無效：' + k)
    return clamp(Number(t), lo, hi)
  }
  const bandVals = prefix => BANDS.map(b => num(prefix + b, -100, 100))
  const curve = k => (curves[k] && curves[k].length ? curves[k] : null)
  const splits = [num('ParametricShadowSplit', 0, 100, 25), num('ParametricMidtoneSplit', 0, 100, 50), num('ParametricHighlightSplit', 0, 100, 75)]
  const p = {
    exposure: num('Exposure2012', -5, 5),
    contrast: num('Contrast2012', -100, 100),
    highlights: num('Highlights2012', -100, 100),
    shadows: num('Shadows2012', -100, 100),
    whites: num('Whites2012', -100, 100),
    blacks: num('Blacks2012', -100, 100),
    para: {
      shadows: num('ParametricShadows', -100, 100),
      darks: num('ParametricDarks', -100, 100),
      lights: num('ParametricLights', -100, 100),
      highlights: num('ParametricHighlights', -100, 100),
      splits: splits.slice().sort((a, b) => a - b),
    },
    vibrance: num('Vibrance', -100, 100),
    saturation: num('Saturation', -100, 100),
    hsl: { hue: bandVals('HueAdjustment'), sat: bandVals('SaturationAdjustment'), lum: bandVals('LuminanceAdjustment') },
    calib: {
      hue: [num('RedHue', -100, 100), num('GreenHue', -100, 100), num('BlueHue', -100, 100)],
      sat: [num('RedSaturation', -100, 100), num('GreenSaturation', -100, 100), num('BlueSaturation', -100, 100)],
      shadowTint: num('ShadowTint', -100, 100),
    },
    split: {
      shadowHue: num('SplitToningShadowHue', 0, 360), shadowSat: num('SplitToningShadowSaturation', 0, 100),
      highlightHue: num('SplitToningHighlightHue', 0, 360), highlightSat: num('SplitToningHighlightSaturation', 0, 100),
      balance: num('SplitToningBalance', -100, 100),
    },
    grade: {
      shadow: { hue: num('ColorGradeShadowHue', 0, 360), sat: num('ColorGradeShadowSat', 0, 100), lum: num('ColorGradeShadowLum', -100, 100) },
      midtone: { hue: num('ColorGradeMidtoneHue', 0, 360), sat: num('ColorGradeMidtoneSat', 0, 100), lum: num('ColorGradeMidtoneLum', -100, 100) },
      highlight: { hue: num('ColorGradeHighlightHue', 0, 360), sat: num('ColorGradeHighlightSat', 0, 100), lum: num('ColorGradeHighlightLum', -100, 100) },
      global: { hue: num('ColorGradeGlobalHue', 0, 360), sat: num('ColorGradeGlobalSat', 0, 100), lum: num('ColorGradeGlobalLum', -100, 100) },
    },
    grayscale: String(values.get('ConvertToGrayscale') || '').trim().toLowerCase() === 'true',
    wb: { temp: num('IncrementalTemperature', -100, 100), tint: num('IncrementalTint', -100, 100) },
    curves: { composite: curve('ToneCurvePV2012'), r: curve('ToneCurvePV2012Red'), g: curve('ToneCurvePV2012Green'), b: curve('ToneCurvePV2012Blue') },
    look,
  }
  return p
}

// ---------- 數學 ----------

const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t) }
const srgbToLin = v => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))
const linToSrgb = v => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)
function raisedCos (d, r) { const t = d / r; return t >= 1 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * t) }
function hueDist (a, b) { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d }
function bump (y, c, hw) { const t = Math.abs(y - c) / hw; return t >= 1 ? 0 : (1 - t * t) * (1 - t * t) }

function hslToRgb (h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s
  const hp = ((h % 360) + 360) % 360 / 60
  const x = c * (1 - Math.abs(hp % 2 - 1))
  let r = 0, g = 0, b = 0
  if (hp < 1) [r, g] = [c, x]
  else if (hp < 2) [r, g] = [x, c]
  else if (hp < 3) [g, b] = [c, x]
  else if (hp < 4) [g, b] = [x, c]
  else if (hp < 5) [r, b] = [x, c]
  else [r, b] = [c, x]
  const m = l - c / 2
  return [r + m, g + m, b + m]
}

function rgbToHsl (r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
  const l = (mx + mn) / 2
  const d = mx - mn
  if (d === 0) return [0, 0, l]
  const s = d / (1 - Math.abs(2 * l - 1))
  let h
  if (mx === r) h = ((g - b) / d) % 6
  else if (mx === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  return [((h * 60) + 360) % 360, s, l]
}

// 單調三次 Hermite（Fritsch–Carlson）。曲線端點保持原樣；缺少 x=0 或 x=1 時，以最近的端點值水平延伸。
function monotoneCurve (pts) {
  if (!pts || pts.length < 1) return x => x
  const P = pts.map(p => [p[0], p[1]])
  if (P[0][0] > 0) P.unshift([0, P[0][1]])
  if (P[P.length - 1][0] < 1) P.push([1, P[P.length - 1][1]])
  if (P.length < 2) return x => x
  const n = P.length
  const d = []
  for (let k = 0; k < n - 1; k++) d.push((P[k + 1][1] - P[k][1]) / (P[k + 1][0] - P[k][0]))
  const m = new Array(n)
  m[0] = d[0]; m[n - 1] = d[n - 2]
  for (let k = 1; k < n - 1; k++) m[k] = d[k - 1] * d[k] > 0 ? (d[k - 1] + d[k]) / 2 : 0
  for (let k = 0; k < n - 1; k++) {
    if (d[k] === 0) { m[k] = 0; m[k + 1] = 0; continue }
    const a = m[k] / d[k], b = m[k + 1] / d[k]
    const s2 = a * a + b * b
    if (s2 > 9) { const t = 3 / Math.sqrt(s2); m[k] = t * a * d[k]; m[k + 1] = t * b * d[k] }
  }
  return x => {
    x = clamp01(x)
    let k = 0
    while (k < n - 2 && x > P[k + 1][0]) k++
    const h = P[k + 1][0] - P[k][0]
    const t = (x - P[k][0]) / h
    const t2 = t * t, t3 = t2 * t
    return (2 * t3 - 3 * t2 + 1) * P[k][1] + (t3 - 2 * t2 + t) * h * m[k] + (-2 * t3 + 3 * t2) * P[k + 1][1] + (t3 - t2) * h * m[k + 1]
  }
}

// 一維表：取樣後強制單調（取前綴最大值）
function sampleMonotone (f) {
  const arr = new Float64Array(N1D)
  let prev = 0
  for (let i = 0; i < N1D; i++) {
    const v = clamp01(f(i / (N1D - 1)))
    prev = Math.max(prev, v)
    arr[i] = prev
  }
  return arr
}
function lookup (arr, v) {
  const x = clamp01(v) * (N1D - 1)
  const i = Math.min(N1D - 2, Math.floor(x))
  const t = x - i
  return arr[i] * (1 - t) + arr[i + 1] * t
}

// 參數曲線：四個區段以 Split 為邊界，每段是 16·t²(1−t)² 的鐘形（段內平滑、邊界為 0）。0 與 1 是邊界，因此固定不動。
function paraWeight (y, bounds, i) {
  const a = bounds[i], c = bounds[i + 1]
  if (c - a <= 0 || y <= a || y >= c) return 0
  const t = (y - a) / (c - a)
  return 16 * t * t * (1 - t) * (1 - t)
}

// 單通道的一維鏈：WB 增益 → 曝光 → 對比 → 區域 → 參數曲線 → 複合曲線 → 通道曲線
function channelTable (p, gain, curve) {
  const exp2 = Math.pow(2, p.exposure)
  const c = p.contrast / 100
  const bounds = [0, ...p.para.splits.map(v => v / 100), 1]
  const pv = [p.para.shadows, p.para.darks, p.para.lights, p.para.highlights].map(v => v / 100)
  const comp = monotoneCurve(p.curves.composite)
  const chan = monotoneCurve(curve)
  return sampleMonotone(y0 => {
    let v = clamp01(linToSrgb(Math.max(0, srgbToLin(y0) * gain * exp2)))
    if (c > 0) v = v + c * (smoothstep(0, 1, v) - v)
    else if (c < 0) v = v + (-c) * (0.5 - Math.sin(Math.asin(clamp(1 - 2 * v, -1, 1)) / 3) - v)
    const reg = (p.blacks / 100) * bump(v, 0, 0.35) + (p.shadows / 100) * bump(v, 0.25, 0.35) +
      (p.highlights / 100) * bump(v, 0.75, 0.35) + (p.whites / 100) * bump(v, 1, 0.35)
    v = clamp01(v + K_TONE * reg)
    let para = 0
    for (let i = 0; i < 4; i++) para += pv[i] * paraWeight(v, bounds, i)
    v = clamp01(v + K_PARA * para)
    v = comp(v)
    return chan(v)
  })
}

// 3D 階段：HSL 八色段、相機校正、飽和度、分離色調、色彩分級、陰影色調、黑白
function colourStage (p, hasHsl, hasCal) {
  const cg = p.grade
  const split = p.split
  return (r, g, b) => {
    let [h, s, l] = rgbToHsl(r, g, b)
    if (hasHsl) {
      const w = BAND_HUE.map(c => raisedCos(hueDist(h, c), HSL_RADIUS))
      const W = w.reduce((a, x) => a + x, 0)
      if (W > 0) {
        let dh = 0, ds = 0, dl = 0
        for (let i = 0; i < 8; i++) {
          const wi = w[i] / W
          dh += wi * p.hsl.hue[i] * K_HUE
          ds += wi * p.hsl.sat[i] / 100
          dl += wi * p.hsl.lum[i] / 100
        }
        // 明亮度只作用在有彩度、且不接近黑或白的像素上
        const gate = smoothstep(0.02, 0.12, s) * smoothstep(0, 0.35, l) * (1 - smoothstep(0.65, 1, l))
        h += dh
        s *= (1 + ds)
        l = clamp01(l + dl * K_LUM * gate)
      }
    }
    if (hasCal) {
      const w = PRIMARY_HUE.map(c => raisedCos(hueDist(h, c), CAL_RADIUS))
      const W = w.reduce((a, x) => a + x, 0)
      if (W > 0) {
        let dh = 0, ds = 0
        for (let i = 0; i < 3; i++) {
          const wi = w[i] / W
          dh += wi * p.calib.hue[i] * K_HUE
          ds += wi * p.calib.sat[i] / 100
        }
        h += dh
        s *= (1 + ds)
      }
    }
    if (p.saturation) s *= (1 + p.saturation / 100)
    if (p.vibrance) s *= (1 + (p.vibrance / 100) * (1 - clamp01(s)))
    s = clamp01(s)
    let out = hslToRgb(h, s, clamp01(l))
    if (p.grayscale) { const Y = 0.2126 * out[0] + 0.7152 * out[1] + 0.0722 * out[2]; out = [Y, Y, Y] }
    const Y = 0.2126 * out[0] + 0.7152 * out[1] + 0.0722 * out[2]
    // 平衡：正值把分界往暗部移（高光色調範圍變大），負值往亮部移
    const mid = 0.5 - (split.balance / 200) * 0.25
    const wS = 1 - smoothstep(mid - 0.3, mid + 0.3, Y)
    const wH = smoothstep(mid - 0.3, mid + 0.3, Y)
    const wM = raisedCos(Math.abs(Y - 0.5), 0.5)
    const tint = (hue, amount) => { const c = hslToRgb(hue, 1, 0.5); for (let i = 0; i < 3; i++) out[i] += amount * (c[i] - 0.5) }
    if (split.shadowSat) tint(split.shadowHue, split.shadowSat / 100 * K_TINT * wS)
    if (split.highlightSat) tint(split.highlightHue, split.highlightSat / 100 * K_TINT * wH)
    // 陰影色調：正值為洋紅，負值為綠
    if (p.calib.shadowTint) tint(p.calib.shadowTint > 0 ? 300 : 120, Math.abs(p.calib.shadowTint) / 100 * 0.1 * wS)
    if (cg.shadow.sat) tint(cg.shadow.hue, cg.shadow.sat / 100 * K_TINT * wS)
    if (cg.midtone.sat) tint(cg.midtone.hue, cg.midtone.sat / 100 * K_TINT * wM)
    if (cg.highlight.sat) tint(cg.highlight.hue, cg.highlight.sat / 100 * K_TINT * wH)
    if (cg.global.sat) tint(cg.global.hue, cg.global.sat / 100 * K_TINT)
    const lum = cg.shadow.lum / 100 * wS + cg.midtone.lum / 100 * wM + cg.highlight.lum / 100 * wH + cg.global.lum / 100
    if (lum) for (let i = 0; i < 3; i++) out[i] += lum * 0.1
    return out.map(clamp01)
  }
}

// ---------- 公開 API ----------

// 未支援或非預設的設定（含 Look、遮罩、鏡頭、雜訊、裁切、B&W 混色、舊版參數等）。
function unhandledItems (values, look) {
  const out = []
  if (look) out.push({ name: '相機設定檔 Look（' + look + '）', reason: '設定檔需要相機的色彩資料，尚未支援' })
  for (const [key, value] of values) {
    if (HANDLED.test(key) || META.has(key)) continue
    if (isDefault(key, value)) continue
    const [cat, reason] = categoryOf(key)
    out.push({ name: cat + '（' + key + '）', reason })
  }
  return out
}

function appliedItems (p) {
  const out = []
  const any = arr => arr.some(x => x !== 0)
  if (p.exposure) out.push('曝光')
  if (p.contrast) out.push('對比')
  if (p.highlights || p.shadows || p.whites || p.blacks) out.push('高光／陰影／白色／黑色')
  if (any([p.para.shadows, p.para.darks, p.para.lights, p.para.highlights])) out.push('參數曲線')
  if (p.curves.composite) out.push('色調曲線')
  if (p.curves.r || p.curves.g || p.curves.b) out.push('R／G／B 曲線')
  if (p.vibrance) out.push('自然飽和度')
  if (p.saturation) out.push('飽和度')
  if (any(p.hsl.hue) || any(p.hsl.sat) || any(p.hsl.lum)) out.push('HSL 八色段')
  if (any(p.calib.hue) || any(p.calib.sat) || p.calib.shadowTint) out.push('相機校正')
  if (p.split.shadowSat || p.split.highlightSat) out.push('分離色調')
  const g = p.grade
  if (any([g.shadow.sat, g.midtone.sat, g.highlight.sat, g.global.sat, g.shadow.lum, g.midtone.lum, g.highlight.lum, g.global.lum])) out.push('色彩分級')
  if (p.grayscale) out.push('黑白')
  if (p.wb.temp || p.wb.tint) out.push('白平衡（相對）')
  return out
}

// 解析 preset 文字並產生 .cube 文字。strength：0–100（100 = 完整套用，0 = 恆等）。
// 回傳 { cube, applied: [中文名稱], ignored: [{ name, reason }] }
function presetToCube (text, { strength = 100 } = {}) {
  if (typeof text !== 'string') fail('preset 內容格式不正確')
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) fail('preset 檔案超過 1 MiB')
  const s = Number(strength)
  if (!Number.isFinite(s)) fail('強度數值無效')
  const k = clamp(s, 0, 100) / 100
  const { values, curves, look } = readSettings(text)
  const p = buildParams(values, curves, look)
  const hasHsl = [p.hsl.hue, p.hsl.sat, p.hsl.lum].some(a => a.some(x => x !== 0))
  const hasCal = [p.calib.hue, p.calib.sat].some(a => a.some(x => x !== 0)) || p.calib.shadowTint !== 0
  const hasStage3 = hasHsl || hasCal || p.saturation || p.vibrance || p.grayscale || p.split.shadowSat || p.split.highlightSat ||
    Object.values(p.grade).some(x => x.sat || x.lum)
  const gains = [1 + 0.0015 * p.wb.temp, 1 - 0.0015 * p.wb.tint, 1 - 0.0015 * p.wb.temp]
  const tables = [0, 1, 2].map(c => channelTable(p, gains[c], [p.curves.r, p.curves.g, p.curves.b][c]))
  const stage = hasStage3 ? colourStage(p, hasHsl, hasCal) : null
  const lines = ['TITLE "Lightroom preset"', `LUT_3D_SIZE ${SIZE}`, '']
  const n = SIZE - 1
  for (let b = 0; b < SIZE; b++) {
    for (let g = 0; g < SIZE; g++) {
      for (let r = 0; r < SIZE; r++) {
        const id = [r / n, g / n, b / n]
        let out = [lookup(tables[0], id[0]), lookup(tables[1], id[1]), lookup(tables[2], id[2])]
        if (stage) out = stage(out[0], out[1], out[2])
        for (let c = 0; c < 3; c++) out[c] = clamp01(id[c] + k * (out[c] - id[c]))
        lines.push(out[0].toFixed(6) + ' ' + out[1].toFixed(6) + ' ' + out[2].toFixed(6))
      }
    }
  }
  return {
    cube: lines.join('\n') + '\n',
    applied: k === 0 ? [] : appliedItems(p),
    ignored: unhandledItems(values, look),
  }
}

module.exports = { presetToCube, readSettings, parseXml, CONVERTER_VERSION, MAX_BYTES, SIZE }
