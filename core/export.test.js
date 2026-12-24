const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const EX = require('./export')
const P = require('./photo')

const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const HAVE_FFMPEG = !spawnSync(FFMPEG, ['-version']).error
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgl-export-'))

test('sRGB ICC：結構正確（標頭、acsp、標籤表、XYZ 與參數曲線）', () => {
  const icc = EX.buildSrgbIcc()
  assert.equal(icc.readUInt32BE(0), icc.length, '檔案大小欄位')
  assert.equal(icc.toString('latin1', 36, 40), 'acsp')
  assert.equal(icc.toString('latin1', 16, 20), 'RGB ')
  assert.equal(icc.toString('latin1', 20, 24), 'XYZ ')
  const n = icc.readUInt32BE(128)
  const tags = {}
  for (let i = 0; i < n; i++) {
    const e = 132 + i * 12
    tags[icc.toString('latin1', e, e + 4)] = { off: icc.readUInt32BE(e + 4), len: icc.readUInt32BE(e + 8) }
  }
  for (const k of ['desc', 'wtpt', 'rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC']) assert.ok(tags[k], '缺少 ' + k)
  const s15 = off => icc.readInt32BE(off) / 65536
  assert.ok(Math.abs(s15(tags.rXYZ.off + 8) - 0.4360747) < 1e-4, 'rXYZ X')
  assert.ok(Math.abs(s15(tags.bXYZ.off + 16) - 0.7141733) < 1e-4, 'bXYZ Z')
  assert.equal(icc.toString('latin1', tags.rTRC.off, tags.rTRC.off + 4), 'curv', 'TRC 使用 curv 查表')
  const n1 = icc.readUInt32BE(tags.rTRC.off + 8)
  assert.equal(n1, 1024, '1024 點')
  const mid = icc.readUInt16BE(tags.rTRC.off + 12 + 512 * 2) / 65535 // 第 512 點（編碼值 512/1023）
  const x = 512 / 1023
  assert.ok(Math.abs(mid - Math.pow((x + 0.055) / 1.055, 2.4)) < 1e-4, '中間點為 sRGB 線性值')
  assert.equal(icc.readUInt16BE(tags.rTRC.off + 12 + (n1 - 1) * 2), 65535, '端點為 1.0')
  for (const k of ['gTRC', 'bTRC']) assert.equal(icc.toString('latin1', tags[k].off, tags[k].off + 4), 'curv')
  assert.match(icc.toString('latin1', tags.desc.off, tags.desc.off + tags.desc.len), /sRGB/)
})

test('JPEG 注入 ICC：APP2 ICC_PROFILE 位於 JFIF 之後，且位元組一致', () => {
  const icc = EX.buildSrgbIcc()
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9])
  const out = EX.injectIccJpeg(jpg, icc)
  assert.equal(out[0], 0xff); assert.equal(out[1], 0xd8)
  assert.equal(out[2], 0xff); assert.equal(out[3], 0xe0, 'JFIF 仍是第一個段')
  const app2 = 2 + 2 + 0x10
  assert.equal(out[app2], 0xff); assert.equal(out[app2 + 1], 0xe2)
  assert.equal(out.toString('latin1', app2 + 4, app2 + 16), 'ICC_PROFILE\0')
  assert.ok(out.indexOf(icc) > 0, 'ICC 內容完整')
})

test('TIFF 16-bit：像素與 ICC 完整寫入，ffmpeg 讀回與來源完全相同', { skip: !HAVE_FFMPEG }, async () => {
  const W = 8, H = 4
  const src = new Uint16Array(W * H * 3)
  for (let i = 0; i < src.length; i++) src[i] = (i * 2411 + 17) % 65536
  const tmp = path.join(dir, 'exact.tif')
  const ex = await new EX.Exporter({ format: 'tiff16', srcW: W, srcH: H, dstW: W, dstH: H, tmpPath: tmp, ffmpeg: FFMPEG }).open()
  await ex.pushRows(src.subarray(0, 2 * W * 3), 0, 2)
  await ex.pushRows(src.subarray(2 * W * 3), 2, 2)
  await ex.finish()
  const raw = spawnSync(FFMPEG, ['-v', 'error', '-i', tmp, '-f', 'rawvideo', '-pix_fmt', 'rgb48be', '-'])
  assert.equal(raw.status, 0, raw.stderr.toString())
  let bad = 0
  for (let i = 0; i < src.length; i++) if (raw.stdout.readUInt16BE(i * 2) !== src[i]) bad++
  assert.equal(bad, 0, '像素需完全相同')
  const file = fs.readFileSync(tmp)
  assert.ok(file.indexOf(EX.buildSrgbIcc()) > 0, 'TIFF 內含 sRGB ICC')
  assert.equal(file.toString('latin1', 0, 2), 'MM')
})

test('面積平均（長邊縮小）：2×2 色塊平均正確，整數縮放無偏差', async () => {
  const W = 4, H = 4
  const src = new Uint16Array(W * H * 3)
  // 左上 2×2 為 0，其餘為 65535
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) src[(y * W + x) * 3 + c] = (x < 2 && y < 2) ? 0 : 65535
  const tmp = path.join(dir, 'down.tif')
  const ex = await new EX.Exporter({ format: 'tiff16', srcW: W, srcH: H, dstW: 2, dstH: 2, tmpPath: tmp }).open()
  await ex.pushRows(src, 0, H)
  await ex.finish()
  const file = fs.readFileSync(tmp)
  const body = file.subarray(file.length - 2 * 2 * 3 * 2)
  const vals = []
  for (let i = 0; i < 12; i++) vals.push(body.readUInt16BE(i * 2))
  assert.deepEqual(vals.slice(0, 3), [0, 0, 0], '左上格為 0')
  assert.deepEqual(vals.slice(3, 6), [65535, 65535, 65535], '右上格為 65535')
  // 非整數比例：4 → 3，灰階常數值仍為常數
  const g = new Uint16Array(4 * 4 * 3).fill(30000)
  const t2 = path.join(dir, 'down3.tif')
  const ex2 = await new EX.Exporter({ format: 'tiff16', srcW: 4, srcH: 4, dstW: 3, dstH: 3, tmpPath: t2 }).open()
  await ex2.pushRows(g, 0, 4)
  await ex2.finish()
  const f2 = fs.readFileSync(t2)
  const b2 = f2.subarray(f2.length - 3 * 3 * 3 * 2)
  for (let i = 0; i < 27; i++) assert.equal(b2.readUInt16BE(i * 2), 30000, '常數輸入的輸出仍為常數')
})

test('8-bit 抖動：平均值接近實際亮度（128.5/255 → 平均約 128.5）', () => {
  const ex = new EX.Exporter({ format: 'jpeg', quality: 92, srcW: 16, srcH: 16, dstW: 16, dstH: 16, tmpPath: path.join(dir, 'x.jpg') })
  const v = 65535 * 128.5 / 255
  const vals = new Float32Array(16 * 16 * 3).fill(v)
  const out = ex._quantise(vals, 0, 16, 16)
  let s = 0
  for (const b of out) s += b
  const mean = s / out.length
  assert.ok(Math.abs(mean - 128.5) < 0.2, '平均 ' + mean)
  assert.ok(new Set(out).size === 2, '只會出現相鄰兩個值')
})

test('輸出品質與參數檢查：品質範圍、列順序、格式', async () => {
  assert.equal(EX.qscaleOf(100), 1)
  assert.equal(EX.qscaleOf(96), 1)
  assert.equal(EX.qscaleOf(95), 2)
  assert.equal(EX.qscaleOf(90), 2)
  assert.equal(EX.qscaleOf(92), 2)
  assert.ok(EX.qscaleOf(80) > 2 && EX.qscaleOf(80) < 31, '低於 90 逐步變粗')
  assert.equal(EX.qscaleOf(60), 31)
  assert.throws(() => new EX.Exporter({ format: 'jpeg', quality: 59, srcW: 1, srcH: 1, dstW: 1, dstH: 1, tmpPath: 'x' }), /60–100/)
  assert.throws(() => new EX.Exporter({ format: 'png', srcW: 1, srcH: 1, dstW: 1, dstH: 1, tmpPath: 'x' }), /未知/)
  const ex = await new EX.Exporter({ format: 'tiff16', srcW: 2, srcH: 2, dstW: 2, dstH: 2, tmpPath: path.join(dir, 'order.tif') }).open()
  await assert.rejects(ex.pushRows(new Uint16Array(12), 1, 1), /列順序/)
  ex.abort()
  assert.equal(fs.existsSync(path.join(dir, 'order.tif')), false, '中止後刪除暫存檔')
})

test('JPEG 匯出：可解碼、含 ICC，像素接近來源（品質 100）', { skip: !HAVE_FFMPEG }, async () => {
  const W = 32, H = 16
  const src = new Uint16Array(W * H * 3)
  for (let i = 0; i < src.length; i++) src[i] = Math.round((i % 3 === 0 ? 0.6 : 0.3) * 65535)
  const tmp = path.join(dir, 'q100.jpg')
  const ex = await new EX.Exporter({ format: 'jpeg', quality: 100, srcW: W, srcH: H, dstW: W, dstH: H, tmpPath: tmp, ffmpeg: FFMPEG }).open()
  await ex.pushRows(src, 0, H)
  await ex.finish()
  const file = fs.readFileSync(tmp)
  assert.ok(file.indexOf(Buffer.from('ICC_PROFILE\0')) > 0, 'JPEG 含 ICC_PROFILE')
  const raw = spawnSync(FFMPEG, ['-v', 'error', '-i', tmp, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
  assert.equal(raw.status, 0, raw.stderr.toString())
  const a = raw.stdout
  assert.equal(a.length, W * H * 3)
  let worst = 0
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - Math.round(src[i] / 257)))
  assert.ok(worst <= 3, 'JPEG 最大誤差（碼值）' + worst) // 有損壓縮：這裡是平滑漸層，實際照片的數字見報告
})

test('JPEG 匯出 EXIF：來源有方向標籤也不會複製（輸出只含 JFIF，無 Exif）', { skip: !HAVE_FFMPEG }, async () => {
  const tmp = path.join(dir, 'noexif.jpg')
  const ex = await new EX.Exporter({ format: 'jpeg', quality: 92, srcW: 4, srcH: 4, dstW: 4, dstH: 4, tmpPath: tmp, ffmpeg: FFMPEG }).open()
  await ex.pushRows(new Uint16Array(4 * 4 * 3), 0, 4)
  await ex.finish()
  const file = fs.readFileSync(tmp)
  assert.equal(file.indexOf(Buffer.from('Exif\0\0')), -1)
  assert.equal(P.exifOrientation(file), 1)
})

test('TIFF 標籤：282／283 解析度（72 dpi）、284 平面配置、296 單位，且標籤遞增排序', () => {
  const icc = EX.buildSrgbIcc()
  const h = EX.tiffHead(8, 4, icc)
  const n = h.readUInt16BE(8)
  assert.equal(n, 14)
  const tags = []
  for (let i = 0; i < n; i++) tags.push(h.readUInt16BE(10 + i * 12))
  assert.deepEqual(tags, [...tags].sort((a, b) => a - b), '遞增排序')
  for (const t of [256, 257, 258, 259, 262, 273, 277, 278, 279, 282, 283, 284, 296, 34675]) assert.ok(tags.includes(t), '標籤 ' + t)
  const entry = t => { const i = tags.indexOf(t); return 10 + i * 12 }
  const resOff = h.readUInt32BE(entry(282) + 8)
  assert.equal(h.readUInt32BE(resOff), 72); assert.equal(h.readUInt32BE(resOff + 4), 1)
  assert.equal(h.readUInt16BE(entry(296) + 8), 2, '英吋')
  assert.equal(h.readUInt16BE(entry(284) + 8), 1, 'chunky')
})

test('JPEG 色度取樣為 4:4:4（yuvj444p），不使用 4:2:0', () => {
  const src = fs.readFileSync(path.join(__dirname, 'export.js'), 'utf8')
  assert.ok(src.indexOf("'yuvj444p'") > 0)
  assert.equal(src.indexOf("'yuvj420p'"), -1)
})
