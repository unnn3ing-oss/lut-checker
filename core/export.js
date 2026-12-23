'use strict'
// 照片匯出：sRGB ICC（程式產生，不複製任何廠商描述檔）、16-bit TIFF、JPEG（ffmpeg mjpeg + 注入 ICC）。
// 輸入是調色後的 16-bit RGB 列（已是顯示編碼的 sRGB）。長邊縮小時用面積平均（box filter）；8-bit 量化時使用有序抖動（Bayer 8×8）。
// 不寫入任何 EXIF／GPS：JPEG 由 ffmpeg 產生（不含 EXIF），TIFF 只寫必要的標籤與 ICC。

const fs = require('fs')
const { spawn } = require('child_process')

// sRGB ICC：與 Hald 圖共用 core/color/icc.js
const { srgbIccProfile } = require('./color/icc')
const buildSrgbIcc = srgbIccProfile

// ---------- JPEG：注入 ICC（APP2，ICC_PROFILE） ----------
function injectIccJpeg(jpg, icc) {
  if (jpg[0] !== 0xff || jpg[1] !== 0xd8) throw new Error('不是 JPEG 檔案')
  let at = 2
  // 插在 JFIF（APP0）之後；JFIF 規定要在最前面
  if (jpg[2] === 0xff && jpg[3] === 0xe0) at = 4 + jpg.readUInt16BE(4)
  const payload = Buffer.concat([Buffer.from('ICC_PROFILE\0'), Buffer.from([1, 1]), icc])
  if (payload.length + 2 > 65535) throw new Error('ICC 描述檔過大')
  const seg = Buffer.alloc(4); seg[0] = 0xff; seg[1] = 0xe2; seg.writeUInt16BE(payload.length + 2, 2)
  return Buffer.concat([jpg.subarray(0, at), seg, payload, jpg.subarray(at)])
}

// ---------- TIFF 16-bit RGB（未壓縮，單一長條，大端） ----------
function tiffHead(w, h, icc) {
  // 標籤依編號遞增排列（TIFF 規定）
  const N = 14
  const ifdOff = 8
  const ifdEnd = ifdOff + 2 + N * 12 + 4
  const bpsOff = ifdEnd                 // BitsPerSample：3 × SHORT（6 bytes）
  const resOff = bpsOff + 6             // XResolution / YResolution：各一個 RATIONAL（8 bytes）
  const iccOff = resOff + 16
  const dataOff = iccOff + icc.length + ((icc.length % 2) ? 1 : 0)
  const b = Buffer.alloc(dataOff)
  b.write('MM', 0, 'latin1'); b.writeUInt16BE(42, 2); b.writeUInt32BE(ifdOff, 4)
  b.writeUInt16BE(N, ifdOff)
  const entry = (i, tag, type, count, value) => {
    const e = ifdOff + 2 + i * 12
    b.writeUInt16BE(tag, e); b.writeUInt16BE(type, e + 2); b.writeUInt32BE(count, e + 4)
    // 值放得下（單一 SHORT）時左對齊寫入；否則這個欄位是偏移量（32-bit）
    if (type === 3 && count === 1) b.writeUInt16BE(value, e + 8)
    else b.writeUInt32BE(value, e + 8)
  }
  entry(0, 256, 4, 1, w)                  // ImageWidth
  entry(1, 257, 4, 1, h)                  // ImageLength
  entry(2, 258, 3, 3, bpsOff)             // BitsPerSample
  entry(3, 259, 3, 1, 1)                  // Compression：無
  entry(4, 262, 3, 1, 2)                  // Photometric：RGB
  entry(5, 273, 4, 1, dataOff)            // StripOffsets
  entry(6, 277, 3, 1, 3)                  // SamplesPerPixel
  entry(7, 278, 4, 1, h)                  // RowsPerStrip
  entry(8, 279, 4, 1, w * h * 6)          // StripByteCounts
  entry(9, 282, 5, 1, resOff)             // XResolution（RATIONAL）
  entry(10, 283, 5, 1, resOff + 8)        // YResolution（RATIONAL）
  entry(11, 284, 3, 1, 1)                 // PlanarConfiguration：chunky（RGBRGB）
  entry(12, 296, 3, 1, 2)                 // ResolutionUnit：英吋
  entry(13, 34675, 7, icc.length, iccOff) // InterColorProfile（ICC）
  b.writeUInt32BE(0, ifdOff + 2 + N * 12)
  b.writeUInt16BE(16, bpsOff); b.writeUInt16BE(16, bpsOff + 2); b.writeUInt16BE(16, bpsOff + 4)
  b.writeUInt32BE(72, resOff); b.writeUInt32BE(1, resOff + 4)         // 72 dpi
  b.writeUInt32BE(72, resOff + 8); b.writeUInt32BE(1, resOff + 12)
  icc.copy(b, iccOff)
  return b
}

// ---------- 匯出器 ----------
const BAYER = (() => {
  const m = [0, 48, 12, 60, 3, 51, 15, 63, 32, 16, 44, 28, 35, 19, 47, 31, 8, 56, 4, 52, 11, 59, 7, 55, 40, 24, 36, 20, 43, 27, 39, 23, 2, 50, 14, 62, 1, 49, 13, 61, 34, 18, 46, 30, 33, 17, 45, 29, 10, 58, 6, 54, 9, 57, 5, 53, 42, 26, 38, 22, 41, 25, 37, 21]
  return Float32Array.from(m, v => (v + 0.5) / 64)
})()

function qscaleOf(quality) {
  // ffmpeg mjpeg 的 -q:v（1 最好，31 最差）。>95 → 1；90–95 → 2；90 以下線性變粗，60 時為 31（近似，不等於 libjpeg 的品質值）
  if (quality > 95) return 1
  if (quality >= 90) return 2
  return Math.min(31, Math.max(2, Math.round(2 + (90 - quality) * 29 / 30)))
}

class Exporter {
  // format: 'jpeg' | 'tiff16'；srcW/srcH 為來源（調色後）尺寸；dstW/dstH 為輸出尺寸；tmpPath 為暫存檔（呼叫端負責改名）
  constructor({ format, quality = 92, srcW, srcH, dstW, dstH, tmpPath, ffmpeg = 'ffmpeg' }) {
    if (format !== 'jpeg' && format !== 'tiff16') throw new Error('未知的輸出格式')
    if (format === 'jpeg' && !(Number.isInteger(quality) && quality >= 60 && quality <= 100)) throw new Error('JPEG 品質必須是 60–100')
    Object.assign(this, { format, quality, srcW, srcH, dstW, dstH, tmpPath, ffmpeg, icc: buildSrgbIcc(), nextY: 0, done: false, ff: null, fd: null, ffErr: '' })
    this.identity = dstW === srcW && dstH === srcH
    if (!this.identity) {
      this.sx = srcW / dstW; this.sy = srcH / dstH
      this.acc = new Float32Array(dstW * dstH * 3)
      this.wsum = new Float32Array(dstW * dstH)
      this.xs = this._weights(srcW, this.sx, dstW)
    }
  }

  // 每個來源像素（或列）落在一或兩個目標格中的面積權重
  _weights(n, s, dn) {
    const i0 = new Int32Array(n), w0 = new Float32Array(n), i1 = new Int32Array(n), w1 = new Float32Array(n)
    for (let x = 0; x < n; x++) {
      const a = x, b = x + 1
      const o0 = Math.min(dn - 1, Math.floor(a / s))
      const o1 = Math.min(dn - 1, o0 + 1)
      i0[x] = o0; w0[x] = Math.max(0, Math.min(b, (o0 + 1) * s) - Math.max(a, o0 * s)) / s
      i1[x] = o1; w1[x] = o1 === o0 ? 0 : Math.max(0, Math.min(b, (o1 + 1) * s) - Math.max(a, o1 * s)) / s
    }
    return { i0, w0, i1, w1 }
  }

  async open() {
    if (this.format === 'tiff16') {
      this.fd = fs.openSync(this.tmpPath, 'w')
      const head = tiffHead(this.dstW, this.dstH, this.icc)
      fs.writeSync(this.fd, head)
      return this
    }
    const q = qscaleOf(this.quality)
    this.ff = spawn(this.ffmpeg, ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${this.dstW}x${this.dstH}`, '-i', 'pipe:0',
      '-frames:v', '1', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj444p', '-qmin', '1', '-qmax', '31', '-q:v', String(q), '-f', 'mjpeg', this.tmpPath], { stdio: ['pipe', 'ignore', 'pipe'] })
    this.ff.stderr.on('data', d => { this.ffErr += d.toString() })
    this.ff.stdin.on('error', e => { this.ffErr += ' ' + e.message })
    this.ffDone = new Promise(resolve => { this.ff.on('error', e => resolve({ code: -1, err: e })); this.ff.on('close', code => resolve({ code })) })
    return this
  }

  _write8(bytes) {
    return new Promise((resolve, reject) => {
      if (!this.ff || !this.ff.stdin.writable) return reject(new Error('JPEG 編碼器已停止'))
      if (this.ff.stdin.write(bytes)) return resolve()
      this.ff.stdin.once('drain', resolve)
    })
  }

  // 把 n 列 16-bit 值（已是 0–65535）量化成輸出格式的 bytes（8-bit 使用抖動）
  _quantise(vals, y0, rows, width) {
    if (this.format === 'tiff16') {
      const out = Buffer.alloc(rows * width * 3 * 2)
      for (let i = 0; i < vals.length; i++) out.writeUInt16BE(Math.min(65535, Math.max(0, Math.round(vals[i]))), i * 2)
      return out
    }
    const out = Buffer.alloc(rows * width * 3)
    for (let r = 0; r < rows; r++) {
      const y = y0 + r
      for (let x = 0; x < width; x++) {
        const t = BAYER[((y & 7) << 3) | (x & 7)]
        const p = (r * width + x) * 3
        for (let c = 0; c < 3; c++) {
          const v = Math.floor(vals[p + c] / 65535 * 255 + t)
          out[p + c] = v < 0 ? 0 : v > 255 ? 255 : v
        }
      }
    }
    return out
  }

  async _emit(vals, y0, rows, width) {
    const bytes = this._quantise(vals, y0, rows, width)
    if (this.format === 'tiff16') fs.writeSync(this.fd, bytes)
    else await this._write8(bytes)
  }

  // 依序送入來源列（u16：rows × srcW × 3）。y0 必須等於目前已送入的列數。
  async pushRows(u16, y0, rows) {
    if (this.done) throw new Error('匯出已結束')
    if (y0 !== this.nextY) throw new Error('列順序錯誤')
    if (u16.length !== rows * this.srcW * 3) throw new Error('列資料長度錯誤')
    this.nextY += rows
    if (this.identity) return this._emit(u16, y0, rows, this.srcW)
    // 面積平均：累加到目標格
    const W = this.dstW, { i0, w0, i1, w1 } = this.xs
    const sy = this.sy
    for (let r = 0; r < rows; r++) {
      const sYrow = y0 + r
      const a = sYrow, b = sYrow + 1
      const j0 = Math.min(this.dstH - 1, Math.floor(a / sy)), j1 = Math.min(this.dstH - 1, j0 + 1)
      const wy0 = Math.max(0, Math.min(b, (j0 + 1) * sy) - Math.max(a, j0 * sy)) / sy
      const wy1 = j1 === j0 ? 0 : Math.max(0, Math.min(b, (j1 + 1) * sy) - Math.max(a, j1 * sy)) / sy
      const base = r * this.srcW * 3
      for (let x = 0; x < this.srcW; x++) {
        const p = base + x * 3
        const v0 = u16[p] / 65535, v1 = u16[p + 1] / 65535, v2 = u16[p + 2] / 65535
        const xa = i0[x], xb = i1[x], wxa = w0[x], wxb = w1[x]
        for (let k = 0; k < 4; k++) {
          const oy = k < 2 ? j0 : j1, wy = k < 2 ? wy0 : wy1
          const ox = (k & 1) ? xb : xa, wx = (k & 1) ? wxb : wxa
          const w = wx * wy
          if (w === 0) continue
          const cell = oy * W + ox
          this.wsum[cell] += w
          const q = cell * 3
          this.acc[q] += v0 * w; this.acc[q + 1] += v1 * w; this.acc[q + 2] += v2 * w
        }
      }
    }
  }

  // 全部列送入後呼叫：長邊縮小時輸出累加結果；JPEG 等待編碼完成並注入 ICC
  async finish() {
    if (this.done) throw new Error('匯出已結束')
    if (this.nextY !== this.srcH) throw new Error('來源列不完整')
    if (!this.identity) {
      const row = this.dstW * 3
      const chunk = 64
      for (let y0 = 0; y0 < this.dstH; y0 += chunk) {
        const n = Math.min(chunk, this.dstH - y0)
        const outVals = new Float32Array(n * row)
        for (let r = 0; r < n; r++) {
          for (let x = 0; x < this.dstW; x++) {
            const cell = (y0 + r) * this.dstW + x
            const ws = this.wsum[cell] || 1
            for (let c = 0; c < 3; c++) outVals[r * row + x * 3 + c] = this.acc[cell * 3 + c] / ws * 65535
          }
        }
        await this._emit(outVals, y0, n, this.dstW)
      }
      this.acc = null; this.wsum = null
    }
    this.done = true
    if (this.format === 'tiff16') {
      fs.closeSync(this.fd); this.fd = null
      return this.tmpPath
    }
    this.ff.stdin.end()
    const res = await this.ffDone
    this.ff = null
    if (res.code !== 0) throw new Error('JPEG 編碼失敗' + (this.ffErr ? '：' + this.ffErr.trim().slice(0, 200) : ''))
    const jpg = fs.readFileSync(this.tmpPath)
    fs.writeFileSync(this.tmpPath, injectIccJpeg(jpg, this.icc))
    return this.tmpPath
  }

  // 中途取消：結束外部程式、關閉檔案、刪除暫存檔
  abort() {
    this.done = true
    if (this.ff) { try { this.ff.kill('SIGKILL') } catch (_) { /* 已結束 */ } this.ff = null }
    if (this.fd != null) { try { fs.closeSync(this.fd) } catch (_) { /* 已關閉 */ } this.fd = null }
    try { fs.unlinkSync(this.tmpPath) } catch (_) { /* 不存在 */ }
  }
}

module.exports = { Exporter, buildSrgbIcc, injectIccJpeg, tiffHead, qscaleOf, BAYER }
