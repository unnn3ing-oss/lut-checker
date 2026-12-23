'use strict'
// CPU reference of the fixed order in docs/colorgradelab/PLAN.md 5.2:
//   decode (explicit range) -> input transform -> linear: white balance, exposure
//   -> ACEScct: CDL (noClamp) -> ACEScg
//   -> scene LUT (declared space: ACEScct or S-Log3; converted there and back)
//   -> output: S-Log3 uses the output LUT (converted from ACEScg to its declared space)
//              or the external ACES 2.0 view (opts.view, not implemented here);
//              Rec.709 display-referred inverts with BT.1886 and does no tone mapping
//   -> display LUT (display-encoded values) -> quantize (explicit bit depth and range).
const R = require('./range')
const TF = require('./transfer')
const CS = require('./colorspace')
const GRADE = require('./grade')
const LUT = require('./lut')
const M = require('./math')
const SP = require('./spaces')
const { validate } = require('./validate')

const CCT = v => TF.acescctEncode(v)
// 輸出為 ACES 2.0 視圖的輸入（S-Log3 與相機 RAW）；Rec.709 與 sRGB 為顯示參考，不做色調映射。
const ACES_OUT = kind => kind === 'slog3' || kind === 'raw'

function renderCpu(input, opts = {}) {
  const v = validate(input, opts)
  const { spec, bits, range, n: N } = v
  const codes = input.codes
  const W = GRADE.wbMatrix(v.asShotK, v.targetK, v.tint)
  const gain = GRADE.exposureGain(v.exposureStops + GRADE.baselineStops(spec.kind))
  const toAces = CS.toAcesCg(spec.gamut)
  const fromAces709 = CS.fromAcesCg('rec709')
  const sceneLut = v.luts.scene, outLut = v.luts.output, dispLut = v.luts.display

  const acesOut = new Float64Array(3 * N)
  const display = ACES_OUT(spec.kind) && !opts.view && !outLut ? null : new Float64Array(3 * N)
  let outOfDomain = 0
  const rgb = [0, 0, 0]

  for (let p = 0; p < N; p++) {
    for (let c = 0; c < 3; c++) {
      const e = R.decode(codes[p * 3 + c], bits, range)
      rgb[c] = spec.kind === 'slog3' ? TF.slog3Decode(R.curveInput(e, bits, range))
        : spec.kind === 'srgb' ? TF.srgbDecode(e)
        : spec.kind === 'raw' ? e // 線性
        : TF.bt1886Decode(e)
    }
    let aces = M.apply(W, M.apply(toAces, rgb)).map(x => x * gain)
    const cct = aces.map(CCT)
    let acesg = GRADE.cdl(cct, v.cdl).map(TF.acescctDecode)

    if (sceneLut) {
      const enc = SP.toSpace(acesg, sceneLut.space)
      const s = LUT.sampleDetail(sceneLut.lut, enc)
      if (s.outOfDomain) outOfDomain++
      acesg = SP.fromSpace(s.rgb, sceneLut.space)
    }
    acesOut.set(acesg, p * 3)

    let out
    if (ACES_OUT(spec.kind)) {
      if (outLut) {
        const s = LUT.sampleDetail(outLut.lut, SP.toSpace(acesg, outLut.space))
        if (s.outOfDomain) outOfDomain++
        out = s.rgb
      } else if (opts.view) {
        out = Array.from(opts.view(acesg))
      } else {
        out = null
      }
    } else {
      const lin709 = M.apply(fromAces709, acesg)
      out = spec.kind === 'srgb' ? lin709.map(TF.srgbEncode) : lin709.map(TF.bt1886Encode)
    }
    if (out) {
      if (dispLut) {
        const s = LUT.sampleDetail(dispLut.lut, out)
        if (s.outOfDomain) outOfDomain++
        out = s.rgb
      }
      display.set(out, p * 3)
    }
  }

  const result = { acescg: acesOut, display, outOfDomain, codes: null }
  if (display) {
    const q = new Array(3 * N)
    for (let i = 0; i < 3 * N; i++) q[i] = R.encode(display[i], v.outBits, v.outRange)
    result.codes = q
  }
  return result
}

module.exports = { renderCpu }
