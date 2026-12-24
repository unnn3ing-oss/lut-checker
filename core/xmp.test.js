'use strict'
// Lightroom preset（.xmp）→ .cube 的測試（node --test core/xmp.test.js）。只使用合成的 preset，不含任何實際的使用者檔案。
const test = require('node:test')
const assert = require('node:assert/strict')
const X = require('./xmp')

const NS = 'http://ns.adobe.com/camera-raw-settings/1.0/'
const xmp = (attrs = {}, extra = '') => {
  const a = Object.entries(attrs).map(([k, v]) => `crs:${k}="${v}"`).join('\n    ')
  return `<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:crs="${NS}"
    ${a}>${extra}</rdf:Description>
</rdf:RDF></x:xmpmeta>`
}
const N = X.SIZE
// 解析 .cube 成 (r,g,b) 格點索引 → [R,G,B]（行序與 parseCube 一致：r 最快）
function table (cube) {
  const rows = cube.split('\n').filter(l => /^[-0-9.]+ [-0-9.]+ [-0-9.]+$/.test(l)).map(l => l.split(' ').map(Number))
  assert.equal(rows.length, N ** 3)
  return (r, g, b) => rows[r + g * N + b * N * N]
}
const conv = (preset, strength = 100) => table(X.presetToCube(preset, { strength }).cube)
const ID = conv(xmp({}))
const at = v => Math.round(v * (N - 1)) // 0..1 → 格點索引
const grey = v => at(v)
const lum = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

test('空的 preset 是恆等變換', () => {
  const r = X.presetToCube(xmp({}), { strength: 100 })
  assert.deepEqual(r.applied, [])
  assert.deepEqual(r.ignored, [])
  const t = table(r.cube)
  for (let b = 0; b < N; b += 4) for (let g = 0; g < N; g += 4) for (let rr = 0; rr < N; rr += 4) {
    const c = t(rr, g, b)
    const want = [rr, g, b].map(v => v / (N - 1))
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(c[i] - want[i]) < 1e-5, `identity at ${rr},${g},${b}`)
  }
})

test('網格為 33³', () => {
  const r = X.presetToCube(xmp({}), { strength: 100 })
  assert.match(r.cube, /LUT_3D_SIZE 33\n/)
  assert.equal(X.SIZE, 33)
})

test('強度 0 是恆等，強度 50 落在恆等與完整套用之間', () => {
  const src = xmp({ Exposure2012: '1', Vibrance: '50' })
  const zero = conv(src, 0), full = conv(src, 100), half = conv(src, 50)
  const i = grey(0.5)
  assert.ok(Math.abs(zero(i, i, i)[0] - i / (N - 1)) < 1e-5)
  const mid = (zero(i, i, i)[0] + full(i, i, i)[0]) / 2
  assert.ok(Math.abs(half(i, i, i)[0] - mid) < 1e-5, '50% 為恆等與完整結果的中點')
})

test('曝光：正值變亮、負值變暗', () => {
  const i = grey(0.5)
  const up = conv(xmp({ Exposure2012: '1' }))(i, i, i)[0], dn = conv(xmp({ Exposure2012: '-1' }))(i, i, i)[0]
  assert.ok(up > ID(i, i, i)[0] && ID(i, i, i)[0] > dn)
})

test('對比：正值拉開暗部與亮部，負值變平', () => {
  const plus = conv(xmp({ Contrast2012: '60' })), minus = conv(xmp({ Contrast2012: '-60' }))
  assert.ok(plus(grey(0.25), grey(0.25), grey(0.25))[0] < 0.25)
  assert.ok(plus(grey(0.75), grey(0.75), grey(0.75))[0] > 0.75)
  assert.ok(minus(grey(0.25), grey(0.25), grey(0.25))[0] > 0.25)
  assert.ok(minus(grey(0.75), grey(0.75), grey(0.75))[0] < 0.75)
})

test('高光與陰影：分別只影響亮部或暗部', () => {
  const hi = conv(xmp({ Highlights2012: '100' })), sh = conv(xmp({ Shadows2012: '100' }))
  const h = grey(0.75), d = grey(0.25)
  assert.ok(hi(h, h, h)[0] > ID(h, h, h)[0], '高光提亮亮部')
  assert.ok(Math.abs(hi(grey(0.06), grey(0.06), grey(0.06))[0] - ID(grey(0.06), grey(0.06), grey(0.06))[0]) < 1e-3, '高光不影響暗部')
  assert.ok(sh(d, d, d)[0] > ID(d, d, d)[0], '陰影提亮暗部')
  assert.ok(Math.abs(sh(h, h, h)[0] - ID(h, h, h)[0]) < 1e-3, '陰影不影響亮部')
})

test('黑色與白色：負黑色壓低最暗處，正白色提高最亮處', () => {
  const blk = conv(xmp({ Blacks2012: '-100' })), wht = conv(xmp({ Whites2012: '100' }))
  assert.ok(blk(1, 1, 1)[0] < ID(1, 1, 1)[0])
  assert.ok(wht(N - 2, N - 2, N - 2)[0] > ID(N - 2, N - 2, N - 2)[0])
})

test('參數曲線：0 與 1 固定不動，作用只在 Split 之間的區段', () => {
  const p = conv(xmp({ ParametricShadows: '100', ParametricLights: '-100' }))
  assert.equal(p(0, 0, 0)[0], 0, '0 固定')
  assert.equal(p(N - 1, N - 1, N - 1)[0], 1, '1 固定')
  const d = grey(0.12)
  assert.ok(p(d, d, d)[0] > ID(d, d, d)[0], '陰影區段提亮')
  const l = grey(0.6)
  assert.ok(p(l, l, l)[0] < ID(l, l, l)[0], '亮部區段壓暗')
})

test('色調曲線：端點依原樣保留；缺少端點時以端點值水平延伸', () => {
  const full = '<crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>128, 191</rdf:li><rdf:li>255, 255</rdf:li></rdf:Seq></crs:ToneCurvePV2012>'
  const t = conv(xmp({}, full))
  assert.equal(t(0, 0, 0)[0], 0)
  assert.equal(t(N - 1, N - 1, N - 1)[0], 1)
  assert.ok(t(grey(0.5), grey(0.5), grey(0.5))[0] > 0.5 + 0.1, '中間調被提亮')
  const mid = '<crs:ToneCurvePV2012><rdf:Seq><rdf:li>128, 191</rdf:li></rdf:Seq></crs:ToneCurvePV2012>'
  const m = conv(xmp({}, mid))
  assert.ok(Math.abs(m(0, 0, 0)[0] - 191 / 255) < 1e-3, '缺少 x=0 時以第一點的值延伸到黑')
  assert.ok(Math.abs(m(N - 1, N - 1, N - 1)[0] - 191 / 255) < 1e-3, '缺少 x=1 時以最後一點的值延伸到白')
  assert.ok(X.presetToCube(xmp({}, full)).applied.includes('色調曲線'))
})

test('R 曲線只影響紅通道', () => {
  const extra = '<crs:ToneCurvePV2012Red><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>128, 220</rdf:li><rdf:li>255, 255</rdf:li></rdf:Seq></crs:ToneCurvePV2012Red>'
  const t = conv(xmp({}, extra))
  const i = grey(0.5)
  assert.ok(t(i, i, i)[0] > 0.5)
  assert.ok(Math.abs(t(i, i, i)[1] - i / (N - 1)) < 1e-5)
})

test('自然飽和度與飽和度：正值變鮮豔，−100 飽和度趨近灰階', () => {
  const pure = (tb, r, g, b) => { const c = tb(r, g, b); return Math.max(...c) - Math.min(...c) }
  const base = pure(ID, 16, 8, 8)
  assert.ok(pure(conv(xmp({ Vibrance: '100' })), 16, 8, 8) > base, '自然飽和度增加色彩範圍')
  assert.ok(pure(conv(xmp({ Saturation: '-100' })), 16, 8, 8) < base * 0.2, '飽和度 −100 幾乎變灰')
})

test('HSL：紅色色相偏移改變紅色；中性灰與極亮、極暗處的明亮度不變', () => {
  const shifted = conv(xmp({ HueAdjustmentRed: '100' }))
  const a = ID(N - 1, 4, 4), b = shifted(N - 1, 4, 4)
  assert.ok(Math.abs(a[1] - b[1]) > 0.01 || Math.abs(a[2] - b[2]) > 0.01, '紅色的色相改變')
  const all = conv(xmp({ LuminanceAdjustmentBlue: '-100', HueAdjustmentGreen: '60', SaturationAdjustmentRed: '50', LuminanceAdjustmentRed: '80' }))
  for (let i = 0; i < N; i += 2) {
    const c = all(i, i, i)
    assert.ok([0, 1, 2].every(k => Math.abs(c[k] - i / (N - 1)) < 1e-4), `灰階 ${i} 不變`)
  }
  // 極暗與極亮的彩色：明亮度門檻不作用
  const dark = conv(xmp({ LuminanceAdjustmentBlue: '-100' }))
  const dMid = Math.abs(lum(dark(6, 6, 20)) - lum(ID(6, 6, 20)))
  const dBlk = Math.abs(lum(dark(1, 1, 3)) - lum(ID(1, 1, 3)))
  assert.ok(dBlk < dMid * 0.25, '接近黑的藍色幾乎不動（門檻平滑遞減）')
  const dWht = Math.abs(lum(dark(N - 2, N - 2, N - 1)) - lum(ID(N - 2, N - 2, N - 1)))
  assert.ok(dWht < dMid * 0.25, '接近白的藍色幾乎不動')
})

test('HSL 明亮度：藍色段降低有彩度的藍色，不影響紅色', () => {
  const dark = conv(xmp({ LuminanceAdjustmentBlue: '-100' }))
  assert.ok(lum(dark(6, 6, 20)) < lum(ID(6, 6, 20)), '藍色變暗')
  assert.ok(Math.abs(lum(dark(20, 6, 6)) - lum(ID(20, 6, 6))) < 1e-3, '紅色不變')
})

test('黑白：ConvertToGrayscale 讓 R=G=B', () => {
  const c = conv(xmp({ ConvertToGrayscale: 'True' }))(20, 6, 6)
  assert.ok(Math.abs(c[0] - c[1]) < 1e-5 && Math.abs(c[1] - c[2]) < 1e-5)
})

test('分離色調：陰影偏藍時暗部偏藍', () => {
  const st = conv(xmp({ SplitToningShadowHue: '240', SplitToningShadowSaturation: '100' }))
  const a = ID(4, 4, 4), b = st(4, 4, 4)
  assert.ok(b[2] - b[0] > a[2] - a[0])
})

test('分離色調平衡：正值把分界往暗部移，高光色調範圍變大（方向已反轉）', () => {
  const mk = bal => conv(xmp({ SplitToningHighlightHue: '60', SplitToningHighlightSaturation: '100', SplitToningBalance: bal }))
  const i = grey(0.4)
  const pos = mk('100')(i, i, i), neg = mk('-100')(i, i, i)
  assert.ok(pos[2] < neg[2], '平衡 +100 時中間偏暗的灰受高光色（黃）影響較大')
})

test('陰影色調：正值為洋紅（綠降低），負值為綠', () => {
  const d = grey(0.2)
  const mag = conv(xmp({ ShadowTint: '100' }))(d, d, d)
  const grn = conv(xmp({ ShadowTint: '-100' }))(d, d, d)
  assert.ok(mag[1] < mag[0] && mag[1] < mag[2], '正值：綠降低（洋紅）')
  assert.ok(grn[1] > grn[0] && grn[1] > grn[2], '負值：綠升高')
})

test('白平衡只支援相對值：IncrementalTemperature 正值偏紅；絕對色溫被列為未支援', () => {
  const warm = conv(xmp({ IncrementalTemperature: '80' }))
  const i = grey(0.5)
  assert.ok(warm(i, i, i)[0] > ID(i, i, i)[0] && warm(i, i, i)[2] < ID(i, i, i)[2])
  const r = X.presetToCube(xmp({ Temperature: '5200' }), { strength: 100 })
  assert.ok(r.ignored.some(x => /白平衡（絕對色溫）/.test(x.name)))
})

test('未支援或非預設的設定全部列在 ignored（附中文名稱與原因），預設值不列', () => {
  const extra = '<crs:MaskGroupBasedCorrections><rdf:Seq><rdf:li>x</rdf:li></rdf:Seq></crs:MaskGroupBasedCorrections>'
  const r = X.presetToCube(xmp({
    Clarity2012: '30', Dehaze: '0', GrainAmount: '20', PostCropVignetteAmount: '-15', Sharpness: '40', SharpenRadius: '1.0',
    Texture: '0', LensProfileEnable: 'True', LuminanceSmoothing: '20', CropLeft: '0.1', ColorGradeBlending: '30',
    GrayMixerRed: '10', Brightness: '5', CameraProfile: 'Foo', HasCrop: 'False',
  }, extra), { strength: 100 })
  const names = r.ignored.map(i => i.name).join('|')
  for (const w of ['清晰度', '顆粒', '暈影', '銳利化', '鏡頭校正', '雜訊降低', '裁切', '色彩分級混合', '黑白混色', '舊版', '相機設定檔', '遮罩']) {
    assert.ok(names.includes(w), w)
  }
  assert.ok(!names.includes('去朦朧') && !names.includes('紋理') && !names.includes('SharpenRadius') && !names.includes('HasCrop'))
  for (const i of r.ignored) assert.match(i.reason, /[\u4e00-\u9fff]/)
  const look = X.presetToCube(xmp({}, '<crs:Look><rdf:Description crs:Name="Adobe Color"/></crs:Look>'))
  assert.ok(look.ignored.some(i => /相機設定檔 Look/.test(i.name)))
})

test('解析器：單引號、屬性值內的 >、多個 Description、註解、Look 子樹都正確處理', () => {
  const text = `<?xpacket begin="" ?><!-- note > here -->
<x:xmpmeta xmlns:x='adobe:ns:meta/'>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
 <rdf:Description rdf:about='' xmlns:crs='${NS}' crs:Exposure2012='+1.0' crs:Name='a>b'>
  <crs:Look><rdf:Description crs:Name='Look Profile' crs:Exposure2012='5'/></crs:Look>
 </rdf:Description>
 <rdf:Description rdf:about='' xmlns:crs='${NS}' crs:Contrast2012='10'/>
</rdf:RDF></x:xmpmeta>`
  const { values, look } = X.readSettings(text)
  assert.equal(values.get('Exposure2012'), '+1.0', '第一個 Description 的值')
  assert.equal(values.get('Contrast2012'), '10', '第二個 Description 也讀取')
  assert.equal(look, 'Look Profile', 'Look 名稱')
  const r = X.presetToCube(text, { strength: 100 })
  assert.ok(r.applied.includes('曝光') && r.applied.includes('對比'))
  assert.ok(r.ignored.some(i => /相機設定檔 Look/.test(i.name)))
})

test('解析器：找不到 crs 設定時報錯；DOCTYPE 與不成對的標籤被拒絕；大型檔案為線性時間', () => {
  assert.throws(() => X.presetToCube('<x>hello</x>'), /找不到 crs: 設定/)
  assert.throws(() => X.presetToCube('<!DOCTYPE x [<!ENTITY e "boom">]><x/>'), /DOCTYPE/)
  assert.throws(() => X.presetToCube('<rdf:Description xmlns:crs="' + NS + '"><a></b></rdf:Description>'), /不成對/)
  assert.throws(() => X.presetToCube(xmp({ Exposure2012: 'abc' })), /數值無效：Exposure2012/)
  const big = xmp({}, '<crs:Foo>' + 'x'.repeat(10) + '</crs:Foo>' + '<!-- c -->'.repeat(60000))
  const t0 = Date.now()
  X.parseXml(big)
  assert.ok(Date.now() - t0 < 2000, '約 0.6 MB 的解析應在 2 秒內')
  assert.throws(() => X.presetToCube('crs:' + 'a'.repeat(X.MAX_BYTES)), /超過 1 MiB/)
})

test('曲線點超出範圍時拒絕', () => {
  const extra = '<crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>300, 10</rdf:li></rdf:Seq></crs:ToneCurvePV2012>'
  assert.throws(() => X.presetToCube(xmp({}, extra)), /曲線點超出範圍/)
})
