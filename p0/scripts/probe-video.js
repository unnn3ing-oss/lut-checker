#!/usr/bin/env node
'use strict'
// P0: stream properties and decode benchmark (software, and VideoToolbox on macOS). Files never leave this machine.
// 這是解碼速度基準（只解前 10 秒），不是即時播放的證明。
// 硬解：FFmpeg 失敗時可能無聲退回軟解，所以 ok 不保證真的用硬體；macOS 上 VideoToolbox 對 HEVC 也可能用 Apple 的軟體解碼器。
// 因此另記 CPU 時間（user+sys）當對照：硬解時 CPU 時間應明顯低於軟解。
const path = require('path'), os = require('os')
const { run, need, measure, files, save } = require('./common')
const FFMPEG = process.env.FFMPEG || 'ffmpeg', FFPROBE = process.env.FFPROBE || 'ffprobe'
const inputs = process.argv.slice(2)
if (!inputs.length) { console.error('用法：node probe-video.js <影片檔或資料夾>…'); process.exit(1) }
need(FFMPEG, 'brew install ffmpeg'); need(FFPROBE, 'brew install ffmpeg')
const version = run(FFMPEG, ['-version']).stdout.split('\n')[0]
if (!(Number((/version n?(\d+)/.exec(version) || [])[1]) >= 7)) { console.error('需要 FFmpeg 7 以上，目前：' + version); process.exit(1) }
const SECONDS = 10
const MIN_SPEED = 1.5 // 解碼速度須達影格率的 1.5 倍
// hwdownload 輸出格式（名稱見 ffmpeg -pix_fmts）：依色度取樣與位元深度對應；沒有對應就不做硬解測試
const HW_FORMAT = { 420: { 8: 'nv12', 10: 'p010le', 12: 'p012le' }, 422: { 8: 'nv16', 10: 'p210le', 12: 'p212le' }, 444: { 8: 'nv24', 10: 'p410le', 12: 'p412le' } }
const hwFormat = pix => {
  const m = /^yuv(420|422|444)p(\d*)/.exec(pix || '')
  return m ? HW_FORMAT[m[1]][m[2] ? Number(m[2]) : 8] || null : null
}
// 影格率：先用 avg_frame_rate（實際平均），不可用才退回 r_frame_rate
const rate = r => { const [a, b] = (r || '').split('/').map(Number); return b ? a / b : NaN }
// ffprobe 對 MPEG-TS 會把 stream 印兩次：只取第一次出現的值
const probe = (file, entries) => {
  const out = {}
  run(FFPROBE, ['-v', 'error', ...entries, '-of', 'default=noprint_wrappers=1', file]).stdout.split('\n').forEach(line => {
    const i = line.indexOf('=')
    if (i > 0 && !((line.slice(0, i)) in out)) out[line.slice(0, i)] = line.slice(i + 1).trim()
  })
  return out
}
const results = []
for (const file of files(inputs, /\.(mp4|mov|mxf|mkv|webm|m4v|avi|mts|m2ts|braw|r3d|crm|nev)$/i)) {
  const s = probe(file, ['-select_streams', 'v:0', '-show_entries',
    'stream=codec_name,profile,width,height,pix_fmt,avg_frame_rate,r_frame_rate,color_range,color_space,color_transfer,color_primaries'])
  const fps = rate(s.avg_frame_rate) || rate(s.r_frame_rate)
  if (!s.pix_fmt || !(fps > 0)) { results.push({ file: path.basename(file), pass: false, error: 'FFmpeg 無法讀取' }); console.log('FAIL', path.basename(file), 'FFmpeg 無法讀取'); continue }
  // 預期影格數：前 10 秒的 packet 數（視訊一個 packet 一張影格）；不依賴 frame rate 的 metadata，MPEG-TS 也較可靠
  // 旋轉的片子 csv 輸出會帶尾隨逗號（"72,"），用 parseInt 取數字
  const expected = parseInt(run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-read_intervals', '%+' + SECONDS,
    '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file]).stdout, 10) || 0
  const bench = extra => {
    const m = measure(FFMPEG, ['-v', 'error', '-nostats', '-progress', 'pipe:1', ...extra.pre, '-t', String(SECONDS), '-i', file,
      '-map', '0:v:0', ...extra.post, '-fps_mode', 'passthrough', '-f', 'null', '-'])
    // 實際解出的影格：progress 輸出裡最後一個 frame= 值（不記錄 stderr 原文，避免含路徑）
    const counts = [...m.stdout.matchAll(/^frame=(\d+)/gm)]
    const frames = counts.length ? Number(counts[counts.length - 1][1]) : 0
    const decodeErrors = /error|invalid|corrupt|failed/i.test(m.stderr)
    // stderr 有輸出即列為警告（只記布林值，不存文字，避免含路徑）
    const stderrWarning = m.stderr.trim().length > 0
    const ok = expected > 0 && m.ok && !decodeErrors && frames >= 0.9 * expected
    return { ok, frames, expected, decodeErrors, stderrWarning, seconds: +m.seconds.toFixed(3), cpuSeconds: m.cpuSeconds === null ? null : +m.cpuSeconds.toFixed(3),
      speed: +(frames / m.seconds / fps).toFixed(2) }
  }
  const entry = { file: path.basename(file), ...s, fps: +fps.toFixed(3), software: bench({ pre: [], post: [] }) }
  if (os.platform() === 'darwin') {
    const hw = hwFormat(s.pix_fmt)
    entry.videotoolbox = hw
      ? bench({ pre: ['-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld'], post: ['-vf', 'hwdownload,format=' + hw] })
      : { ok: null, reason: '無對應的 hwdownload 格式' }
  }
  // 速度門檻：只取成功路徑中最快者；硬解失敗不讓片段失敗（軟解通過即可），門檻未達才 FAIL
  const speeds = [entry.software, entry.videotoolbox].filter(b => b && b.ok).map(b => b.speed)
  const best = speeds.length ? Math.max(...speeds) : 0
  entry.pass = best >= MIN_SPEED
  entry.minSpeed = MIN_SPEED
  results.push(entry)
  // hw: a failed hardware run is reported as 硬解不支援或失敗 before the decodeErrors check (wording only, no verdict change)
  const sp = (b, hw = false) => !b ? '—' : b.ok ? `${b.speed}x（${b.frames}/${b.expected} 幀，CPU ${b.cpuSeconds ?? '未量到'} s）` : hw ? (b.reason || '硬解不支援或失敗') : b.decodeErrors ? '解碼錯誤' : b.reason || '失敗'
  entry.warning = [entry.software, entry.videotoolbox].some(b => b && b.stderrWarning)
  const warn = entry.warning ? '  ⚠ FFmpeg 有 stderr 輸出（已記為警告，文字未存）' : ''
  console.log(`${entry.pass ? 'PASS' : 'FAIL'} ${entry.file}  ${s.codec_name} ${s.pix_fmt} ${s.width}x${s.height} ${entry.fps}p  軟解 ${sp(entry.software)}  硬解 ${sp(entry.videotoolbox, true)}${warn}`)
}
if (!results.length) console.log('沒有找到影片檔')
save('video.json', { ffmpeg: version, benchmark: `只量解碼速度（前 ${SECONDS} 秒），門檻 ${MIN_SPEED}x 影格率，不代表即時播放`, results })
