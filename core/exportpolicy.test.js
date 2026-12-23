const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const P = require('./exportpolicy')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgl-policy-'))
const f = n => path.join(dir, n)
const write = (n, s = 'x') => { fs.writeFileSync(f(n), s); return f(n) }

test('已匯入的原始檔案（同路徑）不能當目標', () => {
  const src = write('IMG_1.jpg', 'orig')
  const r = P.decide({ chosen: src, format: 'jpeg', imported: [src] })
  assert.equal(r.ok, false)
  assert.match(r.message, /原始照片/)
})

test('已匯入的硬連結（同 inode）不能當目標', () => {
  const src = write('IMG_2.jpg', 'orig')
  const link = f('linked.jpg')
  fs.linkSync(src, link)
  const r = P.decide({ chosen: link, format: 'jpeg', imported: [src] })
  assert.equal(r.ok, false)
  assert.match(r.message, /硬連結/)
})

test('同名但未匯入的 JPG／ARW 不會被覆寫', () => {
  write('OTHER.jpg', 'unrelated')
  const r = P.decide({ chosen: f('OTHER.jpg'), format: 'jpeg', imported: [] })
  assert.equal(r.ok, false)
  assert.match(r.message, /不會覆寫既有檔案/)
  write('CAM.ARW', 'raw')
  // 同名的 CAM.ARW 不影響：改為 CAM.tif，而 CAM.tif 不存在，允許
  const r2 = P.decide({ chosen: f('CAM.ARW'), format: 'tiff16', imported: [] })
  assert.equal(r2.ok, true)
})

test('本程式先前匯出過、大小與修改時間相同：允許覆寫；改動過則拒絕', () => {
  const out = write('mine_graded.jpg', 'exported')
  const entry = P.ledgerEntry(out)
  const ok = P.decide({ chosen: out, format: 'jpeg', ledger: [entry] })
  assert.equal(ok.ok, true)
  fs.writeFileSync(out, 'changed by someone else, longer content')
  const no = P.decide({ chosen: out, format: 'jpeg', ledger: [entry] })
  assert.equal(no.ok, false)
})

test('選了 .tif 但 JPEG 格式：改寫後的 .jpg 已存在就拒絕', () => {
  write('shot_graded.jpg', 'exists')
  const r = P.decide({ chosen: f('shot_graded.tif'), format: 'jpeg', imported: [] })
  assert.equal(r.ok, false)
  assert.match(r.message, /改為 \.jpg 後的檔案已存在/)
})

test('不存在的目標：允許，副檔名依格式決定', () => {
  const r = P.decide({ chosen: f('fresh.png'), format: 'tiff16', imported: [] })
  assert.equal(r.ok, true)
  assert.equal(path.basename(r.target), 'fresh.tif')
})

test('darwin 大小寫不分：同一路徑不同大小寫視為同一檔案', () => {
  const src = write('Photo.JPG', 'orig')
  const r = P.decide({ chosen: f('PHOTO.jpg'), format: 'jpeg', imported: [src], platform: 'darwin' })
  // 在 Linux 上檔案系統區分大小寫，但 darwin 規則下比對鍵相同
  const k1 = P.keyOf(src, 'darwin'), k2 = P.keyOf(f('PHOTO.jpg'), 'darwin')
  assert.equal(k1, k2)
  assert.equal(r.ok, false)
})
