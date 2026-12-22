'use strict'
// 代理檔流程的測試：判斷與建檔分開、取消（SIGKILL 子行程並刪除暫存檔）、磁碟空間檢查、ffmpeg 的 ENOSPC 對應。
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const os = require('os')
const fs = require('fs')
const { spawnSync } = require('child_process')
const route = require('./route')

const FFMPEG = process.env.FFMPEG || 'ffmpeg', FFPROBE = process.env.FFPROBE || 'ffprobe'
const HAVE_FFMPEG = !spawnSync(FFMPEG, ['-version']).error && !spawnSync(FFPROBE, ['-version']).error

function fixture(dir, name, extra = ['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=1']) {
  const out = path.join(dir, name)
  const r = spawnSync(FFMPEG, ['-v', 'error', ...extra, '-c:v', 'libx264', '-pix_fmt', 'yuv422p', '-y', out])
  assert.equal(r.status, 0, 'fixture encode failed')
  return out
}
const fakeSlow = async () => ({
  ok: true, error: null, info: null, hw: null, sw: { ok: true, warning: false, frames: 10, expected: 10, speed: 1.0 },
})
// 用真實探測，但軟解速度固定為 1.0（低於門檻），強制走代理檔路徑
const probeAsSlow = async (f, o) => {
  const real = await route.probe(f, o)
  return real.ok ? { ...real, hw: null, sw: { ok: true, warning: false, frames: 10, expected: 10, speed: 1.0 } } : real
}

test('isNoSpace：ffmpeg 的磁碟已滿訊息對應到 ENOSPC', () => {
  assert.equal(route.isNoSpace('Error writing trailer: No space left on device'), true)
  assert.equal(route.isNoSpace('some other error'), false)
})

test('磁碟空間估計：與像素數成正比，並保留 1 GB', () => {
  const a = route.estimateProxyBytes(1000, 1920, 1080)
  const b = route.estimateProxyBytes(2000, 1920, 1080)
  assert.ok(a > 1024 ** 3)
  // 影格數加倍，增量等於原本的像素估計部分（扣掉保留空間）
  assert.ok(Math.abs((b - a) - (a - 1024 ** 3)) < 2)
})

test('freeBytes：路徑不存在時往上找到第一個存在的資料夾', () => {
  const free = route.freeBytes(path.join(os.tmpdir(), 'no-such-dir-' + Date.now(), 'a', 'b'))
  assert.equal(typeof free, 'number')
  assert.ok(free > 0)
})

test('判斷與建檔分開：judge 不轉檔，lookupProxy 只查快取，buildProxy 才轉檔', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-split-'))
  const plain = fixture(dir, 'plain.mov')
  const cache = path.join(dir, 'cache')
  const j = await route.judge(plain, { cacheDir: cache, probeFn: probeAsSlow })
  assert.equal(j.mode, 'proxy')
  assert.equal(route.lookupProxy(j), null)
  assert.equal(fs.existsSync(cache) ? fs.readdirSync(cache).filter(n => n.endsWith('.mov')).length : 0, 0)
  const b = await route.buildProxy(j, {})
  assert.equal(b.mode, 'proxy')
  assert.equal(b.proxy.frames, 10)
  const hit = route.lookupProxy(j)
  assert.equal(hit.path, b.playPath)
})

test('no-proxy 旗標：設定、查詢、清除', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-flag-'))
  const plain = fixture(dir, 'plain.mov')
  const j = await route.judge(plain, { cacheDir: path.join(dir, 'cache'), probeFn: probeAsSlow })
  assert.equal(route.hasNoProxy(j), false)
  route.setNoProxy(j)
  assert.equal(route.hasNoProxy(j), true)
  route.clearNoProxy(j)
  assert.equal(route.hasNoProxy(j), false)
})

test('取消：轉檔中 abort，子行程被終止、暫存檔刪除，結果為 cancelled', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-cancel-'))
  const big = fixture(dir, 'big.mov', ['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=8'])
  const cache = path.join(dir, 'cache')
  const ctl = new AbortController()
  const r = await route.route(big, {
    cacheDir: cache, probeFn: probeAsSlow, signal: ctl.signal,
    onProgress: e => { if (e.stage === 'encode' && e.frame > 0 && !ctl.signal.aborted) ctl.abort() },
  })
  assert.equal(r.mode, 'cancelled')
  assert.equal(r.playPath, null)
  const left = fs.existsSync(cache) ? fs.readdirSync(cache) : []
  assert.deepEqual(left.filter(n => n.endsWith('.mov') || n.includes('partial')), [], '沒有成品也沒有暫存檔')
})

test('取消在測速中：立即回傳 cancelled，不轉檔', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-cancel-judge-'))
  const plain = fixture(dir, 'plain.mov')
  const ctl = new AbortController()
  ctl.abort()
  const r = await route.route(plain, { cacheDir: path.join(dir, 'cache'), probeFn: probeAsSlow, signal: ctl.signal })
  assert.equal(r.mode, 'cancelled')
})

test('磁碟空間不足：轉檔前檢查，回傳 fallback 且代碼為 ENOSPC，不留暫存檔', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-nospace-'))
  const plain = fixture(dir, 'plain.mov')
  const cache = path.join(dir, 'cache')
  const j = await route.judge(plain, { cacheDir: cache, probeFn: probeAsSlow })
  const r = await route.buildProxy(j, { diskFreeFn: () => 1024 })
  assert.equal(r.mode, 'fallback')
  assert.equal(r.code, 'ENOSPC')
  assert.match(r.warning, /磁碟空間不足/)
  assert.ok(!r.warning.includes(dir))
  assert.deepEqual(fs.existsSync(cache) ? fs.readdirSync(cache).filter(n => n.includes('partial') || n.endsWith('.mov')) : [], [])
})

test('buildProxy 取消後 promise 在子行程結束、暫存檔刪除之後才完成', { skip: !HAVE_FFMPEG }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-cancel-order-'))
  const big = fixture(dir, 'big.mov', ['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=8'])
  const cache = path.join(dir, 'cache')
  const j = await route.judge(big, { cacheDir: cache, probeFn: probeAsSlow })
  const ctl = new AbortController()
  const p = route.buildProxy(j, { signal: ctl.signal, onProgress: e => { if (e.stage === 'encode' && e.frame > 0) ctl.abort() } })
  const r = await p
  assert.equal(r.mode, 'cancelled')
  const left = fs.existsSync(cache) ? fs.readdirSync(cache).filter(n => n.includes('partial') || n.endsWith('.mov')) : []
  assert.deepEqual(left, [])
})
