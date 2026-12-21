'use strict'
// Generates the P0 test clips with ffmpeg. They are test signals only; nothing here is redistributed.
// Required by the renderer for chart() and the clip lists; the generator only runs when this file is the entry point.
const { spawnSync } = require('child_process')
const fs = require('fs'), path = require('path')
const { MEDIA, FFMPEG, ffmpegVersion } = require('./common')

// 1920x1080 yuv422p10le: top half luma ramp over the full narrow range, bottom half colour blocks.
function chart(w, h) {
  const y = new Uint16Array(w * h), cb = new Uint16Array((w / 2) * h), cr = new Uint16Array((w / 2) * h)
  const blocks = [[64, 512, 512], [502, 512, 512], [940, 512, 512], [250, 409, 960], [691, 167, 105], [127, 960, 471], [754, 615, 212], [439, 521, 640]]
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    let v
    if (j < h / 2) v = [Math.round(64 + 876 * i / (w - 1)), 512, 512]
    else v = blocks[Math.floor(i * blocks.length / w)]
    y[j * w + i] = v[0]
    if (!(i & 1)) { cb[j * w / 2 + i / 2] = v[1]; cr[j * w / 2 + i / 2] = v[2] }
  }
  return Buffer.concat([y, cb, cr].map(a => Buffer.from(a.buffer)))
}
const TAGS = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv']
const RAMP = {
  'ramp_h264_422_lossless.mov': ['-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv422p10le'],
  'ramp_h264_422.mov': ['-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv422p10le', '-profile:v', 'high422'],
  'ramp_hevc_422.mov': ['-c:v', 'libx265', '-crf', '10', '-pix_fmt', 'yuv422p10le', '-tag:v', 'hvc1', '-x265-params', 'log-level=error'],
  'ramp_prores_hq.mov': ['-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le'],
}
// 4K 24p playback clips with grain so the bitrate is closer to camera footage.
const PLAY = {
  'play4k_h264_422.mov': ['-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '200M', '-g', '1', '-pix_fmt', 'yuv422p10le', '-profile:v', 'high422'],
  'play4k_hevc_422.mov': ['-c:v', 'libx265', '-preset', 'ultrafast', '-b:v', '100M', '-pix_fmt', 'yuv422p10le', '-tag:v', 'hvc1', '-x265-params', 'log-level=error'],
}
const RAMP_CLIPS = Object.keys(RAMP), PLAY_CLIPS = Object.keys(PLAY)

// Returns the number of clips that failed; a failed output file is deleted.
function generate(seconds) {
  fs.mkdirSync(MEDIA, { recursive: true })
  let failed = 0
  const report = (name, status) => {
    const out = path.join(MEDIA, name)
    if (status === 0) return console.log('ok    ', name)
    failed++
    fs.rmSync(out, { force: true })
    console.log('FAILED', name)
  }
  const one = chart(1920, 1080)
  for (const [name, enc] of Object.entries(RAMP)) {
    // The raw input carries the same tags as the output. Untagged input is treated as BT.601, so ffmpeg would
    // convert the colour blocks to BT.709 before encoding and the lossless clip would not match the source planes.
    const r = spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv422p10le', '-s', '1920x1080', '-r', '24', ...TAGS, '-i', '-',
      ...enc, ...TAGS, path.join(MEDIA, name)], { input: Buffer.concat([one, one]), stdio: ['pipe', 'inherit', 'inherit'] })
    report(name, r.status)
  }
  for (const [name, enc] of Object.entries(PLAY)) {
    const r = spawnSync(FFMPEG, ['-v', 'error', '-stats', '-y', '-f', 'lavfi', '-i', `testsrc2=s=3840x2160:r=24:d=${seconds}`,
      '-vf', 'format=yuv422p10le,noise=alls=6:allf=t', ...enc, ...TAGS, path.join(MEDIA, name)], { stdio: 'inherit' })
    report(name, r.status)
  }
  return failed
}

module.exports = { chart, RAMP_CLIPS, PLAY_CLIPS }

if (require.main === module) {
  try { console.log(ffmpegVersion()) } catch (e) { console.error(e.message); process.exit(1) }
  const failed = generate(Number(process.argv[2] || 60))
  if (failed) console.error(`${failed} 個片段產生失敗`)
  process.exit(failed ? 1 : 0)
}
