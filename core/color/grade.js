'use strict'
// Grade steps. All are zero-identity at their neutral parameters.
const M = require('./math')
const CS = require('./colorspace')

function exposureGain(stops) {
  return Math.pow(2, stops)
}

// Planckian locus approximation (Kim et al. 2002), valid 1667 K .. 25000 K.
function planckXy(T) {
  let x
  if (T <= 4000) x = -0.2661239e9 / T ** 3 - 0.2343589e6 / T ** 2 + 0.8776956e3 / T + 0.17991
  else x = -3.0258469e9 / T ** 3 + 2.1070379e6 / T ** 2 + 0.2226347e3 / T + 0.24039
  let y
  if (T <= 2222) y = -1.1063814 * x ** 3 - 1.34811020 * x ** 2 + 2.18555832 * x - 0.20219683
  else if (T <= 4000) y = -0.9549476 * x ** 3 - 1.37418593 * x ** 2 + 2.09137015 * x - 0.16748867
  else y = 3.0817580 * x ** 3 - 5.8733867 * x ** 2 + 3.75112997 * x - 0.37001483
  return [x, y]
}

// Offset along the normal in CIE 1960 uv by duv (positive = above the locus, greener).
function planckDuvXy(T, duv) {
  const uv = ([x, y]) => {
    const d = -2 * x + 12 * y + 3
    return [4 * x / d, 6 * y / d]
  }
  const [u, v] = uv(planckXy(T))
  const [u2, v2] = uv(planckXy(T * 1.001))
  const du = u2 - u, dv = v2 - v
  const n = Math.hypot(du, dv)
  // positive duv moves up in v (above the locus, greener); normal = (dv, -du) / |t|
  const uu = u + duv * (dv / n), vv = v + duv * (-du / n)
  const d = 2 * uu - 8 * vv + 4
  return [3 * uu / d, 2 * vv / d]
}

// White balance in ACEScg, CAT02. asShotK is the illuminant the neutral was shot under (default 5500);
// targetK is the illuminant the image is corrected to look like under (default = asShotK).
// Source white = planckian(targetK) with duv = 0.0005 * tint; destination white = planckian(asShotK).
// Neutrals are assumed to be targetK-colored, so targetK > asShotK maps them toward the warmer
// asShotK white (warmer image); positive tint is greener illuminant, so the image goes magenta.
// targetK == asShotK and tint 0 is exact identity.
const WB_MIN_K = 2000
const WB_MAX_K = 12000
function wbMatrix(asShotK = 5500, targetK = asShotK, tint = 0) {
  for (const [name, k] of [['asShotK', asShotK], ['targetK', targetK]]) {
    if (!(k >= WB_MIN_K && k <= WB_MAX_K)) throw Error(name + ' must be between ' + WB_MIN_K + ' and ' + WB_MAX_K + ' K')
  }
  if (targetK === asShotK && tint === 0) return M.identity3()
  const src = planckDuvXy(targetK, 0.0005 * tint)
  const dst = planckDuvXy(asShotK, 0)
  const ap1 = CS.AP1_TO_XYZ
  return M.mul3(CS.XYZ_TO_AP1, M.mul3(CS.chromaticAdapt(src, dst, 'cat02'), ap1))
}

const NEUTRAL_CDL = { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], sat: 1 }
const LUMA709 = [0.2126, 0.7152, 0.0722]

// ASC CDL, noClamp variant: negative bases bypass the power so no value is clipped.
function cdl(rgb, p) {
  const sop = [0, 1, 2].map(c => {
    const base = rgb[c] * p.slope[c] + p.offset[c]
    return base > 0 ? Math.pow(base, p.power[c]) : base
  })
  const luma = LUMA709[0] * sop[0] + LUMA709[1] * sop[1] + LUMA709[2] * sop[2]
  return sop.map(v => luma + p.sat * (v - luma))
}

// 相機 RAW 的基準曝光（臆測值，未經實機校正）：RAW 的線性資料在 -4（不自動提亮）輸出時偏暗，先加 +1 EV 作為起點，
// 使用者可以再用曝光滑桿調整。這個值只套用在 'raw' 輸入，CPU 與 GPU 都以同一個常數計算。
const RAW_BASELINE_STOPS = 1.0

// 輸入的基準曝光（stops）：只有 RAW 有。
function baselineStops(kind) {
  return kind === 'raw' ? RAW_BASELINE_STOPS : 0
}

module.exports = { WB_MIN_K, WB_MAX_K, exposureGain, wbMatrix, cdl, NEUTRAL_CDL, planckXy, planckDuvXy, RAW_BASELINE_STOPS, baselineStops }
