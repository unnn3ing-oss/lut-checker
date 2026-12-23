'use strict'
// 匯出目標的覆寫規則（純函式，主程序與測試共用）。
// 原則：絕不覆寫任何原始檔案。規則：
//  1. 副檔名依格式決定；若使用者選的檔名副檔名不同，而改寫後的檔案已存在，拒絕。
//  2. 目標是任何已匯入的素材（同路徑、同真實路徑、或同 inode 的硬連結），拒絕。
//  3. 目標已存在時，只有「本程式先前匯出過、且大小與修改時間仍相同」的檔案可以覆寫；其他一律拒絕（包括同名但未匯入的 JPG／ARW）。

const fs = require('fs')
const path = require('path')

const TIFF_EXT = '.tif'
const JPEG_EXT = '.jpg'

function finalTarget (chosen, format) {
  const ext = format === 'jpeg' ? JPEG_EXT : TIFF_EXT
  return path.join(path.dirname(chosen), path.parse(chosen).name + ext)
}

// 路徑比對鍵：目錄取真實路徑，加檔名；darwin 預設不分大小寫
function keyOf (p, platform, realpath = fs.realpathSync) {
  const k = path.join(realpath(path.dirname(p)), path.basename(p))
  return platform === 'darwin' ? k.toLowerCase() : k
}

// decide({ chosen, format, imported, ledger, platform, statFn })
//   chosen：使用者選的路徑；imported：已匯入素材的路徑陣列；ledger：本程式匯出過的紀錄 [{ key, size, mtimeMs }]
//   回傳 { ok: true, target } 或 { ok: false, message }
function decide ({ chosen, format, imported = [], ledger = [], platform = process.platform, statFn = fs.statSync, realpath = fs.realpathSync }) {
  const target = finalTarget(chosen, format)
  const want = format === 'jpeg' ? JPEG_EXT : TIFF_EXT
  const chosenExt = path.extname(chosen).toLowerCase()
  const exists = fs.existsSync(target)
  // 1. 副檔名不同且改寫後的檔案已存在
  if (chosenExt !== want && chosenExt !== '' && exists) {
    return { ok: false, message: '改為 ' + want + ' 後的檔案已存在，請選擇其他檔名' }
  }
  const tKey = keyOf(target, platform, realpath)
  // 2. 與任何已匯入素材相同（路徑或 inode）
  for (const src of imported) {
    let sKey = null
    try { sKey = keyOf(src, platform, realpath) } catch (_) { continue }
    if (sKey === tKey) return { ok: false, message: '不能覆寫匯入的原始照片，請選擇其他檔名' }
    if (exists) {
      try {
        const a = statFn(src), b = statFn(target)
        if (a.dev === b.dev && a.ino === b.ino) return { ok: false, message: '不能覆寫匯入的原始照片（硬連結），請選擇其他檔名' }
      } catch (_) { /* 來源已不存在：略過 */ }
    }
  }
  // 3. 已存在：只允許覆寫本程式先前匯出、且未被改動的檔案
  if (exists) {
    const st = statFn(target)
    const own = ledger.some(r => r.key === tKey && r.size === st.size && r.mtimeMs === st.mtimeMs)
    if (!own) return { ok: false, message: '檔案已存在，請選擇其他檔名（不會覆寫既有檔案）' }
  }
  return { ok: true, target, key: tKey }
}

// 匯出完成後記錄（在改名之後，以新檔案的大小與修改時間記下）
function ledgerEntry (target, platform = process.platform, realpath = fs.realpathSync) {
  const st = fs.statSync(target)
  return { key: keyOf(target, platform, realpath), size: st.size, mtimeMs: st.mtimeMs }
}

module.exports = { decide, finalTarget, keyOf, ledgerEntry, JPEG_EXT, TIFF_EXT }
