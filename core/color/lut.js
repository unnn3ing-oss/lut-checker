'use strict'
// .cube 3D LUT: parsing ported from the validation in index.html (not modified there), with
// DOMAIN_MIN/DOMAIN_MAX support, and tetrahedral sampling ported from index.html sampleInto().

const CLASS = Object.freeze({ SCENE: 'scene', OUTPUT: 'output', DISPLAY: 'display' })
const SIZES = [17, 33, 65]

function parseCube(text) {
  let n = 0, data, count = 0, bad = 0
  let domainMin = [0, 0, 0], domainMax = [1, 1, 1]
  const seen = new Set()
  const num = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
  let line = 0
  const fail = s => { throw Error('第 ' + line + ' 行｜' + s) }
  for (const raw of text.split(/\r\n?|\n/)) {
    line++
    const s = raw.split('#', 1)[0].trim()
    if (!s) continue
    const [key, ...args] = s.split(/\s+/)
    if (/^[A-Za-z]/.test(key)) {
      if (count || seen.has(key)) fail('標頭重複或位置錯誤')
      seen.add(key)
      if (key === 'TITLE' && /^TITLE\s+"[^"]*"$/.test(s)) continue
      if (key === 'LUT_3D_SIZE' && args.length === 1 && SIZES.includes(+args[0])) {
        n = +args[0]
        data = new Float64Array(3 * n ** 3)
        continue
      }
      if ((key === 'DOMAIN_MIN' || key === 'DOMAIN_MAX') && args.length === 3 && args.every(x => num.test(x))) {
        const v = args.map(Number)
        if (key === 'DOMAIN_MIN') domainMin = v; else domainMax = v
        continue
      }
      if (key === 'LUT_3D_INPUT_RANGE' && args.length === 2 && args.every((x, i) => num.test(x) && +x === i)) continue
      fail('不支援此指令或數值：' + key.slice(0, 40))
    }
    if (!n || count >= n ** 3) fail('缺少 LUT_3D_SIZE 或資料過多')
    const row = [key, ...args]
    if (row.length !== 3 || !row.every(x => num.test(x) && Number.isFinite(+x))) fail('需要三個有限 RGB 數值')
    for (let i = 0; i < 3; i++) data[count * 3 + i] = +row[i]
    count++
  }
  if (!n || count !== n ** 3) fail('資料不完整，讀到 ' + count + ' 筆，預期 ' + (n ? n ** 3 : '先宣告格數'))
  if (seen.has('LUT_3D_INPUT_RANGE') && (seen.has('DOMAIN_MIN') || seen.has('DOMAIN_MAX'))) fail('請勿重複指定輸入域')
  for (let i = 0; i < 3; i++) if (!(domainMax[i] > domainMin[i])) fail('輸入域上限必須大於下限')
  return { size: n, data, domainMin, domainMax, bad }
}

// Tetrahedral sample at normalized grid coordinates (0..1 per channel). Ported from index.html.
const F = new Float64Array(3)
function tetra(d, n, r, g, b, out) {
  const m = n - 1, n3 = 3 * n
  const p0 = r * m, p1 = g * m, p2 = b * m
  const b0 = Math.min(n - 2, Math.floor(p0)), b1 = Math.min(n - 2, Math.floor(p1)), b2 = Math.min(n - 2, Math.floor(p2))
  F[0] = p0 - b0; F[1] = p1 - b1; F[2] = p2 - b2
  let i = 0, j = 1, k = 2, t
  if (F[j] > F[i]) { t = i; i = j; j = t }
  if (F[k] > F[j]) { t = j; j = k; k = t }
  if (F[j] > F[i]) { t = i; i = j; j = t }
  const a = 3 * (b0 + n * (b1 + n * b2))
  const h = a + (i === 0 ? 3 : i === 1 ? n3 : n3 * n)
  const l = h + (j === 0 ? 3 : j === 1 ? n3 : n3 * n)
  const q = l + (k === 0 ? 3 : k === 1 ? n3 : n3 * n)
  const fi = F[i], fj = F[j], fk = F[k]
  for (let c = 0; c < 3; c++) out[c] = d[a + c] * (1 - fi) + d[h + c] * (fi - fj) + d[l + c] * (fj - fk) + d[q + c] * fk
  return out
}

// Input is clamped to the LUT domain for lookup; outOfDomain reports whether clamping happened.
function sampleDetail(lut, p) {
  let outOfDomain = false
  const t = [0, 1, 2].map(c => {
    const span = lut.domainMax[c] - lut.domainMin[c]
    const v = (p[c] - lut.domainMin[c]) / span
    if (v < 0 || v > 1) outOfDomain = true
    return Math.min(1, Math.max(0, v))
  })
  const rgb = tetra(lut.data, lut.size, t[0], t[1], t[2], new Float64Array(3))
  return { rgb: Array.from(rgb), outOfDomain }
}

function sample(lut, p) {
  return sampleDetail(lut, p).rgb
}

module.exports = { CLASS, SIZES, parseCube, sample, sampleDetail, tetra }
