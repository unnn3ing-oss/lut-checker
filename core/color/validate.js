'use strict'
// One validation for the CPU reference and the GPU host (gpu/gpu.js pack). Both throw the same
// messages for the same bad settings, so a rejection on one side is a rejection on the other.
const LUT = require('./lut')
const { WB_MIN_K, WB_MAX_K } = require('./grade')

const INPUTS = {
  'slog3-cine': { kind: 'slog3', gamut: 'sgamut3cine' },
  'slog3-s3': { kind: 'slog3', gamut: 'sgamut3' },
  rec709: { kind: 'rec709', gamut: 'rec709' },
  // 照片：sRGB（顯示參考，sRGB 編碼）與相機 RAW（場景線性 ACES AP0，見 grade.baselineStops）
  srgb: { kind: 'srgb', gamut: 'rec709', photo: true },
  raw: { kind: 'raw', gamut: 'ap0', photo: true },
}

// Every LUT must declare its input space. Scene and output LUTs take ACEScct or S-Log3 codes;
// display LUTs take display-encoded values.
const LUT_SPACES = {
  [LUT.CLASS.SCENE]: ['acescct', 'slog3-sgamut3cine', 'slog3-sgamut3'],
  [LUT.CLASS.OUTPUT]: ['acescct', 'slog3-sgamut3cine', 'slog3-sgamut3'],
  [LUT.CLASS.DISPLAY]: ['display'],
}

const isNum = v => typeof v === 'number' && Number.isFinite(v)

function fail(msg) {
  throw Error(msg)
}

function validate(input, opts = {}) {
  if (!input || typeof input !== 'object') fail('input is required')
  const spec = INPUTS[input.input]
  if (!spec) fail('unknown input: ' + input.input)
  const { bits, range, codes } = input
  if (spec.photo) {
    if (bits !== 8 && bits !== 16) fail('photo bit depth must be 8 or 16')
    if (range !== 'full') fail('photo range must be "full"')
  } else {
    if (bits !== 8 && bits !== 10) fail('bit depth must be 8 or 10')
    if (range !== 'full' && range !== 'limited') fail('range must be "full" or "limited"')
  }
  if (!Array.isArray(codes) && !ArrayBuffer.isView(codes)) fail('codes must be an array')
  if (codes.length % 3) fail('codes length must be a multiple of 3')
  const max = 2 ** bits - 1
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]
    if (!Number.isInteger(c) || c < 0 || c > max) fail(`code ${c} is outside 0..${max}`)
  }
  const num = (name, v, dflt) => {
    if (v === undefined) return dflt
    if (!isNum(v)) fail(name + ' must be a finite number')
    return v
  }
  const exposureStops = num('exposureStops', opts.exposureStops, 0)
  const asShotK = num('asShotK', opts.asShotK, 5500)
  const targetK = num('targetK', opts.targetK, asShotK)
  const tint = num('tint', opts.tint, 0)
  for (const [name, k] of [['asShotK', asShotK], ['targetK', targetK]]) {
    if (k < WB_MIN_K || k > WB_MAX_K) fail(name + ' must be between ' + WB_MIN_K + ' and ' + WB_MAX_K + ' K')
  }
  const cdl = opts.cdl || { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], sat: 1 }
  for (const k of ['slope', 'offset', 'power']) {
    if (!Array.isArray(cdl[k]) || cdl[k].length !== 3 || !cdl[k].every(isNum)) fail(`cdl.${k} must be 3 finite numbers`)
  }
  if (!cdl.power.every(p => p > 0)) fail('cdl.power must be greater than 0')
  if (!isNum(cdl.sat)) fail('cdl.sat must be a finite number')

  const luts = { scene: null, output: null, display: null }
  const seen = new Set()
  for (const entry of opts.luts || []) {
    const { cls, lut, space } = entry || {}
    const allowed = LUT_SPACES[cls]
    if (!allowed) fail('LUT class must be scene, output or display: ' + cls)
    if (seen.has(cls)) fail('only one ' + cls + ' LUT')
    seen.add(cls)
    if (!lut || !isNum(lut.size) || !lut.data) fail(cls + ' LUT must be a parsed cube (LUT.parseCube)')
    if (space === undefined) fail(cls + ' LUT input space is required (one of ' + allowed.join(', ') + ')')
    if (!allowed.includes(space)) fail(cls + ' LUT input space must be one of ' + allowed.join(', ') + ': ' + space)
    if (cls === LUT.CLASS.OUTPUT && (spec.kind === 'rec709' || spec.kind === 'srgb')) {
      fail('output LUT replaces the view transform and cannot be used with display-referred input')
    }
    luts[cls] = { lut, space }
  }

  let outBits = bits, outRange = range
  if (opts.outBits !== undefined) {
    if (opts.outBits !== 8 && opts.outBits !== 10) fail('output bit depth must be 8 or 10')
    outBits = opts.outBits
  }
  if (opts.outRange !== undefined) {
    if (opts.outRange !== 'full' && opts.outRange !== 'limited') fail('output range must be "full" or "limited"')
    outRange = opts.outRange
  }
  return { spec, bits, range, outBits, outRange, exposureStops, asShotK, targetK, tint, cdl, luts, n: codes.length / 3 }
}

module.exports = { validate, INPUTS, LUT_SPACES }
