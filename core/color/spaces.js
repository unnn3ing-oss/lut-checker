'use strict'
// Encoded spaces that LUTs can declare as input. Conversions go from ACEScg (linear) and back.
const CS = require('./colorspace')
const M = require('./math')
const TF = require('./transfer')

const TO = { sgamut3cine: CS.toAcesCg('sgamut3cine'), sgamut3: CS.toAcesCg('sgamut3'), rec709: CS.toAcesCg('rec709') }
const FROM = { sgamut3cine: CS.fromAcesCg('sgamut3cine'), sgamut3: CS.fromAcesCg('sgamut3'), rec709: CS.fromAcesCg('rec709') }
const GAMUT_OF = { 'slog3-sgamut3cine': 'sgamut3cine', 'slog3-sgamut3': 'sgamut3' }

function toSpace(acesg, space) {
  if (space === 'acescct') return acesg.map(TF.acescctEncode)
  const g = GAMUT_OF[space]
  if (!g) throw Error('unknown space: ' + space)
  const lin = M.apply(FROM[g], acesg)
  return lin.map(TF.slog3Encode)
}

function fromSpace(enc, space) {
  if (space === 'acescct') return enc.map(TF.acescctDecode)
  const g = GAMUT_OF[space]
  if (!g) throw Error('unknown space: ' + space)
  const lin = enc.map(TF.slog3Decode)
  return M.apply(TO[g], lin)
}

module.exports = { toSpace, fromSpace, TO, FROM, GAMUT_OF }
