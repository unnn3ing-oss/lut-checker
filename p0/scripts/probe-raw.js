#!/usr/bin/env node
'use strict'
// P0: which RAW files does LibRaw open, how fast, how much memory. Files never leave this machine.
// 只驗「可開啟＋速度」：黑位、線性、色彩未驗證，白位未由 raw-identify 回報，所以不記錄。
// 只記錄機型、尺寸、黑位與計時（不記序號、GPS、日期，也不記絕對路徑）。
const fs = require('fs'), path = require('path'), os = require('os')
const { run, measure, files, save } = require('./common')
const inputs = process.argv.slice(2)
if (!inputs.length) { console.error('用法：node probe-raw.js <RAW 檔或資料夾>…'); process.exit(1) }
// 有 p0/vendor/libraw/bin（build-libraw.sh 建置的快照版）就優先用它，否則用 PATH 上的 LibRaw
const VENDOR = path.join(__dirname, '..', 'vendor', 'libraw')
const TOOLS = ['raw-identify', 'dcraw_emu', 'simple_dcraw']
const pinned = TOOLS.every(t => fs.existsSync(path.join(VENDOR, 'bin', t)))
if (!pinned && TOOLS.some(t => fs.existsSync(path.join(VENDOR, 'bin', t)))) {
  console.error('p0/vendor/libraw/bin 不完整，請重新執行 scripts/build-libraw.sh'); process.exit(1)
}
const tool = t => pinned ? path.join(VENDOR, 'bin', t) : t
if (!pinned && run('raw-identify', []).error) { console.error('找不到 LibRaw 工具：請執行 scripts/build-libraw.sh，或 brew install libraw'); process.exit(1) }
const commitFile = path.join(VENDOR, 'libraw-commit.txt')
const libraw = {
  source: pinned ? 'pinned' : 'path',
  commit: pinned && fs.existsSync(commitFile) ? fs.readFileSync(commitFile, 'utf8').trim() : null,
  version: (() => { const r = run(tool('simple_dcraw'), []); return (/LibRaw (\S+)/.exec(`${r.stdout || ''}${r.stderr || ''}`) || [])[1] || null })(),
}
console.log(pinned
  ? `LibRaw：使用 p0/vendor/libraw 快照版（commit ${(libraw.commit || '未知').slice(0, 8)}，${libraw.version}）`
  : `LibRaw：使用 PATH 上的 LibRaw（${libraw.version}）`)
if (!pinned) console.log('注意：PATH 上的 LibRaw 可能是 Homebrew 正式版；正式版開不了 Nikon HE／HE*（見 README）。要測 HE 請先執行 scripts/build-libraw.sh。')
const COVERAGE = '可開啟＋速度'
const NOT_VERIFIED = ['黑位', '線性', '色彩']
const PERF_MP = 44                                          // 速度門檻只適用於 44 MP 以上（Canon R5 為 44.76 MP）
const LIMIT = { embeddedPreview: 0.2, halfSize: 1, fullSize: 4 }   // 秒，中位數需低於此值
const MAX_MB = 4096
const RUNS = 3
const STEPS = ['embeddedPreview', 'halfSize', 'fullSize']
const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const num = s => s == null ? null : Number(s)
const results = []
for (const file of files(inputs, /\.(arw|cr2|cr3|crw|nef|nrw|raf|orf|rw2|dng|3fr|iiq|pef|srw)$/i)) {
  const info = run(tool('raw-identify'), ['-v', file]).stdout || ''
  const pick = re => (re.exec(info) || [])[1]?.trim() || null
  const size = /^Image size:\s*(\d+)\s*x\s*(\d+)/m.exec(info)
  const megapixels = size ? Math.round(Number(size[1]) * Number(size[2]) / 1e4) / 100 : null
  const filter = pick(/^Filter pattern:\s*(.+)$/m)
  // X-Trans 的 pattern 為 6x6（長度 36），Bayer 為 2x2（長度 16）；RAF 一律視為 X-Trans
  const xtrans = /\.raf$/i.test(file) || (filter || '').replace(/\s/g, '').length > 16
  const unpack = (run(tool('raw-identify'), ['-u', file]).stdout || '').split('\n')[0].split('\t')[1] || null
  const entry = {
    ext: path.extname(file).slice(1).toUpperCase(), camera: pick(/^Camera:\s*(.+)$/m),
    size: size ? `${size[1]}x${size[2]}` : null, megapixels, unpack, xtrans,
    black: num(pick(/^black:\s*(\d+)/m)),
    cblack: pick(/^cblack\[0 \.\. 3\]:\s*(.+)$/m)?.split(/\s+/).map(Number) ?? null,
    cblackFrom6: pick(/^cblack\[6 \.\. \d+\]:\s*(.+)$/m)?.split(/\s+/).map(Number) ?? null,
    highlightLinearityLimit: num(pick(/^Highlight linearity limits:\s*(\d+)/m)),
    whiteLevel: '未量測', filter,
  }
  // work in a temp folder so nothing is written next to the original
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p0raw-'))
  const linkName = 'in' + path.extname(file)
  fs.symlinkSync(path.resolve(file), path.join(tmp, linkName))
  const outputs = () => fs.readdirSync(tmp).filter(n => n !== linkName)
  // 每次執行前先刪掉上一次的輸出，讓「有產出檔案」的檢查只看本次執行
  const clear = () => outputs().forEach(n => fs.rmSync(path.join(tmp, n), { force: true }))
  // 熱身一次不計入；之後連跑 3 次取中位數時間、最大記憶體；每次都要確實產出檔案
  const step = (cmd, args) => {
    clear()
    measure(cmd, args, { cwd: tmp })
    clear()
    const runs = Array.from({ length: RUNS }, () => {
      clear()
      const m = measure(cmd, args, { cwd: tmp })
      const made = outputs().some(n => fs.statSync(path.join(tmp, n)).size > 0)
      return { ...m, made }
    })
    clear()
    const peaks = runs.map(r => r.peakMB)
    return {
      ok: runs.every(r => r.ok && r.made && !/Cannot (open|unpack|decode)|Unsupported file|data error/i.test(r.stderr)),
      seconds: +median(runs.map(r => r.seconds)).toFixed(3),
      peakMB: peaks.every(p => p != null) ? Math.round(Math.max(...peaks)) : null,
      runs: RUNS,
    }
  }
  entry.embeddedPreview = step(tool('simple_dcraw'), ['-e', linkName])
  entry.halfSize = step(tool('dcraw_emu'), ['-h', '-4', '-T', '-w', linkName])
  entry.fullSize = step(tool('dcraw_emu'), ['-4', '-T', '-w', '-q', '3', linkName])
  // X-Trans 另測 1 趟 demosaic（-q 2）。尚未驗證：本機沒有 RAF 樣本，等拿到實拍 RAF 測過後才能採用此數字。
  if (xtrans) { entry.onePassFlag = '-q 2'; entry.onePassDemosaic = step(tool('dcraw_emu'), ['-4', '-T', '-w', '-q', '2', linkName]) }
  // dcraw_emu -timing 分段（開檔／解包／處理），只跑一次，解析數字，不保存原始輸出（含路徑）
  const r = run(tool('dcraw_emu'), ['-timing', '-4', '-T', '-w', '-q', '3', linkName], { cwd: tmp })
  const t = {}
  for (const m of `${r.stdout || ''}${r.stderr || ''}`.matchAll(/LibRaw::(open_file|unpack|dcraw_process)\(\):\s*([\d.]+)\s*msec/g)) t[m[1]] = +(Number(m[2]) / 1000).toFixed(4)
  entry.timingBreakdown = Object.keys(t).length ? { openSeconds: t.open_file ?? null, unpackSeconds: t.unpack ?? null, processSeconds: t.dcraw_process ?? null } : null
  fs.rmSync(tmp, { recursive: true, force: true })
  // 速度門檻：只有 44 MP 以上才套用；不足 44 MP 只記錄時間
  const stepsOk = STEPS.every(k => entry[k].ok)
  const perfGate = megapixels == null ? '未量到' : megapixels < PERF_MP ? '不適用' : STEPS.every(k => entry[k].seconds < LIMIT[k]) ? '通過' : '未通過'
  const peaks = STEPS.map(k => entry[k].peakMB)
  const peakMB = peaks.every(p => p != null) ? Math.max(...peaks) : null
  entry.perfGate = perfGate
  entry.peakMB = peakMB
  // 判定：任一步驟失敗 → FAIL；速度未通過或記憶體超過上限 → FAIL；記憶體或速度量不到 → 未量到（不是 PASS）
  const verdict = !stepsOk ? 'FAIL'
    : perfGate === '未通過' || (peakMB != null && peakMB > MAX_MB) ? 'FAIL'
    : peakMB == null || perfGate === '未量到' ? '未量到' : 'PASS'
  entry.verdict = verdict
  entry.pass = verdict === 'PASS'
  entry.coverage = COVERAGE
  entry.notVerified = NOT_VERIFIED
  results.push({ file: path.basename(file), ...entry })
  const t2 = s => s.ok ? s.seconds + 's' : '失敗'
  console.log(`${verdict}（僅涵蓋${COVERAGE}；${NOT_VERIFIED.join('、')}未驗證） ${path.basename(file)}  ${entry.camera || '無法辨識'}  ${megapixels ?? '?'} MP  內嵌 ${t2(entry.embeddedPreview)}／半尺寸 ${t2(entry.halfSize)}／全尺寸 ${t2(entry.fullSize)}／記憶體 ${peakMB ?? '未量到'} MB／速度門檻${perfGate}`)
}
if (!results.length) console.log('沒有找到 RAW 檔')
save('raw.json', { libraw, results })
