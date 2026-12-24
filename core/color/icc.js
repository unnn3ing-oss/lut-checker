'use strict'
// sRGB ICC v2 描述檔（矩陣／曲線，PCS 為 D50），於程式內產生，不複製任何廠商描述檔。
// TRC 使用 curv 查表（1024 點，把編碼值對應到線性值）。匯出（core/export.js）與 Hald 圖（core/hald.js）共用這個函式。

const D50 = [0.9642, 1.0, 0.8249]
const SRGB_PRIMARIES = [
  [0.4360747, 0.2225045, 0.0139322],   // R
  [0.3850649, 0.7168786, 0.0971045],   // G
  [0.1430804, 0.0606169, 0.7141733],   // B
]
const CURVE_POINTS = 1024

function s15 (v) {
  const b = Buffer.alloc(4)
  b.writeInt32BE(Math.round(v * 65536), 0)
  return b
}
function u32 (v) {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(v >>> 0, 0)
  return b
}
function padTo4 (b) {
  const r = (4 - (b.length % 4)) % 4
  return r ? Buffer.concat([b, Buffer.alloc(r)]) : b
}
function tagXYZ (xyz) {
  return Buffer.concat([Buffer.from('XYZ '), u32(0), ...xyz.map(s15)])
}
function tagDesc (text) {
  const ascii = Buffer.from(text + '\0', 'latin1')
  return Buffer.concat([
    Buffer.from('desc'), u32(0), u32(ascii.length), ascii,
    u32(0), u32(0), Buffer.alloc(2), Buffer.alloc(1), Buffer.alloc(67),
  ])
}
function tagText (text) {
  return Buffer.concat([Buffer.from('text'), u32(0), Buffer.from(text + '\0', 'latin1')])
}
// sRGB 編碼值 → 線性值（IEC 61966-2-1）
function srgbToLinear (v) {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
}
function tagCurv () {
  const vals = Buffer.alloc(CURVE_POINTS * 2)
  for (let i = 0; i < CURVE_POINTS; i++) {
    const lin = srgbToLinear(i / (CURVE_POINTS - 1))
    vals.writeUInt16BE(Math.max(0, Math.min(65535, Math.round(lin * 65535))), i * 2)
  }
  return Buffer.concat([Buffer.from('curv'), u32(0), u32(CURVE_POINTS), vals])
}

function srgbIccProfile () {
  const curve = tagCurv()
  const tags = [
    ['desc', tagDesc('sRGB IEC61966-2.1')],
    ['cprt', tagText('No copyright, use freely')],
    ['wtpt', tagXYZ(D50)],
    ['rXYZ', tagXYZ(SRGB_PRIMARIES[0])],
    ['gXYZ', tagXYZ(SRGB_PRIMARIES[1])],
    ['bXYZ', tagXYZ(SRGB_PRIMARIES[2])],
    ['rTRC', curve], ['gTRC', curve], ['bTRC', curve],
  ].map(([sig, data]) => [sig, padTo4(data)])
  const tableEnd = 128 + 4 + 12 * tags.length
  let off = tableEnd
  const table = []
  // 同一條曲線被三個通道共用時仍各寫一份（簡單且相容）
  for (const [sig, data] of tags) {
    table.push(Buffer.from(sig, 'latin1'), u32(off), u32(data.length))
    off += data.length
  }
  const header = Buffer.alloc(128)
  header.writeUInt32BE(off, 0)                    // 描述檔總長
  header.writeUInt32BE(0x02100000, 8)             // 版本 2.1
  header.write('mntr', 12, 'latin1')
  header.write('RGB ', 16, 'latin1')
  header.write('XYZ ', 20, 'latin1')
  header.writeUInt16BE(2000, 24)                  // 建立日期 2000-01-01（固定）
  header.writeUInt16BE(1, 26)
  header.writeUInt16BE(1, 28)
  header.write('acsp', 36, 'latin1')
  Buffer.concat(D50.map(s15)).copy(header, 68)    // PCS 光源 D50
  return Buffer.concat([header, u32(tags.length), ...table, ...tags.map(([, d]) => d)])
}

module.exports = { srgbIccProfile, srgbToLinear, CURVE_POINTS }
