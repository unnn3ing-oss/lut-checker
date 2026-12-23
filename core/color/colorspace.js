'use strict'
// Color spaces defined by CIE xy primaries and white. Matrices are derived here, not copied from
// vendor documents; core/color/oracle.py (OpenColorIO 2.6.0) checks them.
const M = require('./math')

const D65 = [0.3127, 0.329]
const D60_ACES = [0.32168, 0.33767]

const SPACES = {
  rec709: { prim: [[0.64, 0.33], [0.3, 0.6], [0.15, 0.06]], white: D65, cat: 'bradford' },
  // Sony S-Gamut3.Cine: primary input for this project. Values from colour-science; not checked
  // against the Sony PDF (see the report).
  sgamut3cine: { prim: [[0.766, 0.275], [0.225, 0.8], [0.089, -0.087]], white: D65, cat: 'cat02' },
  sgamut3: { prim: [[0.73, 0.28], [0.14, 0.855], [0.1, -0.05]], white: D65, cat: 'cat02' },
  ap1: { prim: [[0.713, 0.293], [0.165, 0.83], [0.128, 0.044]], white: D60_ACES },
  // ACES 2065-1 (AP0), the scene-linear space of camera RAW decoded with LibRaw -o 6. Same D60 white as AP1.
  ap0: { prim: [[0.7347, 0.2653], [0.0, 1.0], [0.0001, -0.077]], white: D60_ACES, cat: 'bradford' },
}

function xyToXyz(x, y) {
  return [x / y, 1, (1 - x - y) / y]
}

// Cone-response adaptation. CAT02 is used for camera input transforms (checked against OCIO's
// Sony S-Gamut3.Cine matrix to 5e-8; Bradford is 4.5e-3 off there). Bradford is used for display
// gamut conversions (checked against OCIO's Rec.709 matrix to 1e-6).
const CATS = {
  bradford: [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296],
  cat02: [0.7328, 0.4296, -0.1624, -0.7036, 1.6975, 0.0061, 0.0030, 0.0136, 0.9834],
}

function chromaticAdapt(srcXy, dstXy, method) {
  const C = CATS[method]
  if (!C) throw Error('unknown adaptation: ' + method)
  const Ci = M.inv3(C)
  const s = M.apply(C, xyToXyz(srcXy[0], srcXy[1]))
  const d = M.apply(C, xyToXyz(dstXy[0], dstXy[1]))
  const D = [d[0] / s[0], 0, 0, 0, d[1] / s[1], 0, 0, 0, d[2] / s[2]]
  return M.mul3(Ci, M.mul3(D, C))
}

function bradfordAdapt(srcXy, dstXy) {
  return chromaticAdapt(srcXy, dstXy, 'bradford')
}

// RGB (linear) to XYZ for given primaries and white, with white luminance Y = 1.
function rgbToXyz(prim, white) {
  const P = [0, 0, 0, 0, 0, 0, 0, 0, 0]
  for (let c = 0; c < 3; c++) {
    const [X, Y, Z] = xyToXyz(prim[c][0], prim[c][1])
    P[c] = X; P[3 + c] = Y; P[6 + c] = Z
  }
  const W = xyToXyz(white[0], white[1])
  const S = M.apply(M.inv3(P), W)
  return [P[0] * S[0], P[1] * S[1], P[2] * S[2], P[3] * S[0], P[4] * S[1], P[5] * S[2], P[6] * S[0], P[7] * S[1], P[8] * S[2]]
}

const AP1_TO_XYZ = rgbToXyz(SPACES.ap1.prim, SPACES.ap1.white)
const XYZ_TO_AP1 = M.inv3(AP1_TO_XYZ)

// Linear RGB of a named space to ACEScg (AP1). Adaptation from the space white to D60 uses the
// space's own method (cat02 for camera gamuts, bradford for Rec.709).
function toAcesCg(name) {
  const s = SPACES[name]
  if (!s) throw Error('unknown color space: ' + name)
  const toXyz = rgbToXyz(s.prim, s.white)
  return M.mul3(XYZ_TO_AP1, M.mul3(chromaticAdapt(s.white, SPACES.ap1.white, s.cat), toXyz))
}

function fromAcesCg(name) {
  return M.inv3(toAcesCg(name))
}

module.exports = { SPACES, D65, D60_ACES, xyToXyz, chromaticAdapt, bradfordAdapt, rgbToXyz, toAcesCg, fromAcesCg, AP1_TO_XYZ, XYZ_TO_AP1 }
