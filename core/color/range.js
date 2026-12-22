'use strict'
// Explicit code-value ranges. Every caller states bit depth and range; nothing is guessed.
// limited: luma black = 16 * 2^(b-8), white = 235 * 2^(b-8) for 8-bit (219 * 2^(b-8) span).
// full: 0 .. 2^b - 1.

function checkBits(bits) {
  if (bits !== 8 && bits !== 10) throw Error('unsupported bit depth: ' + bits)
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

module.exports = { decode, encode }
