'use strict'
// 主程序的調色設定（node --test app/test/colorcore.test.js）：規則、中文錯誤、保存與復原。
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const CC = require('../colorcore.js')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgl-cc-'))
const cubeText = n => {
  let s = `LUT_3D_SIZE ${n}\n`
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) s += `${r / (n - 1)} ${g / (n - 1)} ${b / (n - 1)}\n`
  return s
}
const writeCube = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f }

test('預設值：建議 S-Log3/S-Gamut3.Cine，但未確認、不套用', () => {
  const g = CC.defaultGrade()
  assert.equal(g.input, 'slog3-cine')
  assert.equal(g.confirmed, false)
  assert.equal(g.k, g.shot)
})

test('讀入的設定會被修正：未知輸入、超出範圍的數值、未確認的 LUT 類型', () => {
  const g = CC.sanitize({ input: 'bogus', confirmed: true, exp: 99, shot: 100, k: 13000, tint: -500,
    lut: { path: '/x.cube', cls: 'nope', space: 'acescct' } })
  assert.equal(g.input, 'slog3-cine')
  assert.equal(g.confirmed, false)
  assert.equal(g.exp, 5)
  assert.equal(g.shot, 2000)
  assert.equal(g.k, 12000)
  assert.equal(g.tint, -100)
  assert.equal(g.lut.cls, null)
  assert.equal(g.lut.space, null)
})

test('核心的英文錯誤轉為中文', () => {
  assert.equal(CC.zhMessage('asShotK must be between 2000 and 12000 K'), '色溫必須介於 2000 與 12000 K 之間')
  assert.equal(CC.zhMessage('scene LUT input space is required (one of acescct)'), '請先選擇 LUT 的輸入色彩空間')
  assert.match(CC.zhMessage('output LUT replaces the view transform and cannot be used with display-referred input'), /Rec\.709/)
  assert.match(CC.zhMessage('something new'), /^調色設定無效：/)
})

test('.cube 讀取錯誤：1D LUT、檔案不完整、不存在', () => {
  const oneD = writeCube('one.cube', 'LUT_1D_SIZE 4\n0 0 0\n')
  assert.throws(() => CC.loadCube(oneD), /只接受 3D LUT/)
  const short = writeCube('short.cube', 'LUT_3D_SIZE 17\n0 0 0\n')
  assert.throws(() => CC.loadCube(short), /資料不完整/)
  assert.throws(() => CC.loadCube(path.join(dir, 'missing.cube')), /找不到 LUT 檔案/)
  const ok = writeCube('ok.cube', cubeText(17))
  assert.equal(CC.loadCube(ok).size, 17)
})

test('規則：改輸入會取消確認；拍攝色溫改變時，原本相同的色溫跟著改', () => {
  const b = new CC.GradeBook(path.join(dir, 'rules.json'))
  b.set('c1', { confirmed: true })
  assert.equal(b.grade('c1').confirmed, true)
  b.set('c1', { input: 'rec709' }, { checkpoint: true })
  assert.equal(b.grade('c1').confirmed, false)
  b.set('c1', { confirmed: true })
  b.set('c1', { shot: 4000 })
  assert.equal(b.grade('c1').k, 4000)
  b.set('c1', { k: 6000 })
  b.set('c1', { shot: 4500 })
  assert.equal(b.grade('c1').k, 6000)
  assert.equal(b.grade('c1').confirmed, true, '拍攝色溫變更不取消確認')
})

test('Rec.709 不能套用輸出型 LUT（設定與檢視都會拒絕或停用）', () => {
  const b = new CC.GradeBook(path.join(dir, 'lut-rules.json'))
  const cube = writeCube('out.cube', cubeText(17))
  b.loadLut('c2', cube)
  b.set('c2', { lutCls: 'output', lutSpace: 'slog3-sgamut3cine' })
  b.set('c2', { input: 'rec709' })
  assert.throws(() => b.set('c2', { lutCls: 'output' }), /不適用於 Rec\.709/)
  const v = b.view('c2')
  assert.equal(v.gpu.lutKey, 'none', '不套用的 LUT 視為沒有 LUT')
  assert.match(v.grade.lutNote, /輸出型 LUT 不適用/)
  assert.equal(v.gpu.error, '')
})

test('LUT 檔案遺失：只略過 LUT，其餘調色仍然套用', () => {
  const b = new CC.GradeBook(path.join(dir, 'missing-lut.json'))
  const cube = writeCube('gone.cube', cubeText(17))
  b.loadLut('c3', cube)
  b.set('c3', { lutCls: 'scene', lutSpace: 'acescct', exp: 1 })
  fs.unlinkSync(cube)
  b.flush()
  const fresh = new CC.GradeBook(path.join(dir, 'missing-lut.json'))
  const v = fresh.view('c3')
  assert.equal(v.gpu.error, '', '調色本身仍可用')
  assert.ok(v.gpu.params, '仍有 GPU 參數')
  assert.match(v.grade.lutNote, /LUT 無法套用：找不到 LUT 檔案/)
})

test('LUT 資料只在鍵改變時才送出（renderer 已有同一 LUT 時不重送）', () => {
  const b = new CC.GradeBook(path.join(dir, 'keys.json'))
  const cube = writeCube('key.cube', cubeText(17))
  b.loadLut('c4', cube)
  b.set('c4', { lutCls: 'display' })
  const first = b.view('c4', null)
  assert.ok(first.gpu.luts instanceof Float32Array)
  const again = b.view('c4', first.gpu.lutKey)
  assert.equal(again.gpu.luts, null)
  assert.ok(again.gpu.params)
  const none = b.view('c5', null)
  assert.equal(none.gpu.lutKey, 'none')
  assert.ok(none.gpu.luts instanceof Float32Array, '沒有 LUT 也要送出一次，才會把 LUT 清掉')
})

test('全部重設不改變輸入確認；單項重設；復原', () => {
  const b = new CC.GradeBook(path.join(dir, 'reset.json'))
  b.set('c6', { confirmed: true, exp: 1, shot: 5000, k: 4000, tint: 5 })
  b.reset('c6', 'all')
  const g = b.grade('c6')
  assert.equal(g.exp, 0)
  assert.equal(g.tint, 0)
  assert.equal(g.k, g.shot)
  assert.equal(g.confirmed, true)
  b.set('c6', { exp: 2 })
  b.reset('c6', 'exp')
  assert.equal(b.grade('c6').exp, 0)
  b.undo('c6')
  assert.equal(b.grade('c6').exp, 2)
  assert.throws(() => new CC.GradeBook(path.join(dir, 'empty.json')).undo('none'), /沒有可以復原/)
})

test('保存：重新開啟後設定與 LUT 路徑仍在', () => {
  const file = path.join(dir, 'persist.json')
  const cube = writeCube('persist.cube', cubeText(17))
  const b = new CC.GradeBook(file)
  b.set('c7', { input: 'slog3-s3', confirmed: true, exp: -0.5, k: 3600, shot: 5600, tint: 12 })
  b.loadLut('c7', cube)
  b.set('c7', { lutCls: 'output', lutSpace: 'slog3-sgamut3' })
  b.flush()
  const again = new CC.GradeBook(file)
  const g = again.grade('c7')
  assert.equal(g.input, 'slog3-s3')
  assert.equal(g.confirmed, true)
  assert.equal(g.exp, -0.5)
  assert.equal(g.k, 3600)
  assert.equal(g.shot, 5600)
  assert.equal(g.lut.path, cube)
  assert.equal(g.lut.cls, 'output')
  assert.equal(g.lut.space, 'slog3-sgamut3')
  assert.equal(fs.existsSync(file + '.tmp'), false, '寫入是原子取代')
})

test('壞掉的保存檔不會讓程式失敗，從預設開始', () => {
  const file = path.join(dir, 'broken.json')
  fs.writeFileSync(file, '{not json')
  const b = new CC.GradeBook(file)
  assert.equal(b.grade('x').input, 'slog3-cine')
})

test('LUT 類型改變時不自動挑選輸入空間（未選擇前不套用）', () => {
  const b = new CC.GradeBook(path.join(dir, 'no-autopick.json'))
  b.loadLut('c8', writeCube('auto.cube', cubeText(17)))
  assert.equal(b.grade('c8').lut.space, null)
  b.set('c8', { lutCls: 'scene' })
  assert.equal(b.grade('c8').lut.cls, 'scene')
  assert.equal(b.grade('c8').lut.space, null, '選了類型也不自動選空間')
  assert.match(b.view('c8').grade.lutNote, /請選擇 LUT 的輸入色彩空間/)
  assert.equal(b.view('c8').gpu.lutKey, 'none')
  b.set('c8', { lutSpace: 'acescct' })
  assert.equal(b.grade('c8').lut.space, 'acescct')
  b.set('c8', { lutCls: 'display' })
  assert.equal(b.grade('c8').lut.space, null, '原來的空間不適用於新類型時，改為未選擇')
  assert.throws(() => b.set('c8', { lutSpace: 'acescct' }), /不能使用所選的輸入色彩空間/)
})

test('LUT 檔案內容改變：不套用、設定改為未確認，並提示重新載入', () => {
  const file = writeCube('changed.cube', cubeText(17))
  const b = new CC.GradeBook(path.join(dir, 'changed.json'))
  b.loadLut('c9', file)
  b.set('c9', { lutCls: 'display', lutSpace: 'display', confirmed: true })
  assert.notEqual(b.view('c9').gpu.lutKey, 'none', 'LUT 套用中')
  fs.writeFileSync(file, cubeText(33))
  const v = b.view('c9')
  assert.equal(v.grade.confirmed, false, '改為未確認')
  assert.equal(v.gpu.lutKey, 'none', 'LUT 不套用')
  assert.match(v.grade.lutNote, /已變更/)
  assert.equal(b.grade('c9').confirmed, false, '變更已寫入設定')
})

test('只有修改時間改變、內容相同：仍套用 LUT', () => {
  const file = writeCube('touched.cube', cubeText(17))
  const b = new CC.GradeBook(path.join(dir, 'touched.json'))
  b.loadLut('c10', file)
  b.set('c10', { lutCls: 'display', lutSpace: 'display' })
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(file, future, future)
  const v = b.view('c10')
  assert.notEqual(v.gpu.lutKey, 'none')
  assert.equal(v.grade.lutNote, '')
})

test('保存延遲：flush 前不寫入，flush 後才寫入', () => {
  const file = path.join(dir, 'delay.json')
  const b = new CC.GradeBook(file)
  b.set('c11', { exp: 1 })
  assert.equal(fs.existsSync(file), false, '延遲寫入')
  b.flush()
  assert.equal(new CC.GradeBook(file).grade('c11').exp, 1)
})

test('色彩範圍：pc 為全範圍，tv 與未標記為視訊範圍', () => {
  assert.equal(CC.rangeOf('pc'), 'full')
  assert.equal(CC.rangeOf('tv'), 'limited')
  assert.equal(CC.rangeOf(undefined), 'limited')
  const cache = { files: new Map(), packed: new Map() }
  const g = CC.defaultGrade()
  const full = CC.frameState(g, cache, 'full')
  const lim = CC.frameState(g, cache, 'limited')
  assert.equal(full.error, '')
  assert.equal(lim.error, '')
})

test('同一個 LUT 的打包資料只保留一份（重複檢視不重新打包）', () => {
  const b = new CC.GradeBook(path.join(dir, 'packed.json'))
  b.loadLut('c12', writeCube('packed.cube', cubeText(17)))
  b.set('c12', { lutCls: 'scene', lutSpace: 'acescct' })
  const v1 = b.view('c12', null)
  const v2 = b.view('c12', null)
  assert.equal(v1.gpu.luts, v2.gpu.luts)
})

test('素材檔案被換掉（同一路徑）：重新載入後改為未確認，不套用調色，確認後才重新生效', () => {
  const file = path.join(dir, 'clip-state.json')
  const media1 = { size: 1000, mtimeMs: 1700000000000 }
  const b = new CC.GradeBook(file)
  b.set('m1', { confirmed: true, exp: 1, k: 4200 }, { media: media1 })
  b.view('m1', null, { range: 'limited', media: media1 })
  b.flush()
  const media2 = { size: 2222, mtimeMs: 1700000999000 } // 同一路徑，換了新檔
  const again = new CC.GradeBook(file)
  const v = again.view('m1', null, { range: 'limited', media: media2 })
  assert.equal(v.grade.confirmed, false, '改為未確認')
  assert.equal(v.gpu.params, null, '不套用調色參數')
  assert.match(v.grade.mediaNote, /素材檔案已變更/)
  assert.equal(again.grade('m1').confirmed, false, '變更已寫入設定')
  assert.equal(again.grade('m1').exp, 1, '數值保留，等待重新確認')
  again.set('m1', { confirmed: true }, { media: media2 })
  const ok = again.view('m1', null, { range: 'limited', media: media2 })
  assert.equal(ok.grade.confirmed, true)
  assert.ok(ok.gpu.params, '確認後重新套用')
  assert.equal(ok.grade.mediaNote, '')
})

test('第一次檢視時記下素材檔案；相同檔案不會誤判為變更', () => {
  const file = path.join(dir, 'clip-first.json')
  const b = new CC.GradeBook(file)
  const media = { size: 5, mtimeMs: 42 }
  b.set('m2', { confirmed: true })
  b.view('m2', null, { range: 'full', media })
  assert.deepEqual(b.grade('m2').media, media)
  const v = b.view('m2', null, { range: 'full', media })
  assert.equal(v.grade.mediaNote, '')
  assert.ok(v.gpu.params)
})

test('LUT 紀錄分開保存格線大小（grid）與檔案位元組（size）', () => {
  const b = new CC.GradeBook(path.join(dir, 'grid.json'))
  b.loadLut('g1', writeCube('grid.cube', cubeText(17)))
  const lut = b.grade('g1').lut
  assert.equal(lut.grid, 17)
  assert.ok(lut.size > 17, 'size 是檔案位元組')
})

// ---- 照片：輸入由素材決定（自動確認），位元 16、範圍 full；影片不能使用照片輸入 ----
test('照片（RAW）：自動設為相機 RAW 並確認，不需要確認步驟，參數以 16-bit 打包', () => {
  const b = new CC.GradeBook(path.join(dir, 'photo-raw.json'))
  const media = { size: 500, mtimeMs: 1700000000000 }
  const v = b.view('p-raw', null, { range: 'full', media, photo: 'raw' })
  assert.equal(v.grade.input, 'raw')
  assert.equal(v.grade.confirmed, true)
  assert.ok(v.gpu.params, '有參數')
  assert.equal(b.grade('p-raw').input, 'raw', '自動設定寫入設定，之後的滑桿才會沿用')
  b.set('p-raw', { exp: 1 })
  assert.equal(b.grade('p-raw').input, 'raw')
})

test('照片（sRGB）：自動設為 sRGB；輸出型 LUT 不適用，給出說明', () => {
  const b = new CC.GradeBook(path.join(dir, 'photo-srgb.json'))
  const media = { size: 700, mtimeMs: 1700000000000 }
  const v = b.view('p-srgb', null, { range: 'full', media, photo: 'srgb' })
  assert.equal(v.grade.input, 'srgb')
  assert.equal(v.grade.confirmed, true)
  assert.ok(v.gpu.params)
  const cube = writeCube('photo-out.cube', cubeText(17))
  b.loadLut('p-srgb', cube)
  b.set('p-srgb', { lutCls: 'output', lutSpace: 'acescct' })
  const w = b.view('p-srgb', null, { range: 'full', media, photo: 'srgb' })
  assert.match(w.grade.lutNote, /輸出型 LUT 不適用於顯示參考/)
})

test('照片檔案改變：沒有確認步驟，改為採用新的檔案識別並套用目前的設定（說明）', () => {
  const b = new CC.GradeBook(path.join(dir, 'photo-change.json'))
  const media1 = { size: 900, mtimeMs: 1700000000000 }
  b.view('p-chg', null, { range: 'full', media: media1, photo: 'srgb' })
  b.set('p-chg', { exp: 0.5 })
  const media2 = { size: 901, mtimeMs: 1700000100000 }
  const v = b.view('p-chg', null, { range: 'full', media: media2, photo: 'srgb' })
  assert.ok(v.gpu.params, '仍然套用')
  assert.match(v.grade.mediaNote, /照片檔案已變更/)
  assert.equal(b.grade('p-chg').media.size, 901, '新的檔案識別已記錄')
})

test('影片不能使用照片的輸入：回到預設且未確認', () => {
  const b = new CC.GradeBook(path.join(dir, 'video-not-photo.json'))
  const media = { size: 1200, mtimeMs: 1700000000000 }
  b.set('v-x', { input: 'raw', confirmed: true }, { media })
  const v = b.view('v-x', null, { range: 'limited', media })
  assert.equal(v.grade.input, CC.DEFAULT_INPUT)
  assert.equal(v.grade.confirmed, false)
  assert.equal(v.grade.mediaNote, '')
})

test('批次套用：只複製曝光、色溫、色調；不複製輸入色彩空間或拍攝色溫', () => {
  const book = new CC.GradeBook(path.join(dir, 'batch-a.json'))
  book.set('src', { input: 'rec709', confirmed: true, exp: 1.2, shot: 3800, k: 4200, tint: 7 })
  book.set('dst', { input: 'slog3-s3', confirmed: true, shot: 6500, k: 6500, exp: 0, tint: 0 })
  const r = book.applyBatch('src', [{ id: 'dst', kind: 'video', name: 'B.mp4' }], { exp: true, k: true, tint: true, lut: false })
  assert.equal(r.applied.length, 1)
  const g = book.grade('dst')
  assert.equal(g.exp, 1.2)
  // 色溫為 mired 相對位移：1/k_t = 1/6500 + (1/4200 - 1/3800)，約 7765 K，取 50 K 為 7750
  assert.equal(g.k, 7750)
  assert.equal(g.tint, 7)
  assert.equal(g.input, 'slog3-s3', '輸入色彩空間不被複製')
  assert.equal(g.shot, 6500, '拍攝色溫不被複製')
})

test('批次套用：影片輸入未確認時略過並說明', () => {
  const book = new CC.GradeBook(path.join(dir, 'batch-b.json'))
  book.set('src', { exp: 0.5 })
  book.set('v', { input: 'slog3-cine', confirmed: false })
  const r = book.applyBatch('src', [{ id: 'v', kind: 'video', name: 'V.mov' }], { exp: true })
  assert.equal(r.applied.length, 0)
  assert.equal(r.skipped.length, 1)
  assert.match(r.skipped[0].reason, /尚未確認/)
  assert.equal(book.grade('v').exp, 0)
})

test('批次套用：LUT 不相容時只略過 LUT，其他參數照常套用', () => {
  const book = new CC.GradeBook(path.join(dir, 'batch-c.json'))
  const lut = writeCube('out.cube', cubeText(17))
  book.loadLut('src', lut)
  book.set('src', { lutCls: 'output', lutSpace: 'acescct', exp: 0.3 })
  book.set('dst', { input: 'rec709', confirmed: true, exp: 0 })
  const r = book.applyBatch('src', [{ id: 'dst', kind: 'video', name: 'R.mp4' }], { exp: true, lut: true })
  assert.equal(r.applied.length, 1)
  assert.equal(book.grade('dst').exp, 0.3)
  assert.equal(book.grade('dst').lut, null, '不相容的 LUT 不套用')
  assert.match(r.applied[0].notes.join(' '), /輸出型 LUT 不適用/)
})

test('批次套用：一次復原可以還原整批（從任一素材復原）', () => {
  const book = new CC.GradeBook(path.join(dir, 'batch-d.json'))
  book.set('src', { exp: 0.8 })
  book.set('p1', { exp: 0 })
  book.set('p2', { exp: -0.4 })
  book.applyBatch('src', [{ id: 'p1', kind: 'photo', name: '1' }, { id: 'p2', kind: 'photo', name: '2' }], { exp: true })
  assert.equal(book.grade('p1').exp, 0.8)
  assert.equal(book.grade('p2').exp, 0.8)
  book.undo('p2')
  assert.equal(book.grade('p1').exp, 0, '整批還原')
  assert.equal(book.grade('p2').exp, -0.4)
  assert.throws(() => book.undo('p1'), /沒有可以復原/)
})

test('批次套用：色溫以 mired 相對位移複製，並夾在 2000–12000 K', () => {
  const book = new CC.GradeBook(path.join(dir, 'batch-mired.json'))
  book.set('src', { shot: 5500, k: 5500 })
  book.set('same', { shot: 5500, k: 5500 })
  book.set('other', { shot: 3200, k: 3200 })
  book.applyBatch('src', [{ id: 'same', kind: 'photo', name: '1' }, { id: 'other', kind: 'photo', name: '2' }], { k: true })
  assert.equal(book.grade('same').k, 5500)
  assert.equal(book.grade('same').shot, 5500, '拍攝色溫不被複製')
  assert.equal(book.grade('other').k, 3200, '來源與目標的拍攝色溫相同時，色溫不變')
  book.set('src2', { shot: 12000, k: 2000 })
  book.set('edge', { shot: 2000, k: 2000 })
  book.applyBatch('src2', [{ id: 'edge', kind: 'photo', name: '3' }], { k: true })
  assert.equal(book.grade('edge').k, 2000, '結果低於 2000 K 時夾在 2000')
})

test('批次套用：來源素材與目標一起記錄，從來源復原可還原整批', () => {
  const book = new CC.GradeBook(path.join(dir, 'batch-e.json'))
  book.set('src', { exp: 0.8 })
  book.set('p1', { exp: 0 })
  book.set('p2', { exp: 0 })
  book.applyBatch('src', [{ id: 'p1', kind: 'photo', name: '1' }, { id: 'p2', kind: 'photo', name: '2' }], { exp: true })
  const u = book.undo('src')
  assert.deepEqual(u.skipped, [])
  assert.equal(book.grade('src').exp, 0.8, '來源內容不變')
  assert.equal(book.grade('p1').exp, 0)
  assert.equal(book.grade('p2').exp, 0)
  assert.throws(() => book.undo('src'), /沒有可以復原/)
})

test('批次套用後目標又被修改：整批復原時該素材不還原並回報', () => {
  const book = new CC.GradeBook(path.join(dir, 'batch-f.json'))
  book.set('src', { exp: 0.5 })
  book.set('p1', { exp: 0 })
  book.set('p2', { exp: 0 })
  book.applyBatch('src', [{ id: 'p1', kind: 'photo', name: '1' }, { id: 'p2', kind: 'photo', name: '2' }], { exp: true })
  book.set('p2', { exp: -1 }, { checkpoint: true })
  const u = book.undo('p1')
  assert.deepEqual(u.skipped, ['p2'])
  assert.equal(book.grade('p1').exp, 0, 'p1 還原')
  assert.equal(book.grade('p2').exp, -1, 'p2 之後的修改保留')
  assert.equal(book.grade('src').exp, 0.5)
})

test('批次套用：來源的 LUT 每批只讀取一次', () => {
  const book = new CC.GradeBook(path.join(dir, 'batch-g.json'))
  const lut = writeCube('once.cube', cubeText(17))
  book.loadLut('src', lut)
  book.set('src', { lutCls: 'display', lutSpace: 'display' })
  const targets = ['a', 'b', 'c'].map(id => ({ id, kind: 'photo', name: id, photo: 'srgb' }))
  const realRead = fs.readFileSync
  let reads = 0
  fs.readFileSync = function (p, ...rest) { if (String(p) === lut) reads++; return realRead.call(this, p, ...rest) }
  try { book.applyBatch('src', targets, { lut: true }) } finally { fs.readFileSync = realRead }
  assert.equal(reads, 1, '三個目標只讀取一次 LUT 檔案')
  for (const id of ['a', 'b', 'c']) assert.equal(book.grade(id).lut.path, lut)
})

test('批次套用：照片的輸出型 LUT 依實際輸入（sRGB）略過並說明', () => {
  const book = new CC.GradeBook(path.join(dir, 'batch-h.json'))
  const lut = writeCube('out2.cube', cubeText(17))
  book.loadLut('src', lut)
  book.set('src', { lutCls: 'output', lutSpace: 'acescct' })
  const r = book.applyBatch('src', [{ id: 'jpg', kind: 'photo', name: 'a.jpg', photo: 'srgb' }], { lut: true })
  assert.equal(book.grade('jpg').lut, null)
  assert.match(r.applied[0].notes.join(' '), /輸出型 LUT 不適用/)
})

test('lutPaths 列出素材與復原紀錄參照的 LUT 檔案', () => {
  const book = new CC.GradeBook(path.join(dir, 'batch-i.json'))
  const a = writeCube('ref-a.cube', cubeText(17))
  book.loadLut('x', a)
  assert.equal(book.lutPaths().has(path.resolve(a)), true)
  book.removeLut('x')
  assert.equal(book.lutPaths().has(path.resolve(a)), true, '復原紀錄仍參照時也視為使用中')
})

test('讀不懂的 grades.json 改名保留，不被覆寫，並回報備份路徑', () => {
  const file = path.join(dir, 'corrupt-grades.json')
  fs.writeFileSync(file, '{ 這不是 JSON')
  const book = new CC.GradeBook(file)
  assert.ok(book.recovered && book.recovered.path, '回報備份路徑')
  assert.equal(fs.existsSync(file), false, '原檔已改名')
  assert.equal(fs.readFileSync(book.recovered.path, 'utf8'), '{ 這不是 JSON', '內容保留')
  assert.match(path.basename(book.recovered.path), /^corrupt-grades\.json\.bad-/)
  assert.deepEqual(book.clips, {}, '從預設開始')
})
