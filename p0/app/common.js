'use strict'
const path = require('path'), os = require('os')
const REPO = path.join(__dirname, '..', '..')
const MEDIA = path.join(__dirname, '..', 'media')
const RESULTS = path.join(__dirname, '..', 'results')
const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const FFPROBE = process.env.FFPROBE || 'ffprobe'
// FFmpeg 6.1 failed to decode H.264 10-bit 4:2:2 in P0 preparation; require 7 or newer.
function ffmpegVersion() {
  const r = require('child_process').spawnSync(FFMPEG, ['-version'], { encoding: 'utf8' })
  const m = /ffmpeg version n?(\d+)\.(\d+)/.exec(r.stdout || '')
  if (!m || Number(m[1]) < 7) throw Error('需要 FFmpeg 7 以上（brew install ffmpeg），目前：' + ((r.stdout || '').split('\n')[0] || '找不到 ffmpeg'))
  return r.stdout.split('\n')[0]
}
const frameBytes = (w, h) => w * h * 4 // yuv422p10le: Y w*h*2 + Cb w*h + Cr w*h
// Hardware mode keeps frames on the GPU and downloads them with hwdownload. If the decoder falls back to software,
// hwdownload rejects the frames and ffmpeg exits non-zero, so a software result is never reported as hardware.
const decodeArgs = (file, hw) => ['-v', 'error', ...(hw ? ['-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld'] : []), '-i', file,
  '-map', '0:v:0', ...(hw ? ['-vf', 'hwdownload,format=p210le,format=yuv422p10le'] : []), '-f', 'rawvideo', '-pix_fmt', 'yuv422p10le', '-']
// Splits a byte stream into fixed-size frames.
function framer(size, onFrame) {
  let buf = new Uint8Array(size), used = 0
  return chunk => {
    let at = 0
    while (at < chunk.length) {
      const n = Math.min(size - used, chunk.length - at)
      buf.set(chunk.subarray(at, at + n), used); used += n; at += n
      if (used === size) { onFrame(buf); buf = new Uint8Array(size); used = 0 }
    }
  }
}
// Results must not carry the checkout path or the user's home folder.
function scrub(text) {
  const home = os.homedir()
  const noRepo = text.split(REPO).join('<REPO>')
  return home ? noRepo.split(home).join('<HOME>') : noRepo
}
module.exports = { ffmpegVersion, MEDIA, RESULTS, REPO, FFMPEG, FFPROBE, frameBytes, decodeArgs, framer, scrub }
