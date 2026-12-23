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

test('.cube：副檔名固定為 .cube，且不覆寫既有的非本程式檔案', () => {
  const r = P.decide({ chosen: f('look.txt'), format: 'cube', imported: [] })
  assert.equal(r.ok, true)
  assert.equal(path.basename(r.target), 'look.cube')
  write('taken.cube', 'someone else')
  const no = P.decide({ chosen: f('taken.cube'), format: 'cube', imported: [] })
  assert.equal(no.ok, false)
})

test('commitFile：新檔案用 link 放置；目標已存在時拒絕且保留原檔', () => {
  const tmp = write('.part1', 'new content')
  const target = f('fresh-out.tif')
  P.commitFile(tmp, target)
  assert.equal(fs.readFileSync(target, 'utf8'), 'new content')
  assert.equal(fs.existsSync(tmp), false, '暫存檔已移除')
  const tmp2 = write('.part2', 'replacement')
  assert.throws(() => P.commitFile(tmp2, target), /不會覆寫/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'new content', '既有檔案未被覆寫')
})

test('writeErrorText：系統錯誤不顯示路徑或代碼', () => {
  const e = Object.assign(new Error("ENOENT: no such file or directory, open '/Users/x/nope/a.tif'"), { code: 'ENOENT' })
  assert.equal(P.writeErrorText(e), '無法寫入此位置，請確認資料夾存在')
  assert.equal(P.writeErrorText(Object.assign(new Error('x'), { code: 'ENOSPC' })), '磁碟空間不足，無法寫入')
  assert.equal(P.writeErrorText(new Error('檔案已存在')), '檔案已存在')
})

test('資料夾不存在：回傳中文說明，不拋出系統錯誤', () => {
  const r = P.decide({ chosen: path.join(dir, 'missing-folder', 'x.tif'), format: 'tiff16', imported: [] })
  assert.equal(r.ok, false)
  assert.equal(r.message, '無法寫入此位置，請確認資料夾存在')
})
