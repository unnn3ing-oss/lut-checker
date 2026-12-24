'use strict'
// Explicit code-value ranges. Every caller states bit depth and range; nothing is guessed.
// limited: luma black = 16 * 2^(b-8), white = 235 * 2^(b-8) for 8-bit (219 * 2^(b-8) span).
// full: 0 .. 2^b - 1.

function checkBits(bits) {
  if (bits !== 8 && bits !== 10 && bits !== 16) throw Error('unsupported bit depth: ' + bits)
}

function checkRange(range) {
  if (range !== 'full' && range !== 'limited') throw Error('range must be "full" or "limited": ' + range)
}

function decode(code, bits, range) {
  checkBits(bits)
  checkRange(range)
  const max = 2 ** bits - 1
  if (range === 'full') return code / max
  const s = 2 ** (bits - 8)
  return (code - 16 * s) / (219 * s)
}

function encode(v, bits, range) {
  checkBits(bits)
  checkRange(range)
  const max = 2 ** bits - 1
  let code
  if (range === 'full') {
    code = Math.round(v * max)
  } else {
    const s = 2 ** (bits - 8)
    code = Math.round(16 * s + 219 * s * v)
  }
  return Math.min(max, Math.max(0, code))
}

// S-Log3 曲線的輸入：y = a + b·E′。full 為 y = E′（碼值 / (2^b−1)）；limited 為 y = (16·2^(b−8) + 219·2^(b−8)·E′) / (2^b−1)，
// 10-bit 即 y = (64 + 876·E′) / 1023，也就是碼值 / 1023。曲線本身以碼值比例作為輸入（18% 灰在 420/1023）。
function curveAffine(bits, range) {
  checkBits(bits)
  checkRange(range)
  if (range === 'full') return [0, 1]
  const max = 2 ** bits - 1
  const s = 2 ** (bits - 8)
  return [16 * s / max, 219 * s / max]
}

function curveInput(e, bits, range) {
  const [a, b] = curveAffine(bits, range)
  return a + b * e
}

module.exports = { decode, encode, curveAffine, curveInput }
