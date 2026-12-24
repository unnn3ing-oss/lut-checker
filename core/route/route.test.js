'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { execFileSync } = require('child_process')
const { decide, explain, transcodeArgs, cacheKey, rotationOf, half, parseCount, hwFormat, partialPath, defaultCacheDir, HW_MIN_SPEED, SW_MIN_SPEED } = require('./route')

test('門檻常數', () => {
  assert.equal(HW_MIN_SPEED, 1.5)
  assert.equal(SW_MIN_SPEED, 2)
})

test('HEVC 硬解 2.45x 直接播原檔（硬解）', () => {
  assert.equal(decide({ hw: { ok: true, speed: 2.45 }, sw: { ok: true, speed: 1.0 } }), 'direct-hw')
})

test('硬解剛好達門檻也算通過', () => {
  assert.equal(decide({ hw: { ok: true, speed: 1.5 }, sw: null }), 'direct-hw')
})

test('H.264 4:2:2 硬解失敗、軟解 1.83x 未達 2x，改走代理檔', () => {
  assert.equal(decide({ hw: { ok: false }, sw: { ok: true, speed: 1.83 } }), 'proxy')
})

test('硬解太慢但軟解達 2x，直接播軟解', () => {
  assert.equal(decide({ hw: { ok: true, speed: 1.4 }, sw: { ok: true, speed: 2.1 } }), 'direct-sw')
})

test('沒有硬解（非 macOS）時，軟解達 2x 直接播', () => {
  assert.equal(decide({ hw: null, sw: { ok: true, speed: 2.1 } }), 'direct-sw')
})

test('硬解慢、軟解不可用，仍有一條路能解，改走代理檔', () => {
  assert.equal(decide({ hw: { ok: true, speed: 1.2 }, sw: { ok: false } }), 'proxy')
})

test('軟解慢但能解，走代理檔', () => {
  assert.equal(decide({ hw: null, sw: { ok: true, speed: 1.9 } }), 'proxy')
})

test('硬解與軟解都不能解，不支援', () => {
  assert.equal(decide({ hw: { ok: false }, sw: { ok: false } }), 'unsupported')
  assert.equal(decide({ hw: null, sw: { ok: false } }), 'unsupported')
})

test('explain 對每種決定都給出中文理由', () => {
  for (const [d, hw, sw] of [
    ['direct-hw', { ok: true, speed: 2.45 }, { ok: true, speed: 1 }],
    ['direct-sw', { ok: false }, { ok: true, speed: 2.5 }],
    ['proxy', { ok: false }, { ok: true, speed: 1.83 }],
    ['unsupported', { ok: false }, { ok: false }],
  ]) {
    const text = explain(d, { hw, sw })
    assert.equal(typeof text, 'string')
    assert.ok(text.length > 0)
  }
})

test('半解析度取偶數', () => {
  assert.equal(half(3840), 1920)
  assert.equal(half(1920), 960)
  assert.equal(half(1081), 540)
})

test('旋轉角度為逆時針，與 ffprobe side_data 同號，正規化為 0 / 90 / 180 / 270', () => {
  assert.equal(rotationOf({ side_data_list: [{ rotation: 90 }] }), 90)
  assert.equal(rotationOf({ side_data_list: [{ rotation: -90 }] }), 270)
  assert.equal(rotationOf({ side_data_list: [{ rotation: 180 }] }), 180)
  assert.equal(rotationOf({}), 0)
})

test('舊式 rotate 標籤是順時針，取負號後與 side_data 同為逆時針', () => {
  assert.equal(rotationOf({ tags: { rotate: '90' } }), 270)
  assert.equal(rotationOf({ tags: { rotate: '270' } }), 90)
})

test('ffprobe 旋轉片子的 csv 尾隨逗號也能解析成數字', () => {
  assert.equal(parseCount('72,\n'), 72)
  assert.equal(parseCount('300\n'), 300)
  assert.equal(parseCount(''), 0)
})

test('hwdownload 格式含 yuvj 全範圍像素格式', () => {
  assert.equal(hwFormat('yuvj420p'), 'nv12')
  assert.equal(hwFormat('yuvj422p'), 'nv16')
  assert.equal(hwFormat('rgb24'), null)
})

test('轉檔指令在 -i 之前清掉旋轉矩陣（display_rotation 為輸入選項）', () => {
  const args = transcodeArgs({ platform: 'linux', input: 'in.mov', out: 'o.mov', W: 960, H: 540, hwDecode: false,
    info: { pixFmt: 'yuv422p10le', colour: { primaries: null, transfer: null, space: null, range: null } } })
  const i = args.indexOf('-display_rotation:v:0')
  assert.ok(i >= 0 && args[i + 1] === '0')
  assert.ok(i < args.indexOf('-i'))
})

test('暫存檔名每次不同，且與快取鍵有關', () => {
  const a = partialPath('/c', 'k1'), b = partialPath('/c', 'k1')
  assert.notEqual(a, b)
  assert.ok(path.basename(a).startsWith('k1.'))
})

test('找不到 FFmpeg 時回報「找不到 FFmpeg」', () => {
  const script = "const r=require(process.argv[1]);r.route(__filename).then(x=>console.log(JSON.stringify({mode:x.mode,reason:x.reason})))"
  const out = execFileSync(process.execPath, ['-e', `process.argv[1]=${JSON.stringify(path.join(__dirname, 'route.js'))};` + script],
    { env: { ...process.env, FFMPEG: '/nonexistent/ffmpeg-xyz', FFPROBE: '/nonexistent/ffprobe-xyz' }, encoding: 'utf8' })
  assert.deepEqual(JSON.parse(out), { mode: 'unsupported', reason: '找不到 FFmpeg' })
})

test('Apple 代理檔：只改標記、不傳 -color_range，全範圍來源加 setparams=range=tv', () => {
  const args = transcodeArgs({
    platform: 'darwin', input: '/x/in.mov', out: '/c/out.mov', W: 960, H: 540, hwDecode: true,
    info: { pixFmt: 'yuv422p10le', colour: { primaries: 'bt709', transfer: 'bt709', space: 'bt709', range: 'pc' } },
  })
  const vf = args[args.indexOf('-vf') + 1]
  assert.equal(vf, 'scale=960:540:flags=area,format=p210le,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709')
  assert.ok(!args.includes('-color_range'))
  assert.equal(args[args.indexOf('-c:v') + 1], 'prores_videotoolbox')
  assert.equal(args[args.indexOf('-profile:v') + 1], 'proxy')
  assert.ok(args.includes('-allow_sw'))
  assert.ok(args.includes('-hwaccel'))
})

test('Apple 代理檔：來源沒宣告 range 時不補 tv 標記；沒有硬解時不加 -hwaccel', () => {
  const args = transcodeArgs({
    platform: 'darwin', input: 'in.mov', out: 'out.mov', W: 960, H: 540, hwDecode: false,
    info: { pixFmt: 'yuv422p10le', colour: { primaries: null, transfer: null, space: null, range: null } },
  })
  const vf = args[args.indexOf('-vf') + 1]
  assert.equal(vf, 'scale=960:540:flags=area,format=p210le')
  assert.ok(!args.includes('-hwaccel'))
})

test('其他平台用 prores_ks，range 以 -color_range 宣告', () => {
  const args = transcodeArgs({
    platform: 'linux', input: 'in.mov', out: 'out.mov', W: 960, H: 540, hwDecode: false,
    info: { pixFmt: 'yuv422p10le', colour: { primaries: null, transfer: null, space: null, range: 'pc' } },
  })
  assert.equal(args[args.indexOf('-c:v') + 1], 'prores_ks')
  assert.equal(args[args.indexOf('-profile:v') + 1], '0')
  assert.equal(args[args.indexOf('-color_range') + 1], 'pc')
  assert.equal(args[args.indexOf('-vf') + 1], 'scale=960:540:flags=area')
})

test('快取鍵：同一檔案與設定結果相同，大小、時間或設定改變則不同', () => {
  const base = { real: '/a/b.mov', size: 100, mtimeMs: 5, settings: { enc: 'ks', W: 960 } }
  const k = cacheKey(base)
  assert.equal(k, cacheKey({ ...base }))
  assert.notEqual(k, cacheKey({ ...base, size: 101 }))
  assert.notEqual(k, cacheKey({ ...base, mtimeMs: 6 }))
  assert.notEqual(k, cacheKey({ ...base, settings: { enc: 'vt', W: 960 } }))
  assert.match(k, /^[0-9a-f]{32}$/)
})

test('預設快取資料夾：macOS 用 Library/Caches，其他平台用 XDG', () => {
  const home = path.join('/home', 'u')
  assert.equal(defaultCacheDir('darwin', home, {}), path.join(home, 'Library', 'Caches', 'ColorGradeLab', 'proxy'))
  assert.equal(defaultCacheDir('linux', home, { XDG_CACHE_HOME: '/x/cache' }), path.join('/x/cache', 'ColorGradeLab', 'proxy'))
  assert.equal(defaultCacheDir('linux', home, {}), path.join(home, '.cache', 'ColorGradeLab', 'proxy'))
})

// 整合測試：需要 FFmpeg；找不到時略過
const os = require('os'), fs = require('fs')
const { spawnSync } = require('child_process')
const FFMPEG = process.env.FFMPEG || 'ffmpeg', FFPROBE = process.env.FFPROBE || 'ffprobe'
const HAVE_FFMPEG = !spawnSync(FFMPEG, ['-version']).error && !spawnSync(FFPROBE, ['-version']).error
const { route, probe: realProbe, decisionKey, cleanLeftovers, uniqueName, DECISION_VERSION } = require('./route')

function fixture(dir, name, extra = []) {
  const out = path.join(dir, name)
  const r = spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=1', ...extra, '-c:v', 'libx264', '-pix_fmt', 'yuv422p', '-y', out])
  assert.equal(r.status, 0, 'fixture encode failed')
  return out
}
const ffprobeText = (file, entries) => spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', entries, '-of', 'default=nw=1', file], { encoding: 'utf8' }).stdout

test('旋轉片：代理檔不帶旋轉矩陣，source.rotation 保留原檔的角度', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-rot-'))
  const plain = fixture(dir, 'plain.mov')
  const rot = path.join(dir, 'rot 中文.mov')
  assert.equal(spawnSync(FFMPEG, ['-v', 'error', '-display_rotation:v:0', '90', '-i', plain, '-c', 'copy', '-y', rot]).status, 0)
  const r = await route(rot, { cacheDir: path.join(dir, 'cache'), force: 'proxy' })
  assert.equal(r.mode, 'proxy')
  assert.equal(r.source.rotation, 90)
  assert.doesNotMatch(ffprobeText(r.playPath, 'stream_side_data=rotation:stream_tags=rotate'), /rotation|rotate/)
})

test('無旋轉的片子代理檔照常產生，rotation 為 0', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-plain-'))
  const plain = fixture(dir, 'plain.mov')
  const r = await route(plain, { cacheDir: path.join(dir, 'cache'), force: 'proxy' })
  assert.equal(r.mode, 'proxy')
  assert.equal(r.source.rotation, 0)
  assert.equal(r.proxy.frames, 10)
})

test('快取資料夾不可用時退回原檔並附警告，不丟例外', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-bad-'))
  const plain = fixture(dir, 'plain.mov')
  const blocker = path.join(dir, 'file-not-dir')
  fs.writeFileSync(blocker, 'x')
  const r = await route(plain, { cacheDir: path.join(blocker, 'sub'), force: 'proxy' })
  assert.equal(r.mode, 'fallback')
  assert.equal(r.playPath, r.originalPath)
  assert.match(r.warning, /ENOTDIR/)
  assert.ok(!r.warning.includes(dir), 'warning 不含路徑')
})

test('同一檔案的並行請求共用一份轉檔，不留暫存檔', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-conc-'))
  const plain = fixture(dir, 'plain.mov')
  const cache = path.join(dir, 'cache')
  const [a, b] = await Promise.all([route(plain, { cacheDir: cache, force: 'proxy' }), route(plain, { cacheDir: cache, force: 'proxy' })])
  assert.equal(a.mode, 'proxy')
  assert.equal(b.mode, 'proxy')
  assert.equal(a.playPath, b.playPath)
  assert.deepEqual(fs.readdirSync(cache).filter(n => n.includes('partial')), [])
})

test('判斷紀錄鍵：路徑、大小、修改時間、ffmpeg 版本任一改變就不同', () => {
  const base = { real: '/a/b.mov', size: 100, mtimeMs: 5, ffmpeg: 'ffmpeg 9' }
  const k = decisionKey(base)
  assert.equal(k, decisionKey({ ...base }))
  for (const change of [{ real: '/a/c.mov' }, { size: 101 }, { mtimeMs: 6 }, { ffmpeg: 'ffmpeg 10' }]) assert.notEqual(k, decisionKey({ ...base, ...change }))
  assert.match(k, /^[0-9a-f]{32}$/)
})

test('清理：只刪超過 24 小時的 *.partial.mov 與 *.json.tmp，其他檔案不動', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-clean-'))
  const old = Date.now() - 25 * 3600 * 1000
  const make = (name, t) => { const f = path.join(dir, name); fs.writeFileSync(f, 'x'); fs.utimesSync(f, t / 1000, t / 1000); return f }
  const K = 'a'.repeat(32)
  const oldPartial = make(`${K}.1.0a1b2c3d.partial.mov`, old), oldTmp = make(`${K}.1.0a1b2c3d.json.tmp`, old)
  const newPartial = make(`${K}.2.0a1b2c3d.partial.mov`, Date.now())
  const oldMov = make(`${K}.mov`, old), oldJson = make(`${K}.json`, old), oldDecision = make(`${K}.decision.json`, old)
  const oldLookalike = make('notes.partial.mov', old), oldOther = make('notes.txt', old)
  assert.equal(cleanLeftovers(dir), 2)
  assert.equal(fs.existsSync(oldPartial), false)
  assert.equal(fs.existsSync(oldTmp), false)
  for (const f of [newPartial, oldMov, oldJson, oldDecision, oldLookalike, oldOther]) assert.equal(fs.existsSync(f), true, path.basename(f))
})

// 判斷紀錄的整合測試（需要 FFmpeg）
const cacheTest = (name, fn) => test(name, { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-dc-'))
  const plain = fixture(dir, 'plain.mov')
  await fn({ dir, plain, cache: path.join(dir, 'cache') })
})
cacheTest('第二次讀取沿用判斷，結果與第一次相同', async ({ plain, cache }) => {
  const a = await route(plain, { cacheDir: cache })
  assert.equal(a.decisionCached, false)
  const b = await route(plain, { cacheDir: cache })
  assert.equal(b.decisionCached, true)
  assert.equal(b.mode, a.mode)
  assert.equal(b.playPath, a.playPath)
  assert.deepEqual(b.source, a.source)
  assert.equal(b.reason, a.reason)
  assert.ok(b.seconds <= a.seconds + 0.5)
})

cacheTest('損壞的判斷紀錄會被忽略並重新測速', async ({ plain, cache }) => {
  await route(plain, { cacheDir: cache })
  const rec = fs.readdirSync(cache).find(n => n.endsWith('.decision.json'))
  fs.writeFileSync(path.join(cache, rec), '{ not json')
  const r = await route(plain, { cacheDir: cache })
  assert.equal(r.decisionCached, false)
  assert.ok(['direct-hw', 'direct-sw', 'proxy'].includes(r.mode))
})

cacheTest('--fresh 略過紀錄重新測速；ROUTE_FORCE 等同的強制結果不寫入紀錄', async ({ plain, cache }) => {
  await route(plain, { cacheDir: cache })
  const fresh = await route(plain, { cacheDir: cache, fresh: true })
  assert.equal(fresh.decisionCached, false)
  const forcedDir = path.join(path.dirname(cache), 'forced')
  const f = await route(plain, { cacheDir: forcedDir, force: 'proxy' })
  assert.equal(f.mode, 'proxy')
  assert.equal(f.decisionCached, false)
  assert.deepEqual(fs.existsSync(forcedDir) ? fs.readdirSync(forcedDir).filter(n => n.endsWith('.decision.json')) : [], [])
})

cacheTest('代理檔被刪掉後，沿用判斷時會重建', async ({ plain, cache }) => {
  const first = await route(plain, { cacheDir: cache })
  // 把紀錄改成 proxy，讓這次必走代理檔路徑
  const recName = fs.readdirSync(cache).find(n => n.endsWith('.decision.json'))
  const rec = JSON.parse(fs.readFileSync(path.join(cache, recName), 'utf8'))
  rec.decision = 'proxy'
  fs.writeFileSync(path.join(cache, recName), JSON.stringify(rec))
  const p1 = await route(plain, { cacheDir: cache })
  assert.equal(p1.mode, 'proxy')
  assert.equal(p1.decisionCached, true)
  fs.rmSync(p1.playPath)
  const p2 = await route(plain, { cacheDir: cache })
  assert.equal(p2.mode, 'proxy')
  assert.equal(p2.decisionCached, true)
  assert.equal(p2.proxy.reused, false)
  assert.equal(fs.existsSync(p2.playPath), true)
  assert.ok(first.mode)
})

test('暫存檔名格式符合清理規則', () => {
  const re = /^[0-9a-f]{32}\.\d+\.[0-9a-f]{8}\.(partial\.mov|json\.tmp)$/
  const key = 'f'.repeat(32)
  assert.match(path.basename(partialPath('/c', key)), re)
  assert.match(path.basename(uniqueName('/c', key, 'json.tmp')), re)
})

// 第二次測速的整合測試（注入 probeFn，第一次慢、第二次正常）
// 每次呼叫回傳真實的串流資訊，軟解速度依序取 first、second（之後都用 second）
const fakeProbe = (first, second) => {
  let n = 0
  return async f => {
    const real = await realProbe(f)
    n++
    const sw = n === 1 ? first : second
    return { ...real, hw: null, sw: { ok: true, warning: false, frames: 10, expected: 10, speed: sw } }
  }
}
test('第一次測速慢（proxy）、第二次正常：量兩次後判定直接播放', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-two-'))
  const plain = fixture(dir, 'plain.mov')
  let calls = 0
  const inner = fakeProbe(1.0, 3.0)
  const probeFn = async f => { calls++; return inner(f) }
  const r = await route(plain, { cacheDir: path.join(dir, 'cache'), probeFn })
  assert.equal(calls, 2)
  assert.equal(r.mode, 'direct-sw')
  assert.equal(r.remeasured, true)
  assert.equal(r.speeds.sw, 3)
  const rec = JSON.parse(fs.readFileSync(path.join(dir, 'cache', fs.readdirSync(path.join(dir, 'cache')).find(n => n.endsWith('.decision.json'))), 'utf8'))
  assert.deepEqual(rec.runs, [{ hw: null, sw: 1 }, { hw: null, sw: 3 }])
  assert.equal(rec.v, 2)
})

test('兩次都慢：仍判定代理檔，並記錄兩次結果', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-two-slow-'))
  const plain = fixture(dir, 'plain.mov')
  let calls = 0
  const inner = fakeProbe(1.0, 1.2)
  const probeFn = async f => { calls++; return inner(f) }
  const r = await route(plain, { cacheDir: path.join(dir, 'cache'), probeFn })
  assert.equal(calls, 2)
  assert.equal(r.mode, 'proxy')
  assert.equal(r.remeasured, true)
  assert.equal(r.speeds.sw, 1.2)
})

test('直接播放的判斷不量第二次', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-one-'))
  const plain = fixture(dir, 'plain.mov')
  let calls = 0
  const inner = fakeProbe(3.0, 3.0)
  const probeFn = async f => { calls++; return inner(f) }
  const r = await route(plain, { cacheDir: path.join(dir, 'cache'), probeFn })
  assert.equal(calls, 1)
  assert.equal(r.mode, 'direct-sw')
  assert.equal(r.remeasured, false)
})

test('量兩次得到的代理檔判定：既有的代理檔仍被沿用，不重新轉檔', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-reuse-'))
  const plain = fixture(dir, 'plain.mov')
  const cache = path.join(dir, 'cache')
  const probeFn = fakeProbe(1.0, 1.2)
  const a = await route(plain, { cacheDir: cache, probeFn })
  assert.equal(a.mode, 'proxy')
  assert.equal(a.proxy.reused, false)
  const b = await route(plain, { cacheDir: cache })
  assert.equal(b.decisionCached, true)
  assert.equal(b.mode, 'proxy')
  assert.equal(b.proxy.reused, true)
  assert.equal(b.playPath, a.playPath)
})

test('寬或高為 0 的代理檔紀錄視為無效，重新判斷', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-zero-'))
  const plain = fixture(dir, 'plain.mov')
  const cache = path.join(dir, 'cache')
  await route(plain, { cacheDir: cache })
  const name = fs.readdirSync(cache).find(n => n.endsWith('.decision.json'))
  const rec = JSON.parse(fs.readFileSync(path.join(cache, name), 'utf8'))
  rec.decision = 'proxy'
  rec.info.width = 0
  fs.writeFileSync(path.join(cache, name), JSON.stringify(rec))
  const r = await route(plain, { cacheDir: cache })
  assert.equal(r.decisionCached, false)
})
