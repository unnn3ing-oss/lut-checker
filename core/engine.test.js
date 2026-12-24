'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const os = require('os')
const fs = require('fs')
const { spawnSync } = require('child_process')
const { createEngine } = require('./engine')
const route = require('./route/route')

const FFMPEG = process.env.FFMPEG || 'ffmpeg', FFPROBE = process.env.FFPROBE || 'ffprobe'
const HAVE_FFMPEG = !spawnSync(FFMPEG, ['-version']).error && !spawnSync(FFPROBE, ['-version']).error
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47]

function ffmake(dir, name, args) {
  const out = path.join(dir, name)
  const r = spawnSync(FFMPEG, ['-v', 'error', ...args, '-y', out])
  assert.equal(r.status, 0, 'fixture failed: ' + name)
  return out
}
const small = (dir, name) => ffmake(dir, name, ['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv422p'])
const big = (dir, name) => ffmake(dir, name, ['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=8', '-c:v', 'libx264', '-pix_fmt', 'yuv422p'])

// 測速注入：依檔名決定軟解速度。slowNames 內的檔案測得 1.0（需代理檔），其他測得 3.0（直接播放）
function speedProbe(slowNames, log = []) {
  return async (f, o) => {
    log.push({ start: Date.now(), f })
    const real = await route.probe(f, o)
    const slow = slowNames.some(n => path.basename(f).includes(n))
    const r = real.ok ? { ...real, hw: null, sw: { ok: true, warning: false, frames: 10, expected: 10, speed: slow ? 1.0 : 3.0 } } : real
    log[log.length - 1].end = Date.now()
    return r
  }
}
const tmp = name => fs.mkdtempSync(path.join(os.tmpdir(), name))
const waitFor = (engine, id, pred, ms = 60000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout waiting for state')), ms)
  const check = item => { if (item.id === id && pred(item)) { clearTimeout(t); engine.off('change', check); resolve(item) } }
  engine.on('change', check)
  for (const it of engine.list()) check(it)
})

test('add 以真實路徑去重，回傳的項目不含絕對路徑', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-dedupe-')
  const f = small(dir, 'a.mov')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [a] = e.add([f])
  const [b] = e.add([f, path.join(dir, '.', 'a.mov')])
  assert.equal(a.id, b.id)
  assert.equal(e.list().length, 1)
  assert.equal(JSON.stringify(e.list()).includes(dir), false)
  await e.close()
})

test('照片不測速，state 為 photo，frame 回傳 PNG', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-photo-')
  const jpg = ffmake(dir, 'p.jpg', ['-f', 'lavfi', '-i', 'testsrc=size=2000x1000:rate=1', '-frames:v', '1'])
  const probed = []
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([], probed) })
  const [it] = e.add([jpg])
  await waitFor(e, it.id, x => x.state === 'photo')
  assert.equal(probed.length, 0, '照片不呼叫測速')
  const png = await e.frame(it.id)
  assert.deepEqual([...png.subarray(0, 4)], PNG_SIG)
  await e.close()
})

test('photo()：JPEG 解為 16-bit sRGB，直向照片長邊縮到 2048（方向由 photo.test.js 驗證）', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-photo16-')
  // 3000×4000 直向：長邊應縮到 2048（寬 1536、高 2048）
  const jpg = ffmake(dir, 'portrait.jpg', ['-f', 'lavfi', '-i', 'color=c=0x808080:size=3000x4000', '-frames:v', '1'])
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [it] = e.add([jpg])
  await waitFor(e, it.id, x => x.state === 'photo')
  const d = await e.photo(it.id)
  assert.equal(d.kind, 'srgb')
  assert.equal(d.width, 1536)
  assert.equal(d.height, 2048)
  assert.equal(d.codes.length, 1536 * 2048 * 3)
  assert.equal(d.warning, null)
  await e.close()
})

test('直接播放：state direct，preview 為 original，沒有代理檔', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-direct-')
  const f = small(dir, 'fast.mov')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [it] = e.add([f])
  const done = await waitFor(e, it.id, x => x.state === 'direct')
  assert.equal(done.preview, 'original')
  assert.equal(done.proxy, null)
  assert.equal(done.canBuildProxy, false)
  await e.close()
})

test('代理檔：建好後預設 preview 為 proxy，可切回原檔，frame 可取得 PNG 且寬不超過 1280', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-proxy-')
  const f = big(dir, 'slow.mov')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe(['slow']) })
  const [it] = e.add([f])
  const done = await waitFor(e, it.id, x => x.state === 'proxy', 120000)
  assert.equal(done.preview, 'proxy')
  assert.equal(done.proxy.width, 960)
  assert.equal(done.proxy.reused, false)
  const png = await e.frame(it.id)
  assert.deepEqual([...png.subarray(0, 4)], PNG_SIG)
  const sw = png.readUInt32BE(16)
  assert.ok(sw <= 1280)
  const orig = e.setPreview(it.id, 'original')
  assert.equal(orig.preview, 'original')
  await e.close()
})

test('取消轉檔：不留暫存檔，之後新增同一檔案不自動重建（no-proxy），手動建立後恢復', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-cancel-')
  const f = big(dir, 'slow.mov')
  const cache = path.join(dir, 'cache')
  const e = createEngine({ cacheDir: cache, probeFn: speedProbe(['slow']) })
  const [it] = e.add([f])
  await waitFor(e, it.id, x => x.state === 'transcoding' && x.progress && x.progress.frame > 0, 120000)
  const after = await e.cancel(it.id)
  assert.equal(after.state, 'cancelled')
  assert.equal(after.canBuildProxy, true)
  assert.equal(after.speeds.sw, 1, '取消後仍保留測速結果')
  // 判斷紀錄與 no-proxy 旗標可以存在；代理檔、暫存檔與清單不可以
  const left = fs.readdirSync(cache).filter(n => n.includes('partial') || n.endsWith('.mov') || (n.endsWith('.json') && !n.endsWith('.decision.json')))
  assert.deepEqual(left, [], '沒有殘留檔案')
  await e.close()

  const e2 = createEngine({ cacheDir: cache, probeFn: speedProbe(['slow']) })
  const [again] = e2.add([f])
  const st = await waitFor(e2, again.id, x => x.state === 'no-proxy')
  assert.equal(st.canBuildProxy, true)
  assert.equal(st.preview, 'original')
  const built = await e2.buildProxy(again.id)
  assert.equal(built.state, 'proxy')
  await e2.close()
})

test('deleteProxy 刪除代理檔，之後不自動重建', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-delete-')
  const f = small(dir, 'slow.mov')
  const cache = path.join(dir, 'cache')
  const e = createEngine({ cacheDir: cache, probeFn: speedProbe(['slow']) })
  const [it] = e.add([f])
  await waitFor(e, it.id, x => x.state === 'proxy')
  const del = await e.deleteProxy(it.id)
  assert.equal(del.state, 'no-proxy')
  assert.equal(del.canBuildProxy, true)
  assert.equal(fs.readdirSync(cache).filter(n => n.endsWith('.mov')).length, 0)
  await e.close()
  const e2 = createEngine({ cacheDir: cache, probeFn: speedProbe(['slow']) })
  const [again] = e2.add([f])
  await waitFor(e2, again.id, x => x.state === 'no-proxy')
  assert.equal(fs.readdirSync(cache).filter(n => n.endsWith('.mov')).length, 0, '沒有自動重建')
  await e2.close()
})

test('磁碟空間不足：state 為 no-proxy 並附警告，之後不自動重建', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-enospc-')
  const f = small(dir, 'slow.mov')
  const cache = path.join(dir, 'cache')
  const e = createEngine({ cacheDir: cache, probeFn: speedProbe(['slow']), diskFreeFn: () => 1024 })
  const [it] = e.add([f])
  const st = await waitFor(e, it.id, x => x.state === 'no-proxy')
  assert.match(st.warning, /磁碟空間不足/)
  assert.equal(st.canBuildProxy, true)
  await e.close()
})

test('測速一次只跑一個檔案，轉檔中其他檔案仍可測速', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-queue-')
  const slow = big(dir, 'slow-big.mov')
  const fast = small(dir, 'fast.mov')
  const log = []
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe(['slow'], log) })
  const [a] = e.add([slow])
  await waitFor(e, a.id, x => x.state === 'transcoding' && x.progress && x.progress.frame > 0, 120000)
  const [b] = e.add([fast])
  const judged = await waitFor(e, b.id, x => x.state === 'direct', 60000)
  assert.equal(judged.state, 'direct')
  const aNow = e.list().find(x => x.id === a.id)
  assert.equal(aNow.state, 'transcoding', '轉檔仍在進行中')
  // 測速呼叫不重疊
  const ordered = log.slice().sort((x, y) => x.start - y.start)
  for (let i = 1; i < ordered.length; i++) assert.ok(ordered[i].start >= ordered[i - 1].end, '測速不重疊')
  await e.close()
})

test('remove 從清單移除，close 之後 add 會丟出例外', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-remove-')
  const f = small(dir, 'a.mov')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [it] = e.add([f])
  await waitFor(e, it.id, x => x.state === 'direct')
  await e.remove(it.id)
  assert.equal(e.list().length, 0)
  await e.close()
  assert.throws(() => e.add([f]))
})

test('找不到的檔案回傳 unsupported，不丟例外', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-missing-')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [it] = e.add([path.join(dir, 'nope.mov')])
  const st = await waitFor(e, it.id, x => x.state === 'unsupported')
  assert.equal(st.reason, '找不到檔案')
  await e.close()
})

const HAVE_PS = !spawnSync('ps', ['--version']).error
// 目前行程的轉檔子行程（prores_ks）狀態；T 表示已被 SIGSTOP 暫停
const transcodeStats = () => spawnSync('ps', ['--ppid', String(process.pid), '-o', 'stat=,args='], { encoding: 'utf8' }).stdout
  .split('\n').filter(l => l.includes('prores_ks')).map(l => l.trim().split(/\s+/)[0])
// 讀取 PNG 的灰階平均值（用 ffmpeg 解碼，測試不引入依賴）
function grayMean(png) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { input: png, maxBuffer: 1 << 26 })
  let sum = 0
  for (const b of r.stdout) sum += b
  return sum / r.stdout.length
}

test('預覽：代理檔與原檔的全範圍畫面平均亮度一致（代理檔會先宣告色彩範圍）', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-range-')
  const f = ffmake(dir, 'slow-range.mov', ['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=1', '-vf', 'format=yuv420p', '-color_range', 'pc', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'])
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe(['slow']) })
  const [it] = e.add([f])
  const done = await waitFor(e, it.id, x => x.state === 'proxy', 120000)
  assert.equal(done.source.colour.range, 'pc')
  const proxyPng = await e.frame(it.id)
  await e.setPreview(it.id, 'original')
  const origPng = await e.frame(it.id)
  const mo = grayMean(origPng), mp = grayMean(proxyPng)
  assert.ok(Math.abs(mo - mp) < 4, `原檔 ${mo.toFixed(1)} 與代理檔 ${mp.toFixed(1)} 相差過大`)
  await e.close()
})

test('取消後沒有判斷結果的項目，再次加入時重新開始；取消後可重新測速', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-restart-')
  const f = small(dir, 'a.mov')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [it] = e.add([f])
  const c = await e.cancel(it.id)
  assert.equal(c.state, 'cancelled')
  const [again] = e.add([f])
  assert.equal(again.id, it.id)
  await waitFor(e, it.id, x => x.state === 'direct')
  const [it2] = e.add([small(dir, 'b.mov')])
  await waitFor(e, it2.id, x => x.state === 'direct')
  await e.cancel(it2.id)
  const re = await e.remeasure(it2.id)
  assert.equal(re.state, 'direct')
  await e.close()
})

test('取消重新測速：還原到重新測速前的狀態', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-restore-')
  const f = small(dir, 'a.mov')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [it] = e.add([f])
  const before = await waitFor(e, it.id, x => x.state === 'direct')
  e.remeasure(it.id)
  const after = await e.cancel(it.id)
  assert.equal(after.state, 'direct')
  assert.equal(after.reason, before.reason)
  await e.close()
})

test('測速期間暫停轉檔的 ffmpeg（SIGSTOP），測完繼續（SIGCONT）', { skip: !HAVE_FFMPEG || !HAVE_PS }, async () => {
  const dir = tmp('eng-pause-')
  const slow = big(dir, 'slow-pause.mov')
  const fast = small(dir, 'fast-pause.mov')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe(['slow']) })
  const [a] = e.add([slow])
  await waitFor(e, a.id, x => x.state === 'transcoding' && x.progress && x.progress.frame > 0, 120000)
  const [b] = e.add([fast])
  const seen = []
  e.on('change', it => { if (it.id === b.id && it.state === 'judging') seen.push(transcodeStats()) })
  await waitFor(e, b.id, x => x.state === 'direct')
  assert.ok(seen.length > 0)
  assert.ok(seen.every(list => list.length > 0 && list.every(st => st.startsWith('T'))), '測速時轉檔已暫停：' + JSON.stringify(seen))
  const after = transcodeStats()
  assert.ok(after.length > 0 && after.every(st => !st.startsWith('T')), '測速後轉檔已繼續：' + JSON.stringify(after))
  await e.cancel(a.id)
  assert.equal(transcodeStats().length, 0, '取消後轉檔行程已結束')
  await e.close()
})

test('RAW 與 ORF：照片不測速；找不到 dcraw_emu 時解碼失敗並回傳 NEED_LIBRAW（含安裝提示）', async () => {
  const dir = tmp('eng-libraw-')
  const fake = path.join(dir, 'x.orf')
  fs.writeFileSync(fake, 'not really raw')
  const prev = process.env.DCRAW_EMU
  process.env.DCRAW_EMU = path.join(dir, 'no-such-dcraw_emu')
  try {
    const e = createEngine({ cacheDir: path.join(dir, 'cache') })
    const [it] = e.add([fake])
    assert.equal(it.state, 'photo')
    await assert.rejects(e.frame(it.id), err => err.code === 'NEED_LIBRAW' && /brew install libraw/.test(err.message))
    await assert.rejects(e.photo(it.id), err => err.code === 'NEED_LIBRAW')
    await e.close()
  } finally {
    if (prev === undefined) delete process.env.DCRAW_EMU
    else process.env.DCRAW_EMU = prev
  }
})

test('buildProxy 同步進入 queued 狀態，重複呼叫不會重複轉檔', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-double-')
  const f = small(dir, 'slow.mov')
  const cache = path.join(dir, 'cache')
  const e = createEngine({ cacheDir: cache, probeFn: speedProbe(['slow']) })
  const [it] = e.add([f])
  await waitFor(e, it.id, x => x.state === 'proxy')
  await e.deleteProxy(it.id)
  const p1 = e.buildProxy(it.id)
  assert.equal(e.list()[0].state, 'queued')
  const p2 = e.buildProxy(it.id)
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.state, 'proxy')
  assert.equal(r2.state, 'proxy')
  assert.equal(fs.readdirSync(cache).filter(n => n.endsWith('.mov')).length, 1)
  await e.close()
})

test('remove 先從清單移除，不必等待工作結束', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-remove-sync-')
  const f = small(dir, 'a.mov')
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [it] = e.add([f])
  const p = e.remove(it.id)
  assert.equal(e.list().length, 0)
  assert.equal(await p, true)
  await e.close()
})

test('重新測速後進入轉檔，取消時為 cancelled 並寫入 no-proxy 旗標（不還原先前的狀態）', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-remeasure-transcode-')
  const f = big(dir, 'flip.mov')
  const cache = path.join(dir, 'cache')
  let slow = false
  const probeFn = async (file, o) => {
    const real = await route.probe(file, o)
    return real.ok ? { ...real, hw: null, sw: { ok: true, warning: false, frames: 10, expected: 10, speed: slow ? 1.0 : 3.0 } } : real
  }
  const e = createEngine({ cacheDir: cache, probeFn })
  const [it] = e.add([f])
  await waitFor(e, it.id, x => x.state === 'direct')
  slow = true
  e.remeasure(it.id)
  await waitFor(e, it.id, x => x.state === 'transcoding' && x.progress && x.progress.frame > 0, 120000)
  const after = await e.cancel(it.id)
  assert.equal(after.state, 'cancelled')
  assert.equal(after.canBuildProxy, true)
  assert.ok(fs.readdirSync(cache).some(n => n.endsWith('.no-proxy')), '已寫入 no-proxy 旗標')
  assert.equal(fs.readdirSync(cache).filter(n => n.includes('partial') || n.endsWith('.mov')).length, 0)
  await e.close()
})


// ---- 照片解碼：共用、可取消；8-bit 255 → 255；RAW 備用預覽不會偏暗 ----
test('photo()：同一素材同時要求只解碼一次（共用結果）', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-photo-share-')
  const jpg = ffmake(dir, 'share.jpg', ['-f', 'lavfi', '-i', 'color=c=0x808080:size=640x480', '-frames:v', '1'])
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [it] = e.add([jpg])
  await waitFor(e, it.id, x => x.state === 'photo')
  const [a, b] = await Promise.all([e.photo(it.id), e.photo(it.id)])
  assert.equal(a, b, '同一次解碼的結果')
  await e.close()
})

test('cancelPhoto：進行中的解碼以 CANCELLED 結束，不影響之後的重新解碼', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-photo-cancel-')
  const jpg = ffmake(dir, 'cancel.jpg', ['-f', 'lavfi', '-i', 'testsrc=size=2000x1500:rate=1', '-frames:v', '1'])
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [it] = e.add([jpg])
  await waitFor(e, it.id, x => x.state === 'photo')
  const p = e.photo(it.id)
  assert.equal(e.cancelPhoto(it.id), true, '有進行中的解碼')
  await assert.rejects(p, err => err.code === 'CANCELLED')
  const d = await e.photo(it.id)
  assert.equal(d.kind, 'srgb', '重新要求時會再解碼')
  await e.close()
})

test('photoBody8：8-bit 255 對應 255，RAW 線性值經矩陣與 sRGB 編碼（不是偏暗的線性值）', () => {
  const { photoBody8 } = require('./engine')
  const white = photoBody8({ kind: 'srgb', width: 1, height: 1, codes: Uint16Array.from([65535, 65535, 65535]) })
  assert.deepEqual([...white], [255, 255, 255])
  const mid = photoBody8({ kind: 'srgb', width: 1, height: 1, codes: Uint16Array.from([128 * 257, 128 * 257, 128 * 257]) })
  assert.deepEqual([...mid], [128, 128, 128])
  // RAW 中性灰 0.1（線性）+ 基準 +1 EV = 0.2 → sRGB 約 124；若直接當 sRGB 顯示只會得到約 89
  const v = 0.1 * 65535
  const raw = photoBody8({ kind: 'raw', width: 1, height: 1, codes: Uint16Array.from([v, v, v]) })
  assert.ok(Math.abs(raw[0] - 124) <= 1, '約 124，實際 ' + raw[0])
  assert.equal(raw[0], raw[1]); assert.equal(raw[1], raw[2])
})

test('photo(id, {full: true})：原始解析度不縮放（預覽仍為長邊 2048）', { skip: !HAVE_FFMPEG }, async () => {
  const dir = tmp('eng-photo-full-')
  const jpg = ffmake(dir, 'big.jpg', ['-f', 'lavfi', '-i', 'color=c=0x406080:size=3000x2000', '-frames:v', '1'])
  const e = createEngine({ cacheDir: path.join(dir, 'cache'), probeFn: speedProbe([]) })
  const [it] = e.add([jpg])
  await waitFor(e, it.id, x => x.state === 'photo')
  const full = await e.photo(it.id, { full: true })
  assert.equal([full.width, full.height].join('x'), '3000x2000')
  const prev = await e.photo(it.id)
  assert.equal([prev.width, prev.height].join('x'), '2048x1365')
  assert.equal(e.cancelPhoto(it.id), false, '沒有進行中的解碼')
  await e.close()
})
