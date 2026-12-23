'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const { spawnSync } = require('child_process')
const P = require('./photo')
const CS = require('./color/colorspace')
const M = require('./color/math')

const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const DCRAW = process.env.DCRAW_EMU || 'dcraw_emu'
const have = (cmd, args) => { const r = spawnSync(cmd, args, { stdio: 'ignore' }); return !r.error } // 只檢查執行檔存在（dcraw_emu -h 會以非零代碼結束）
const HAVE_FFMPEG = have(FFMPEG, ['-version'])
const HAVE_DCRAW = have(DCRAW, ['-h'])
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cgl-photo-test-'))
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }))

// ---- PPM ----
test('parsePpm：16-bit 大端序與 8-bit 都換算到 0–65535；註解與標頭格式正確', () => {
  const hdr = Buffer.from('P6\n# comment\n2 1\n65535\n')
  const px = Buffer.alloc(12)
  ;[1000, 2000, 3000, 65535, 0, 32768].forEach((v, i) => px.writeUInt16BE(v, i * 2))
  const a = P.parsePpm(Buffer.concat([hdr, px]))
  assert.equal(a.width, 2)
  assert.equal(a.height, 1)
  assert.deepEqual(Array.from(a.codes), [1000, 2000, 3000, 65535, 0, 32768])
  const b = P.parsePpm(Buffer.from([...Buffer.from('P6\n1 1\n255\n'), 255, 0, 128]))
  assert.deepEqual(Array.from(b.codes), [65535, 0, Math.round(128 * 65535 / 255)])
  assert.throws(() => P.parsePpm(Buffer.from('P3\n1 1\n255\n')), /P6/)
  assert.throws(() => P.parsePpm(Buffer.concat([Buffer.from('P6\n4 4\n65535\n'), Buffer.alloc(4)])), /不完整/)
})

// ---- EXIF 方向（JPEG、TIFF、PNG） ----
function tiffWithOrientation(o) {
  // 小端序 TIFF：IFD0 只有一筆 274（Orientation）
  const b = Buffer.alloc(8 + 2 + 12 + 4)
  b.write('II', 0); b.writeUInt16LE(42, 2); b.writeUInt32LE(8, 4)
  b.writeUInt16LE(1, 8)
  b.writeUInt16LE(274, 10); b.writeUInt16LE(3, 12); b.writeUInt32LE(1, 14); b.writeUInt16LE(o, 18)
  return b
}
test('exifOrientation：JPEG（APP1 Exif）、TIFF（IFD0）、PNG（eXIf）都能讀到 1–8，沒有時為 1', () => {
  const tiff = tiffWithOrientation(6)
  assert.equal(P.exifOrientation(tiff), 6)
  // JPEG：SOI + APP1("Exif\0\0" + TIFF) + SOS（之後不再讀）
  const exifPayload = Buffer.concat([Buffer.from('Exif\0\0'), tiff])
  const app1 = Buffer.alloc(4); app1[0] = 0xff; app1[1] = 0xe1; app1.writeUInt16BE(exifPayload.length + 2, 2)
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, exifPayload, Buffer.from([0xff, 0xda, 0, 2])])
  assert.equal(P.exifOrientation(jpeg), 6)
  // PNG：signature + eXIf 區塊
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)])
  }
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('eXIf', tiffWithOrientation(3)), chunk('IDAT', Buffer.alloc(0))])
  assert.equal(P.exifOrientation(png), 3)
  assert.equal(P.exifOrientation(tiffWithOrientation(1)), 1)
  assert.equal(P.exifOrientation(Buffer.from('not an image')), 1)
})

// ---- ICC 描述檔 ----
function iccWithDesc(text) {
  // 最小 ICC：128 位元組標頭 + 一筆 desc（ASCII）標籤
  const ascii = Buffer.from(text + '\0', 'latin1')
  const descBody = Buffer.concat([Buffer.from('desc\0\0\0\0', 'latin1'), uint32(ascii.length), ascii])
  const count = Buffer.alloc(4); count.writeUInt32BE(1)
  const entry = Buffer.concat([Buffer.from('desc', 'latin1'), uint32(128 + 4 + 12), uint32(descBody.length)])
  const head = Buffer.alloc(128)
  const body = Buffer.concat([head, count, entry, descBody])
  body.writeUInt32BE(body.length, 0)
  return body
}
function uint32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
test('iccDescription：JPEG APP2、PNG iCCP 都能讀到 desc；sRGB 沒有警告，Display P3 有警告', () => {
  const icc = iccWithDesc('Display P3')
  const payload = Buffer.concat([Buffer.from('ICC_PROFILE\0', 'latin1'), Buffer.from([1, 1]), icc])
  const app2 = Buffer.alloc(4); app2[0] = 0xff; app2[1] = 0xe2; app2.writeUInt16BE(payload.length + 2, 2)
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app2, payload, Buffer.from([0xff, 0xda, 0, 2])])
  assert.equal(P.iccDescription(jpeg), 'Display P3')
  assert.match(P.colourWarning('Display P3'), /Display P3.*sRGB/)
  assert.equal(P.colourWarning('sRGB IEC61966-2.1'), null)
  assert.equal(P.colourWarning(null), null)
  const z = zlib.deflateSync(iccWithDesc('sRGB IEC61966-2.1'))
  const iccp = Buffer.concat([Buffer.from('sRGB\0\0', 'latin1'), z])
  const len = Buffer.alloc(4); len.writeUInt32BE(iccp.length)
  const crc = Buffer.alloc(4)
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), len, Buffer.from('iCCP', 'latin1'), iccp, crc, Buffer.alloc(12)])
  assert.equal(P.iccDescription(png), 'sRGB IEC61966-2.1')
  assert.equal(P.iccDescription(Buffer.from([0xff, 0xd8, 0xff, 0xda])), null)
})

// ---- ffmpeg：方向與縮放（需要 ffmpeg） ----
// 標記：左上四分之一為亮紅，其餘為灰。解碼後比較哪個象限最亮。
function markerPpm(W, H) {
  const rows = []
  for (let y = 0; y < H; y++) {
    const r = Buffer.alloc(W * 3)
    for (let x = 0; x < W; x++) {
      const m = x < W / 4 && y < H / 4
      r[x * 3] = m ? 230 : 120; r[x * 3 + 1] = m ? 40 : 120; r[x * 3 + 2] = m ? 40 : 120
    }
    rows.push(r)
  }
  return Buffer.concat([Buffer.from(`P6\n${W} ${H}\n255\n`), ...rows])
}
function brightestQuadrant(ppm) {
  const { width: w, height: h, codes } = P.parsePpm(ppm)
  const q = (x0, x1, y0, y1) => { let s = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { s += codes[(y * w + x) * 3]; n++ } return s / n }
  const Q = { TL: q(0, w / 2, 0, h / 2), TR: q(w / 2, w, 0, h / 2), BL: q(0, w / 2, h / 2, h), BR: q(w / 2, w, h / 2, h) }
  return Object.keys(Q).reduce((a, b) => (Q[a] > Q[b] ? a : b))
}
const EXPECT = { 1: 'TL', 2: 'TR', 3: 'BR', 4: 'BL', 5: 'TL', 6: 'TR', 7: 'BR', 8: 'BL' }
test('ORIENT_FILTERS：八種方向的標記位置與 EXIF 定義相同（ffmpeg）', { skip: !HAVE_FFMPEG }, () => {
  const src = path.join(TMP, 'marker.ppm')
  fs.writeFileSync(src, markerPpm(64, 48))
  for (let o = 1; o <= 8; o++) {
    const r = spawnSync(FFMPEG, P.ffmpegPhotoArgs(src, o, 2048).map(String), { maxBuffer: 1 << 26 })
    assert.equal(r.status, 0, 'ffmpeg 失敗 ' + o + ' ' + r.stderr)
    assert.equal(brightestQuadrant(r.stdout), EXPECT[o], 'orientation ' + o)
  }
})

test('scaleFilter：長邊不超過 2048，寬高比不變，小圖不放大（ffmpeg）', { skip: !HAVE_FFMPEG }, () => {
  const mk = (w, h, name) => {
    const f = path.join(TMP, name)
    const r = spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=gray:s=${w}x${h}`, '-frames:v', '1', f])
    assert.equal(r.status, 0)
    return f
  }
  const dims = out => { const p = P.parsePpm(out); return [p.width, p.height] }
  const big = spawnSync(FFMPEG, P.ffmpegPhotoArgs(mk(4000, 3000, 'land.png'), 1, 2048).map(String), { maxBuffer: 1 << 28 })
  assert.deepEqual(dims(big.stdout), [2048, 1536])
  const port = spawnSync(FFMPEG, P.ffmpegPhotoArgs(mk(3000, 4000, 'port.png'), 1, 2048).map(String), { maxBuffer: 1 << 28 })
  assert.deepEqual(dims(port.stdout), [1536, 2048])
  const small = spawnSync(FFMPEG, P.ffmpegPhotoArgs(mk(640, 480, 'small.png'), 1, 2048).map(String), { maxBuffer: 1 << 26 })
  assert.deepEqual(dims(small.stdout), [640, 480])
})

// ---- 合成 DNG 與 dcraw_emu（需要 dcraw_emu） ----
// 最小的未壓縮 16-bit CFA（RGGB）DNG。相機色彩矩陣為線性 sRGB 的反矩陣，因此 -o 1 的輸出應等於輸入的線性 sRGB。
function makeDng({ W, H, orientation = 1, rgb = [0.5, 0.3, 0.2] }) {
  const WL = 65535
  const data = Buffer.alloc(W * H * 2)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const ch = y % 2 === 0 ? (x % 2 === 0 ? 0 : 1) : (x % 2 === 0 ? 1 : 2)
    data.writeUInt16LE(Math.round(rgb[ch] * WL), (y * W + x) * 2)
  }
  const rat = (n, d) => { const b = Buffer.alloc(8); b.writeInt32LE(n, 0); b.writeInt32LE(d, 4); return b }
  const S2X = [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.0721750, 0.0193339, 0.1191920, 0.9503041]
  const inv = m => {
    const [a, b, c, d, e, f, g, h, i] = m
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g
    const det = a * A + b * B + c * C
    return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det]
  }
  const cm = inv(S2X)
  const short = v => { const b = Buffer.alloc(4); b.writeUInt16LE(v, 0); return b }
  const long = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v, 0); return b }
  const ascii = s => Buffer.from(s + '\0', 'latin1')
  const tags = [
    [256, 3, 1, short(W)], [257, 3, 1, short(H)], [258, 3, 1, short(16)], [259, 3, 1, short(1)],
    [262, 3, 1, short(32803)], [271, 2, 6, ascii('Synth')], [272, 2, 8, ascii('SynthCam')],
    [273, 4, 1, long(8)], [274, 3, 1, short(orientation)], [277, 3, 1, short(1)], [278, 4, 1, long(H)],
    [279, 4, 1, long(data.length)], [33421, 3, 2, Buffer.from([2, 0, 2, 0])], [33422, 1, 4, Buffer.from([0, 1, 1, 2])],
    [50706, 1, 4, Buffer.from([1, 4, 0, 0])], [50707, 1, 4, Buffer.from([1, 1, 0, 0])],
    [50714, 3, 1, short(0)], [50717, 3, 1, short(WL)], [50778, 3, 1, short(21)],
    [50721, 10, 9, Buffer.concat(cm.map(v => rat(Math.round(v * 10000), 10000)))],
    [50728, 5, 3, Buffer.concat([1, 1, 1].map(v => rat(v, 1)))],
  ]
  // 大於 4 位元組的值放在影像資料之後；位移在寫入時才知道
  const entries = tags.map(([t, ty, n, v]) => {
    if (v.length <= 4) return { t, ty, n, val: v.length === 4 ? v : Buffer.concat([v, Buffer.alloc(4 - v.length)]) }
    return { t, ty, n, big: v }
  })
  const dataEnd = 8 + data.length
  let off = dataEnd
  for (const e of entries) if (e.big) { e.off = off; off += e.big.length + (e.big.length % 2) }
  const ifdOff = off
  // 影像位移（273）與位元組數已固定，只需修正 offset 欄
  const ifd = Buffer.alloc(2 + entries.length * 12 + 4)
  ifd.writeUInt16LE(entries.length, 0)
  entries.forEach((e, k) => {
    const p = 2 + k * 12
    ifd.writeUInt16LE(e.t, p); ifd.writeUInt16LE(e.ty, p + 2); ifd.writeUInt32LE(e.n, p + 4)
    if (e.big) ifd.writeUInt32LE(e.off, p + 8)
    else e.val.copy(ifd, p + 8)
  })
  const header = Buffer.alloc(8)
  header.write('II*\0', 0, 'latin1')
  header.writeUInt32LE(ifdOff, 4)
  const parts = [header, data]
  for (const e of entries) if (e.big) { parts.push(e.big); if (e.big.length % 2) parts.push(Buffer.alloc(1)) }
  parts.push(ifd)
  return Buffer.concat(parts)
}

test('dcraw_emu -o 6：輸出為 AP0（ACES 2065-1），與由線性 sRGB 經 Bradford D65→D60 轉到 AP0 的預測相差小於 1e-4', { skip: !HAVE_DCRAW }, () => {
  const rgb = [0.5, 0.3, 0.2]
  const dir = fs.mkdtempSync(path.join(TMP, 'raw-'))
  fs.writeFileSync(path.join(dir, 'src.dng'), makeDng({ W: 64, H: 48, rgb }))
  const r = spawnSync(DCRAW, [...P.DCRAW_ARGS, 'src.dng'], { cwd: dir })
  assert.equal(r.status, 0, String(r.stderr))
  const out = P.parsePpm(fs.readFileSync(path.join(dir, 'src.dng.ppm')))
  const mean = [0, 1, 2].map(c => { let s = 0; for (let i = c; i < out.codes.length; i += 3) s += out.codes[i]; return s / (out.codes.length / 3) / 65535 })
  // 預測：sRGB 線性 → XYZ → Bradford D65→D60 → AP0
  const ap0 = CS.SPACES.ap0
  const toXyz = CS.rgbToXyz(CS.SPACES.rec709.prim, CS.SPACES.rec709.white)
  const xyzToAp0 = M.inv3(CS.rgbToXyz(ap0.prim, ap0.white))
  const cat = CS.chromaticAdapt(CS.SPACES.rec709.white, ap0.white, 'bradford')
  const pred = M.apply(xyzToAp0, M.apply(cat, M.apply(toXyz, rgb)))
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(mean[c] - pred[c]) < 1e-4, `channel ${c}: ${mean[c]} vs ${pred[c]}`)
})

test('dcraw_emu 方向：TIFF／DNG 的 EXIF 方向由 LibRaw 處理，影像尺寸與位置與 EXIF 定義相同', { skip: !HAVE_DCRAW }, () => {
  for (let o = 1; o <= 8; o++) {
    const dir = fs.mkdtempSync(path.join(TMP, 'ori-'))
    const dng = makeDng({ W: 64, H: 48, orientation: o, rgb: [0.5, 0.3, 0.2] })
    // 標記：左上四分之一的 CFA 以亮度 0.9 取代（重新寫入）
    const W = 64, H = 48
    const m = Buffer.from(dng)
    const dataStart = 8
    for (let y = 0; y < H / 4; y++) for (let x = 0; x < W / 4; x++) m.writeUInt16LE(Math.round(0.9 * 65535), dataStart + (y * W + x) * 2)
    fs.writeFileSync(path.join(dir, 'src.dng'), m)
    const r = spawnSync(DCRAW, [...P.DCRAW_ARGS, 'src.dng'], { cwd: dir })
    assert.equal(r.status, 0)
    const out = P.parsePpm(fs.readFileSync(path.join(dir, 'src.dng.ppm')))
    const w = out.width, h = out.height
    const q = (x0, x1, y0, y1) => { let s = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { s += out.codes[(y * w + x) * 3]; n++ } return s / n }
    const Q = { TL: q(0, w / 2, 0, h / 2), TR: q(w / 2, w, 0, h / 2), BL: q(0, w / 2, h / 2, h), BR: q(w / 2, w, h / 2, h) }
    const best = Object.keys(Q).reduce((a, b) => (Q[a] > Q[b] ? a : b))
    assert.equal(best, EXPECT[o], 'orientation ' + o)
    assert.equal(w > h, [1, 2, 3, 4].includes(o), 'landscape for ' + o)
  }
})
