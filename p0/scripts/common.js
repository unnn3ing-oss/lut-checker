'use strict'
const { spawnSync } = require('child_process')
const fs = require('fs'), path = require('path'), os = require('os')
const RESULTS = path.join(__dirname, '..', 'results')
function run(cmd, args, opt = {}) { return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26, ...opt }) }
function need(cmd, hint) { if (run(cmd, ['-version']).error) { console.error(`找不到 ${cmd}：${hint}`); process.exit(1) } }
// Wall time (s), CPU time (user+sys, s), peak memory (MB) and output of one command, using the system time tool.
// peakMB and cpuSeconds are null when the time tool is missing, so callers must not treat null as a number.
function measure(cmd, args, opt = {}) {
  const mac = os.platform() === 'darwin'
  const timed = fs.existsSync('/usr/bin/time')
  const t0 = process.hrtime.bigint()
  const r = timed ? run('/usr/bin/time', [mac ? '-l' : '-v', cmd, ...args], opt) : run(cmd, args, opt)
  const seconds = Number(process.hrtime.bigint() - t0) / 1e9
  const err = r.stderr || ''
  const mem = mac ? /(\d+)\s+maximum resident set size/.exec(err) : /Maximum resident set size \(kbytes\): (\d+)/.exec(err)
  const user = mac ? /([\d.]+)\s+user\b/.exec(err) : /User time \(seconds\): ([\d.]+)/.exec(err)
  const sys = mac ? /([\d.]+)\s+sys\b/.exec(err) : /System time \(seconds\): ([\d.]+)/.exec(err)
  // stderr 只留程式本身的輸出：time 的報告（含指令列，會誤觸「error」等字眼）在最後，切掉
  const report = mac ? /^\s+[\d.]+ real\s/m : /^\tCommand being timed:/m
  return {
    ok: r.status === 0, seconds,
    peakMB: timed && mem ? Number(mem[1]) / (mac ? 1048576 : 1024) : null,
    cpuSeconds: timed && user && sys ? Number(user[1]) + Number(sys[1]) : null,
    stdout: r.stdout || '', stderr: err.split(report)[0],
  }
}
function files(args, extensions) {
  const out = []
  const walk = p => {
    if (fs.statSync(p).isDirectory()) fs.readdirSync(p).filter(n => !n.startsWith('.')).forEach(n => walk(path.join(p, n)))
    else if (extensions.test(p)) out.push(p)
  }
  args.forEach(walk)
  return out
}
function save(name, data) {
  fs.mkdirSync(RESULTS, { recursive: true })
  const file = path.join(RESULTS, name)
  fs.writeFileSync(file, JSON.stringify(data, null, 2))
  console.log('\n結果：' + file)
}
module.exports = { run, need, measure, files, save }
