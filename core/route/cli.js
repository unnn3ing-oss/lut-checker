#!/usr/bin/env node
'use strict'
// 用法：node core/route/cli.js [--fresh] <影片檔或資料夾>…
// --fresh：略過判斷紀錄，重新測速（結果仍會寫入紀錄）。
// 環境變數：ROUTE_FORCE=proxy 強制走代理檔路徑（測試用，不讀也不寫判斷紀錄）；FFMPEG／FFPROBE 指定執行檔。
// 結果寫入 core/results/route.json，不含絕對路徑。代理檔實際位置只印在終端機。
const fs = require('fs'), path = require('path')
const { spawnSync } = require('child_process')
const { route, defaultCacheDir, cleanLeftovers, HW_MIN_SPEED, SW_MIN_SPEED } = require('./route')
// 中斷時結束子行程並刪除轉檔暫存檔（不留下 partial 檔）
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(sig, () => { require('./route').shutdown(); process.exit(code) })
}

const RESULTS = path.join(__dirname, '..', 'results')
const EXT = /\.(mp4|mov|mxf|mkv|webm|m4v|avi|mts|m2ts)$/i
const fresh = process.argv.includes('--fresh')
const inputs = process.argv.slice(2).filter(a => a !== '--fresh')
if (!inputs.length) { console.error('用法：node route/cli.js [--fresh] <影片檔或資料夾>…'); process.exit(1) }
const force = process.env.ROUTE_FORCE || null

// 資料夾遞迴展開，只收影片副檔名；單一檔案則照收（用來測試非影片與損壞檔）
function expand(args) {
  const out = []
  const walk = p => {
    if (fs.statSync(p).isDirectory()) fs.readdirSync(p).filter(n => !n.startsWith('.')).forEach(n => walk(path.join(p, n)))
    else if (EXT.test(p)) out.push(p)
  }
  args.forEach(a => {
    // 不存在的路徑照收，交給 route 回報「找不到檔案」，不中斷其他檔案
    let dir = false
    try { dir = fs.statSync(a).isDirectory() } catch { dir = false }
    if (dir) walk(a)
    else out.push(a)
  })
  return out
}

const ffmpegVersion = () => {
  const r = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-version'], { encoding: 'utf8' })
  return (r.stdout || '').split('\n')[0] || null
}

async function main() {
  // 清掉中斷執行留下超過 24 小時的暫存檔（只動快取資料夾內的 *.partial.mov 與 *.json.tmp）
  cleanLeftovers(defaultCacheDir())
  const files = expand(inputs)
  const results = []
  for (const file of files) {
    const name = path.basename(file)
    const show = process.stderr.isTTY
    let r
    try {
      r = await route(file, { force, fresh, onProgress: e => { if (show && e.stage === 'encode') process.stderr.write(`  轉檔中 ${name}：${e.frame}/${e.expected}\r`) } })
    } catch (e) {
      // 單一檔案的意外錯誤只記錄代碼，不中斷其他檔案
      const code = /^E[A-Z]+$/.test(e && e.code) ? e.code : 'UNKNOWN'
      r = { mode: 'unsupported', playPath: null, source: null, proxy: null, speeds: { hw: null, sw: null }, seconds: 0, decodeWarning: false, decisionCached: false, reason: `內部錯誤（${code}）` }
    }
    const sp = r.speeds
    // 量兩次時一併列出兩次的結果（硬解 / 軟解）
    const twice = r.runs ? `（兩次 硬 ${r.runs.map(x => x.hw ?? '—').join('/')} 軟 ${r.runs.map(x => x.sw ?? '—').join('/')}）` : ''
    const spText = `硬解 ${sp.hw ?? '—'}x / 軟解 ${sp.sw ?? '—'}x${twice}`
    const proxyText = r.proxy ? `${r.proxy.path}${r.proxy.reused ? '（沿用快取）' : ''}` : '—'
    const mode = { 'direct-hw': '直接播放（硬解）', 'direct-sw': '直接播放（軟解）', proxy: '代理檔', fallback: '退回原檔', unsupported: '不支援', cancelled: '已取消' }[r.mode]
    const tag = (r.decisionCached ? '  沿用判斷' : '') + (r.remeasured ? '  量兩次' : '')
    console.log(`${name}  ${mode}${tag}  ${r.reason}  ${spText}  耗時 ${r.seconds}s  代理檔：${proxyText}`)
    if (r.decodeWarning) console.log('  ⚠ 解碼時有警告輸出（影格數正確，檔案可能有損壞）')
    if (r.warning) console.log(`  ⚠ ${r.warning}`)
    results.push({
      file: name,
      mode: r.mode,
      reason: r.reason,
      speeds: sp,
      seconds: r.seconds,
      source: r.source,
      proxy: r.proxy ? { file: path.basename(r.proxy.path), width: r.proxy.width, height: r.proxy.height, frames: r.proxy.frames, decodePath: r.proxy.decodePath, reused: r.proxy.reused } : null,
      decodeWarning: !!r.decodeWarning,
      decisionCached: !!r.decisionCached,
      remeasured: !!r.remeasured,
      runs: r.runs || null,
      warning: r.warning || null,
    })
  }
  if (!results.length) console.log('沒有找到影片檔')
  fs.mkdirSync(RESULTS, { recursive: true })
  fs.writeFileSync(path.join(RESULTS, 'route.json'), JSON.stringify({
    ffmpeg: ffmpegVersion(),
    thresholds: { hwMinSpeed: HW_MIN_SPEED, swMinSpeed: SW_MIN_SPEED },
    force,
    results,
  }, null, 2))
  console.log('\n結果：' + path.join(RESULTS, 'route.json'))
}

main().catch(e => { console.error('錯誤：' + e.message); process.exit(1) })
