'use strict'
// Row-major 3x3 helpers. A matrix is a flat array of 9 numbers.

function identity3() {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1]
}

function mul3(A, B) {
  const out = new Array(9)
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c]
    }
  }
  return out
}

function inv3(M) {
  const [a, b, c, d, e, f, g, h, i] = M
  const A = e * i - f * h
  const B = -(d * i - f * g)
  const C = d * h - e * g
  const det = a * A + b * B + c * C
  if (!Number.isFinite(det) || Math.abs(det) < 1e-300) throw Error('singular 3x3 matrix')
  return [A, -(b * i - c * h), b * f - c * e,
    B, a * i - c * g, -(a * f - c * d),
    C, -(a * h - b * g), a * e - b * d].map(v => v / det)
}

function apply(M, v) {
  return [
    M[0] * v[0] + M[1] * v[1] + M[2] * v[2],
    M[3] * v[0] + M[4] * v[1] + M[5] * v[2],
    M[6] * v[0] + M[7] * v[1] + M[8] * v[2],
  ]
}

module.exports = { identity3, mul3, inv3, apply }
