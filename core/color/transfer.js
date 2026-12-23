'use strict'
// Transfer functions. Input to *Decode is normalized code value (0..1 after range decode).

// Sony S-Log3, 18% grey at code 420/1023. Constants from the Sony S-Log3 definition (see report).
const SLOG3_BREAK_Y = 171.2102946929 / 1023

function slog3Decode(y) {
  if (y >= SLOG3_BREAK_Y) return Math.pow(10, (1023 * y - 420) / 261.5) * 0.19 - 0.01
  return (1023 * y - 95) * 0.01125 / (171.2102946929 - 95)
}

function slog3Encode(x) {
  if (x >= 0.01125) return (420 + Math.log10((x + 0.01) / 0.19) * 261.5) / 1023
  return (x * (171.2102946929 - 95) / 0.01125 + 95) / 1023
}

// ACEScct (ACES 1.2+). Linear ACEScg in, log-ish code value out.
const CCT_X_BRK = 0.0078125
const CCT_A = 10.5402377416545
const CCT_B = 0.0729055341958355
const CCT_Y_BRK = CCT_A * CCT_X_BRK + CCT_B

function acescctEncode(x) {
  if (x <= CCT_X_BRK) return CCT_A * x + CCT_B
  return (Math.log2(x) + 9.72) / 17.52
}

function acescctDecode(y) {
  if (y <= CCT_Y_BRK) return (y - CCT_B) / CCT_A
  return Math.pow(2, y * 17.52 - 9.72)
}

// BT.1886 with white 1 and black 0 is a pure 2.4 power. Odd-symmetric so out-of-range values invert.
function bt1886Decode(v) {
  return v < 0 ? -Math.pow(-v, 2.4) : Math.pow(v, 2.4)
}

function bt1886Encode(L) {
  return L < 0 ? -Math.pow(-L, 1 / 2.4) : Math.pow(L, 1 / 2.4)
}

// IEC 61966-2-1 sRGB. Odd-symmetric like bt1886 so out-of-range values invert.
function srgbDecode(v) {
  const a = Math.abs(v)
  const y = a <= 0.04045 ? a / 12.92 : Math.pow((a + 0.055) / 1.055, 2.4)
  return v < 0 ? -y : y
}

function srgbEncode(L) {
  const a = Math.abs(L)
  const y = a <= 0.0031308 ? 12.92 * a : 1.055 * Math.pow(a, 1 / 2.4) - 0.055
  return L < 0 ? -y : y
}

module.exports = { slog3Decode, slog3Encode, acescctEncode, acescctDecode, CCT_Y_BRK, bt1886Decode, bt1886Encode, srgbDecode, srgbEncode }
