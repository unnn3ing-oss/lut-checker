'use strict'
// 照片解碼的純函式（主程序使用，測試也直接使用）：PPM 解析、EXIF 方向、ICC 描述檔名稱、ffmpeg 與 dcraw_emu 的參數。
// 實際執行外部程式的部分在 core/engine.js（photoDecode）。
const path = require('path')
const zlib = require('zlib')

const RAW_EXT = new Set(['arw', 'cr2', 'cr3', 'nef', 'raf', 'dng', 'orf', 'rw2'])
const isRawName = name => RAW_EXT.has(path.extname(String(name)).slice(1).toLowerCase())

// 16-bit（或 8-bit）P6 PPM → { width, height, codes: Uint16Array(w·h·3) }，碼值一律換算到 0–65535。
function parsePpm(buf) {
  const b = Buffer.from(buf)
  let pos = 0
  const token = () => {
    while (pos < b.length && /\s/.test(String.fromCharCode(b[pos]))) pos++
    if (b[pos] === 0x23) { // 註解
      while (pos < b.length && b[pos] !== 0x0a) pos++
      return token()
    }
    const start = pos
    while (pos < b.length && !/\s/.test(String.fromCharCode(b[pos]))) pos++
    return b.toString('latin1', start, pos)
  }
  if (token() !== 'P6') throw Error('不是 P6 PPM')
  const width = Number(token()), height = Number(token()), maxval = Number(token())
  if (!(width > 0 && height > 0) || !(maxval > 0 && maxval < 65536)) throw Error('PPM 標頭錯誤')
  pos++ // 單一空白
  const wide = maxval > 255
  const n = width * height * 3
  const bytes = wide ? n * 2 : n
  if (b.length - pos < bytes) throw Error('PPM 資料不完整')
  const codes = new Uint16Array(n)
  const scale = 65535 / maxval
  for (let i = 0; i < n; i++) {
    const v = wide ? b.readUInt16BE(pos + i * 2) : b[pos + i]
    codes[i] = Math.round(v * scale)
  }
  return { width, height, codes }
}

// 讀取 EXIF 方向（1–8）。JPEG 的 APP1、TIFF 的 IFD0、PNG 的 eXIf 區塊；找不到時為 1。
function exifOrientation(buf) {
  const b = Buffer.from(buf)
  let tiff = null
  if (b[0] === 0xff && b[1] === 0xd8) {
    let p = 2
    while (p + 4 <= b.length && b[p] === 0xff) {
      const marker = b[p + 1]
      const len = b.readUInt16BE(p + 2)
      if (marker === 0xe1 && b.toString('latin1', p + 4, p + 10) === 'Exif\0\0') {
        tiff = b.subarray(p + 10, p + 2 + len)
        break
      }
      if (marker === 0xda) break // 影像資料開始
      p += 2 + len
    }
  } else if (b.toString('latin1', 0, 4) === '\x89PNG') {
    let p = 8
    while (p + 8 <= b.length) {
      const len = b.readUInt32BE(p)
      const type = b.toString('latin1', p + 4, p + 8)
      if (type === 'eXIf') { tiff = b.subarray(p + 8, p + 8 + len); break }
      if (type === 'IDAT') break
      p += 12 + len
    }
  } else if (b.toString('latin1', 0, 2) === 'II' || b.toString('latin1', 0, 2) === 'MM') {
    tiff = b
  }
  if (!tiff) return 1
  const o = tiffOrientation(tiff)
  return o >= 1 && o <= 8 ? o : 1
}

function tiffOrientation(t) {
  const le = t.toString('latin1', 0, 2) === 'II'
  const u16 = p => (le ? t.readUInt16LE(p) : t.readUInt16BE(p))
  const u32 = p => (le ? t.readUInt32LE(p) : t.readUInt32BE(p))
  if (t.length < 8 || u16(2) !== 42) return 1
  const ifd = u32(4)
  if (ifd + 2 > t.length) return 1
  const count = u16(ifd)
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12
    if (e + 12 > t.length) break
    if (u16(e) === 274) return u16(e + 8)
  }
  return 1
}

// 取得 ICC 描述檔的名稱（desc 標籤）。沒有描述檔時為 null。支援 JPEG（APP2）、PNG（iCCP）與 TIFF（tag 34675）。
function iccDescription(buf) {
  const profile = iccProfileOf(Buffer.from(buf))
  return profile ? iccDesc(profile) : null
}

function iccProfileOf(b) {
  if (b[0] === 0xff && b[1] === 0xd8) {
    const parts = []
    let p = 2
    while (p + 4 <= b.length && b[p] === 0xff) {
      const marker = b[p + 1]
      const len = b.readUInt16BE(p + 2)
      if (marker === 0xe2 && b.toString('latin1', p + 4, p + 16) === 'ICC_PROFILE\0') {
        parts.push({ seq: b[p + 16], data: b.subarray(p + 18, p + 2 + len) })
      }
      if (marker === 0xda) break
      p += 2 + len
    }
    if (!parts.length) return null
    return Buffer.concat(parts.sort((x, y) => x.seq - y.seq).map(x => x.data))
  }
  if (b.toString('latin1', 0, 4) === '\x89PNG') {
    let p = 8
    while (p + 8 <= b.length) {
      const len = b.readUInt32BE(p)
      const type = b.toString('latin1', p + 4, p + 8)
      if (type === 'iCCP') {
        const data = b.subarray(p + 8, p + 8 + len)
        const nul = data.indexOf(0)
        try { return zlib.inflateSync(data.subarray(nul + 2)) } catch { return null }
      }
      if (type === 'IDAT') break
      p += 12 + len
    }
    return null
  }
  if (b.toString('latin1', 0, 2) === 'II' || b.toString('latin1', 0, 2) === 'MM') {
    const le = b.toString('latin1', 0, 2) === 'II'
    const u16 = p => (le ? b.readUInt16LE(p) : b.readUInt16BE(p))
    const u32 = p => (le ? b.readUInt32LE(p) : b.readUInt32BE(p))
    const ifd = u32(4)
    const count = u16(ifd)
    for (let i = 0; i < count; i++) {
      const e = ifd + 2 + i * 12
      if (u16(e) !== 34675) continue
      const n = u32(e + 4), off = u32(e + 8)
      return b.subarray(off, off + n)
    }
  }
  return null
}

function iccDesc(p) {
  if (!p || p.length < 132) return null
  const count = p.readUInt32BE(128)
  for (let i = 0; i < count; i++) {
    const e = 132 + i * 12
    if (e + 12 > p.length) break
    if (p.toString('latin1', e, e + 4) !== 'desc') continue
    const off = p.readUInt32BE(e + 4)
    const type = p.toString('latin1', off, off + 4)
    if (type === 'desc') {
      const n = p.readUInt32BE(off + 8)
      return p.toString('latin1', off + 12, off + 12 + n).replace(/\0+$/, '')
    }
    if (type === 'mluc') {
      // 第一筆紀錄：語言(2) 地區(2) 長度(4) 位移(4)，位移相對於標籤起點；內容為 UTF-16BE
      const len = p.readUInt32BE(off + 20), so = p.readUInt32BE(off + 24)
      const swapped = Buffer.from(p.subarray(off + so, off + so + len)) // UTF-16BE → 交換位元組後以 utf16le 解碼
      for (let k = 0; k + 1 < swapped.length; k += 2) { const t = swapped[k]; swapped[k] = swapped[k + 1]; swapped[k + 1] = t }
      return swapped.toString('utf16le').replace(/\0+$/, '')
    }
    return null
  }
  return null
}

// ICC 描述檔不是 sRGB 時的警告（目前仍一律當成 sRGB 處理）。sRGB 或沒有描述檔時為 null。
function colourWarning(desc) {
  if (!desc) return null
  if (/srgb|iec\s*61966-2\.?1/i.test(desc)) return null
  return `此照片使用「${desc}」色彩描述檔，目前仍當成 sRGB 處理，顏色可能略有不同`
}

// 方向對應的 ffmpeg 濾鏡（EXIF 定義：顯示時的變換）。已用 ffmpeg 的自動旋轉對 JPEG 比對過 2、3、4、6、7、8 的位置；
// 5 為轉置，依定義為 90° 順時針再水平翻轉。
const ORIENT_FILTERS = {
  1: [],
  2: ['hflip'],
  3: ['hflip', 'vflip'],
  4: ['vflip'],
  5: ['transpose=1', 'hflip'],
  6: ['transpose=1'],
  7: ['transpose=2', 'hflip'],
  8: ['transpose=2'],
}

// 長邊不超過 maxSide（只縮小，不放大），寬高比保持不變。
function scaleFilter(maxSide = 2048) {
  return `scale=w=min(${maxSide}\\,iw):h=min(${maxSide}\\,ih):force_original_aspect_ratio=decrease`
}

// 非 RAW 的 ffmpeg 參數：關閉自動旋轉（方向由我們依 EXIF 處理，TIFF／PNG 的 ffmpeg 不會處理），輸出 16-bit PPM。
// maxSide 為 null 時不縮放（匯出用的原始解析度）。
function ffmpegPhotoArgs(file, orientation, maxSide = 2048) {
  const vf = [...(ORIENT_FILTERS[orientation] || []), ...(maxSide ? [scaleFilter(maxSide)] : [])].join(',') || 'null'
  return ['-v', 'error', '-noautorotate', '-i', file, '-map', '0:v:0', '-frames:v', '1',
    '-vf', vf, '-pix_fmt', 'rgb48be', '-f', 'image2pipe', '-vcodec', 'ppm', 'pipe:1']
}

// RAW 的 ffmpeg 參數：dcraw_emu 的輸出已是線性 16-bit PPM（方向由 LibRaw 處理），這裡只縮放。
function ffmpegRawScaleArgs(file, maxSide = 2048) {
  return ['-v', 'error', '-i', file, '-map', '0:v:0', '-frames:v', '1', '-vf', scaleFilter(maxSide),
    '-pix_fmt', 'rgb48be', '-f', 'image2pipe', '-vcodec', 'ppm', 'pipe:1']
}

// dcraw_emu 參數：-4 線性 16-bit（不自動提亮）、-h 半尺寸、-w 相機白平衡、-o 6 輸出 ACES（AP0，見 core/color 的 raw 輸入）。
// 輸出寫在 cwd，檔名為「輸入檔名.ppm」。
const DCRAW_ARGS = ['-4', '-h', '-w', '-o', '6']
// 原始解析度（匯出用）：不加 -h
const DCRAW_ARGS_FULL = ['-4', '-w', '-o', '6']

// 輸出尺寸：long 為 null 時維持原尺寸；否則長邊縮到 long（不放大）。預覽與匯出共用同一規則。
function targetSize(w, h, long = null) {
  if (!long || Math.max(w, h) <= long) return { width: w, height: h }
  const s = long / Math.max(w, h)
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) }
}

module.exports = {
  isRawName, parsePpm, exifOrientation, iccDescription, colourWarning, ORIENT_FILTERS,
  scaleFilter, ffmpegPhotoArgs, ffmpegRawScaleArgs, DCRAW_ARGS, DCRAW_ARGS_FULL, targetSize,
}
