'use strict'
// 調色設定（只在主程序使用）：每個素材的設定存在 userData（以素材編號為鍵），LUT 在這裡解析。
// 設定經 core/color/gpu/gpu.js 的 pack() 轉成 GPU 參數（與 CPU 參考共用同一套驗證）。renderer 只上傳與執行，不做色彩計算。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const GPU = require('../core/color/gpu/gpu')
const LUT = require('../core/color/lut')

const VIDEO_INPUTS = ['slog3-cine', 'slog3-s3', 'rec709']
const PHOTO_INPUTS = ['srgb', 'raw'] // 照片的輸入由素材決定（RAW → 相機 RAW，其他 → sRGB），不需要確認
const INPUTS = [...VIDEO_INPUTS, ...PHOTO_INPUTS]
const INPUT_NAME = { 'slog3-cine': 'S-Log3/S-Gamut3.Cine', 'slog3-s3': 'S-Log3/S-Gamut3', rec709: 'Rec.709', srgb: 'sRGB', raw: '相機 RAW' }
const PHOTO_CHANGED_NOTE = '照片檔案已變更（大小或修改時間不同），已套用目前的調色設定'
const DEFAULT_INPUT = 'slog3-cine' // 建議值：只是預設選項，必須由使用者確認，不會自動套用
const LUT_SPACES = {
  [LUT.CLASS.SCENE]: ['acescct', 'slog3-sgamut3cine', 'slog3-sgamut3'],
  [LUT.CLASS.OUTPUT]: ['acescct', 'slog3-sgamut3cine', 'slog3-sgamut3'],
  [LUT.CLASS.DISPLAY]: ['display'],
}
const LUT_MAX_BYTES = 32 * 1024 * 1024
const HISTORY_MAX = 100
let batchSeq = 0
const SAVE_DELAY_MS = 300 // grades.json 延遲寫入；離開程式前會呼叫 flush() 立即寫入

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
function num(v, lo, hi, step, dec, dflt) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return dflt
  return Number((Math.round(clamp(v, lo, hi) / step) * step).toFixed(dec))
}
const PARAM = {
  exp: v => num(v, -5, 5, 0.1, 1, 0),
  shot: v => num(v, 2000, 12000, 50, 0, 5500),
  k: v => num(v, 2000, 12000, 50, 0, 5500),
  tint: v => num(v, -100, 100, 1, 0, 0),
}

// 色彩範圍：pc（全範圍）用 code/1023；其餘（tv 或未標記）用視訊範圍 64–940（與 app/yuv.js 相同）。
const rangeOf = colourRange => (colourRange === 'pc' || colourRange === 'jpeg' ? 'full' : 'limited')

function defaultGrade() {
  return { input: DEFAULT_INPUT, confirmed: false, exp: 0, shot: 5500, k: 5500, tint: 0, lut: null, media: null, preset: null }
}

// 讀入或寫入時都要通過這裡：不合法的值一律回到預設。
function sanitize(g) {
  const d = defaultGrade()
  if (!g || typeof g !== 'object') return d
  const out = {
    input: INPUTS.includes(g.input) ? g.input : d.input,
    confirmed: false,
    exp: PARAM.exp(g.exp),
    shot: PARAM.shot(g.shot),
    k: PARAM.k(g.k),
    tint: PARAM.tint(g.tint),
    lut: null,
  }
  out.confirmed = g.confirmed === true && INPUTS.includes(g.input)
  // 素材檔案的識別（大小與修改時間）：與目前檔案不同時，調色不套用
  out.media = g.media && Number.isFinite(g.media.size) && Number.isFinite(g.media.mtimeMs)
    ? { size: g.media.size, mtimeMs: g.media.mtimeMs } : null
  if (g.lut && typeof g.lut.path === 'string' && g.lut.path.length < 4096) {
    // 類型與輸入空間都可以是 null：未選擇前不套用，也不會自動挑選
    const cls = Object.keys(LUT_SPACES).includes(g.lut.cls) ? g.lut.cls : null
    const space = cls && LUT_SPACES[cls].includes(g.lut.space) ? g.lut.space : null
    out.lut = {
      path: g.lut.path,
      name: String(g.lut.name || path.basename(g.lut.path)).slice(0, 255),
      size: Number(g.lut.size) || 0,
      grid: Number(g.lut.grid) || 0,
      mtimeMs: Number(g.lut.mtimeMs) || 0,
      sha256: /^[0-9a-f]{64}$/.test(g.lut.sha256) ? g.lut.sha256 : '',
      cls,
      space,
    }
  }
  out.preset = sanitizePreset(g.preset)
  return out
}

// Lightroom preset 的來源（由 .xmp 轉成 LUT 時記下；強度改變時用來重新產生）。src 必須是 userData/presets 底下的檔案，由主程序檢查。
function sanitizePreset (p) {
  if (!p || typeof p !== 'object') return null
  if (typeof p.src !== 'string' || p.src.length === 0 || p.src.length >= 4096) return null
  const strength = Number(p.strength)
  if (!Number.isInteger(strength) || strength < 0 || strength > 100) return null
  return { src: p.src, name: String(p.name || '').slice(0, 255), strength }
}

// validate() 的英文訊息改成中文（核心的測試仍使用原訊息）。
function zhMessage(msg) {
  const m = String(msg || '')
  if (/K must be between/.test(m)) return '色溫必須介於 2000 與 12000 K 之間'
  if (/LUT input space is required/.test(m)) return '請先選擇 LUT 的輸入色彩空間'
  if (/LUT input space must be one of|must be one of/.test(m)) return '這個 LUT 類型不能使用所選的輸入色彩空間'
  if (/output LUT replaces the view transform/.test(m)) return '輸出型 LUT 取代 ACES 輸出轉換，不適用於 Rec.709 來源'
  if (/only one/.test(m)) return '同一類型只能套用一個 LUT'
  if (/LUT class must be/.test(m)) return 'LUT 類型不正確'
  if (/input is required|unknown input/.test(m)) return '未知的輸入色彩空間'
  return '調色設定無效：' + m
}

// 讀取 .cube：檔案大小、修改時間、SHA-256 與解析結果（中文錯誤）。1D LUT 與過大的檔案會被拒絕。
function readLut(file) {
  let st
  try { st = fs.statSync(file) } catch (_) { throw new Error('找不到 LUT 檔案，可能已被移動或刪除') }
  if (!st.isFile()) throw new Error('不是一般檔案')
  if (st.size > LUT_MAX_BYTES) throw new Error('檔案超過 32 MiB')
  const buf = fs.readFileSync(file)
  const text = buf.toString('utf8')
  if (/^\s*LUT_1D_SIZE/m.test(text) && !/^\s*LUT_3D_SIZE/m.test(text)) throw new Error('只接受 3D LUT（.cube）；這是 1D LUT')
  return {
    size: buf.length,
    mtimeMs: st.mtimeMs,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    lut: LUT.parseCube(text),
  }
}
function loadCube(file) { return readLut(file).lut }

// 色溫的 mired 相對位移：目標素材的色溫 = 來源色溫相對於其拍攝色溫的偏移，套用到目標的拍攝色溫上。
function relativeK(srcK, srcShot, tgtShot) {
  const inv = 1 / tgtShot + (1 / srcK - 1 / srcShot)
  if (!(inv > 0)) return 12000
  return clamp(1 / inv, 2000, 12000)
}

// 以路徑為鍵的快取：大小與修改時間相同時不重新讀取。
function cachedLut(file, cache) {
  let st
  try { st = fs.statSync(file) } catch (_) { throw new Error('找不到 LUT 檔案，可能已被移動或刪除') }
  const hit = cache.files.get(file)
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit
  const fresh = readLut(file)
  cache.files.set(file, fresh)
  return fresh
}

const CHANGED_NOTE = 'LUT 檔案已變更（大小、修改時間或內容不同），未套用。請重新載入 LUT，再確認輸入色彩空間。'

// 把一份設定轉成 GPU 參數。range：素材的色彩範圍（'full' 或 'limited'）。
// 回傳 { params, luts, lutKey, lutNote, changed, error }。出錯時 error 為中文，renderer 會停用調色控制並顯示原因。
function frameState(grade, cache, range = 'limited', bits = 10) {
  const g = sanitize(grade)
  let lut = null, lutKey = null, lutNote = '', changed = false
  if (g.lut) {
    if (!g.lut.cls) lutNote = '尚未選擇 LUT 類型，未套用'
    else if (!g.lut.space) lutNote = '請選擇 LUT 的輸入色彩空間，未套用'
    else if (g.lut.cls === LUT.CLASS.OUTPUT && (g.input === 'rec709' || g.input === 'srgb')) lutNote = '輸出型 LUT 不適用於顯示參考的來源（Rec.709、sRGB），已停用'
    else {
      let entry = null
      try { entry = cachedLut(g.lut.path, cache) } catch (err) {
        // 檔案讀不到：只略過 LUT，其餘調色照常套用，並說明原因
        lutNote = 'LUT 無法套用：' + err.message
      }
      if (entry) {
        const sameFile = entry.size === g.lut.size && entry.mtimeMs === g.lut.mtimeMs
        if (!sameFile && entry.sha256 !== g.lut.sha256) changed = true
        if (changed) lutNote = CHANGED_NOTE
        else {
          lut = { cls: g.lut.cls, lut: entry.lut, space: g.lut.space }
          lutKey = [g.lut.path, g.lut.cls, g.lut.space, entry.sha256].join('|')
        }
      }
    }
  }
  try {
    const packed = GPU.pack(
      { input: g.input, bits, range, codes: [0, 0, 0] },
      { exposureStops: g.exp, asShotK: g.shot, targetK: g.k, tint: g.tint, luts: lut ? [lut] : [] },
    )
    // 同一個 LUT（鍵相同）只保留一份打包後的資料
    let luts = packed.luts
    if (lutKey) {
      if (!cache.packed.has(lutKey)) cache.packed.set(lutKey, packed.luts)
      luts = cache.packed.get(lutKey)
    }
    return { params: packed.params, luts, lutKey, lutNote, changed, error: '' }
  } catch (err) {
    return { params: null, luts: null, lutKey: null, lutNote, changed, error: zhMessage(err && err.message) }
  }
}

// 每個素材的設定與復原紀錄。寫入 file（JSON，原子取代，延遲 SAVE_DELAY_MS）。
class GradeBook {
  constructor(file) {
    this.file = file
    this.clips = {}
    this.hist = new Map()
    this.cache = { files: new Map(), packed: new Map() }
    this.timer = null
    this.dirty = false
    this.recovered = null // 讀不懂的舊檔已改名保留時：{ path }
    let raw = null
    try { raw = fs.readFileSync(file, 'utf8') } catch (_) { /* 沒有檔案：從預設開始 */ }
    if (raw !== null) {
      try {
        const j = JSON.parse(raw)
        for (const id of Object.keys(j.clips || {})) this.clips[id] = sanitize(j.clips[id])
      } catch (_) {
        // 格式錯誤：先改名保留（避免之後的儲存覆寫掉原本的內容），再從預設開始
        const bad = file + '.bad-' + new Date().toISOString().replace(/[:.]/g, '-')
        fs.renameSync(file, bad)
        this.recovered = { path: bad }
      }
    }
  }

  scheduleSave() {
    this.dirty = true
    if (this.timer) return
    this.timer = setTimeout(() => { this.timer = null; this.flush() }, SAVE_DELAY_MS)
    if (this.timer.unref) this.timer.unref()
  }

  // 立即寫入尚未儲存的變更（離開程式時呼叫）。
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    if (!this.dirty) return
    this.dirty = false
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = this.file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, clips: this.clips }, null, 2))
      fs.renameSync(tmp, this.file)
    } catch (err) {
      this.dirty = true
      console.error('grade save failed:', err && err.message)
    }
  }

  grade(id) { return sanitize(this.clips[id] || defaultGrade()) }

  checkpoint(id, batch = null) {
    this.pushHistory(id, JSON.stringify(this.grade(id)), batch)
  }

  // 歷史紀錄：每筆為 { json, batch }；batch 不為 null 表示屬於同一次「套用到多個素材」，復原時一起還原。
  pushHistory(id, json, batch = null) {
    const list = this.hist.get(id) || []
    list.push({ json, batch })
    if (list.length > HISTORY_MAX) list.shift()
    this.hist.set(id, list)
  }

  commit(id, next) {
    this.clips[id] = sanitize(next)
    this.scheduleSave()
  }

  // 套用一組欄位變更。規則：改輸入色彩空間會取消確認；拍攝色溫改變時，原本等於拍攝色溫的色溫跟著改。
  set(id, patch, { checkpoint = false, media = null } = {}) {
    const g = this.grade(id)
    const next = { ...g }
    if (patch.input !== undefined) {
      if (!INPUTS.includes(patch.input)) throw new Error('未知的輸入色彩空間')
      if (patch.input !== g.input) { next.input = patch.input; next.confirmed = false }
    }
    if (patch.confirmed === true) {
      if (!INPUTS.includes(next.input)) throw new Error('請先選擇輸入色彩空間')
      next.confirmed = true
      // 確認時記下目前的素材檔案（檔案被換過時，確認才會讓調色重新生效）
      if (media) next.media = { size: media.size, mtimeMs: media.mtimeMs }
    }
    if (patch.confirmed === false) next.confirmed = false
    if (patch.exp !== undefined) next.exp = PARAM.exp(patch.exp)
    if (patch.tint !== undefined) next.tint = PARAM.tint(patch.tint)
    if (patch.shot !== undefined) {
      const shot = PARAM.shot(patch.shot)
      if (g.k === g.shot) next.k = shot // 原本等於拍攝色溫：一起跟著變
      next.shot = shot
    }
    if (patch.k !== undefined) next.k = PARAM.k(patch.k) // 明確指定的色溫優先
    if (patch.lutCls !== undefined || patch.lutSpace !== undefined) {
      if (!g.lut) throw new Error('請先載入 LUT')
      const cls = patch.lutCls !== undefined ? patch.lutCls : g.lut.cls
      if (!cls || !Object.keys(LUT_SPACES).includes(cls)) throw new Error('LUT 類型不正確')
      if (cls === LUT.CLASS.OUTPUT && next.input === 'rec709') throw new Error('輸出型 LUT 不適用於 Rec.709 來源')
      let space = patch.lutSpace !== undefined ? patch.lutSpace : g.lut.space
      if (space !== null && !LUT_SPACES[cls].includes(space)) {
        // 明確選擇的空間不合法就拒絕；只是類型改變而原來的空間不適用時，改為未選擇（不自動挑選）
        if (patch.lutSpace !== undefined) throw new Error('這個 LUT 類型不能使用所選的輸入色彩空間')
        space = null
      }
      next.lut = { ...g.lut, cls, space }
    }
    if (checkpoint) this.checkpoint(id)
    this.commit(id, next)
  }

  // 單一欄位回到預設（曝光 0、色溫 = 拍攝色溫、色調 0），或全部清除（曝光、色溫、色調、LUT；不改輸入確認狀態）。
  reset(id, key) {
    const g = this.grade(id)
    const next = { ...g }
    if (key === 'exp') next.exp = 0
    else if (key === 'k') next.k = g.shot
    else if (key === 'tint') next.tint = 0
    else if (key === 'all') { next.exp = 0; next.k = g.shot; next.tint = 0; next.lut = null }
    else throw new Error('未知的重設項目')
    this.checkpoint(id)
    this.commit(id, next)
  }

  // 回傳 { skipped }：同一批次的素材若在套用後又被修改，不會被還原，列在 skipped（id 陣列）讓呼叫端告知使用者。
  undo(id) {
    const list = this.hist.get(id) || []
    if (!list.length) throw new Error('沒有可以復原的操作')
    const e = list.pop()
    this.commit(id, JSON.parse(e.json))
    const skipped = []
    if (e.batch) {
      // 同一次批次套用的素材（含來源）：一併還原（一次復原整批）
      for (const [oid, olist] of this.hist) {
        if (oid === id || !olist.some(x => x.batch === e.batch)) continue
        const top = olist[olist.length - 1]
        if (top && top.batch === e.batch) { olist.pop(); this.commit(oid, JSON.parse(top.json)) }
        else skipped.push(oid)
      }
    }
    return { skipped }
  }

  // 設定 Lightroom preset 來源（不寫入復原紀錄，與 LUT 載入同一筆歷史紀錄）。
  setPreset (id, preset) {
    this.commit(id, { ...this.grade(id), preset: sanitizePreset(preset) })
  }

  // 目前所有素材（含復原紀錄）參照的 LUT 與 preset 來源檔案路徑（絕對路徑）。覆寫 .cube 與清除暫存檔前用來檢查。
  lutPaths() {
    const out = new Set()
    const add = g => { if (g && g.lut && typeof g.lut.path === 'string') out.add(path.resolve(g.lut.path)) }
    for (const id of Object.keys(this.clips)) { add(this.clips[id]); const pr = this.clips[id] && this.clips[id].preset; if (pr && pr.src) out.add(path.resolve(pr.src)) }
    for (const list of this.hist.values()) for (const e of list) {
      try { const g = JSON.parse(e.json); add(g); if (g && g.preset && g.preset.src) out.add(path.resolve(g.preset.src)) } catch (_) { /* 略過 */ }
    }
    return out
  }

  // 批次套用（items: [{ id, kind: 'photo'|'video', name, skip }]，opts: { exp, k, tint, lut }）。
  // 只複製 曝光、色溫（k）、色調、LUT；絕不複製輸入色彩空間或拍攝色溫（shot）。
  // 影片的輸入未確認時略過；LUT 不相容時只略過 LUT，其他參數照常套用，並說明原因。每個素材失敗時還原它原本的設定。
  applyBatch(sourceId, items, opts) {
    const src = this.grade(sourceId)
    const batch = 'b' + Date.now().toString(36) + '-' + (++batchSeq).toString(36)
    const applied = [], skipped = []
    // 來源 LUT 每批只讀取與解析一次，各素材共用
    let srcLut = null, srcLutErr = null
    if (opts.lut && src.lut) {
      try { srcLut = readLut(src.lut.path) } catch (err) { srcLutErr = err }
    }
    for (const it of items) {
      const id = it.id
      if (it.skip) { skipped.push({ id, name: it.name, reason: it.skip }); continue }
      if (it.kind === 'video' && !this.grade(id).confirmed) {
        skipped.push({ id, name: it.name, reason: '輸入色彩空間尚未確認，先在該素材確認後再套用' })
        continue
      }
      const before = JSON.stringify(this.grade(id))
      const parts = [], notes = []
      try {
        if (opts.exp) { this.set(id, { exp: src.exp }); parts.push('曝光') }
        if (opts.k || opts.tint) {
          const patch = {}
          // 色溫以 mired 相對位移複製：1/k_t = 1/shot_t + (1/k_s − 1/shot_s)，夾在 2000–12000 K
          if (opts.k) patch.k = relativeK(src.k, src.shot, this.grade(id).shot)
          if (opts.tint) patch.tint = src.tint
          this.set(id, patch)
          parts.push('色溫與色調')
        }
        if (opts.lut) {
          // 輸出型 LUT 不適用於顯示參考的來源（Rec.709、sRGB）；照片以實際的輸入（RAW 或 sRGB）判斷
          const effIn = it.kind === 'photo' ? it.photo : this.grade(id).input
          if (!src.lut) notes.push('來源沒有 LUT，未套用 LUT')
          else if (src.lut.cls === LUT.CLASS.OUTPUT && (effIn === 'srgb' || effIn === 'rec709')) {
            notes.push('輸出型 LUT 不適用於顯示參考的來源（Rec.709、sRGB），未套用 LUT')
          } else {
            const prevLut = this.grade(id).lut
            try {
              if (srcLutErr) throw srcLutErr
              this.loadLutRaw(id, src.lut.path, srcLut)
              if (src.lut.cls) this.set(id, { lutCls: src.lut.cls })
              if (src.lut.space) this.set(id, { lutSpace: src.lut.space })
              parts.push('LUT')
            } catch (err) {
              // 不相容或檔案無法讀取：只還原 LUT，其他參數保留
              this.commit(id, { ...this.grade(id), lut: prevLut })
              notes.push('LUT 略過：' + (err && err.message ? err.message : '無法套用'))
            }
          }
        }
      } catch (err) {
        this.commit(id, JSON.parse(before))
        skipped.push({ id, name: it.name, reason: err && err.message ? err.message : '無法套用' })
        continue
      }
      const after = JSON.stringify(this.grade(id))
      if (after !== before) this.pushHistory(id, before, batch)
      applied.push({ id, name: it.name, parts, notes, changed: after !== before })
    }
    // 來源也記一筆（內容不變）同一個批次編號：復原時從來源或任一素材按下，都能一次還原整批
    if (applied.some(a => a.changed)) this.pushHistory(sourceId, JSON.stringify(src), batch)
    return { batch, applied, skipped }
  }

  // 載入 LUT 檔（類型與輸入空間留空，選擇後才會套用）。失敗時保留先前的 LUT。
  loadLut(id, file) {
    const before = JSON.stringify(this.grade(id))
    this.loadLutRaw(id, file) // 失敗時丟出錯誤，不留下歷史紀錄
    this.pushHistory(id, before)
  }

  // 同 loadLut，但不寫入歷史（批次套用與色卡轉換會自行記錄）。
  loadLutRaw(id, file, parsed = null) {
    const fresh = parsed || readLut(file) // 失敗會丟出中文錯誤，呼叫端不變更設定（parsed：已解析的結果，批次套用時共用）
    this.cache.files.set(file, fresh)
    const g = this.grade(id)
    this.commit(id, {
      ...g,
      lut: { path: file, name: path.basename(file), size: fresh.size, grid: fresh.lut.size, mtimeMs: fresh.mtimeMs, sha256: fresh.sha256, cls: null, space: null },
    })
  }

  removeLut(id) {
    const g = this.grade(id)
    if (!g.lut) return
    this.checkpoint(id)
    this.commit(id, { ...g, lut: null })
  }

  // 目前設定的檢視。clip：{ range, media }（media 為 null 時不檢查素材檔案）。haveKey 為 renderer 已有的 LUT 鍵，只有鍵不同時才附上 LUT 資料。
  // 規則：第一次檢視時記下素材檔案的大小與修改時間；之後檔案不同，設定改為未確認，且不套用任何調色（需重新確認）。
  // LUT 檔案內容改變時同樣改為未確認，不套用 LUT。
  // 照片（clip.photo 為 'raw' 或 'srgb'）：輸入由素材決定並自動確認，不需要確認步驟；位元 16、範圍 full。
  // 照片檔案改變時，因為沒有確認步驟，改為採用新的檔案識別並套用目前設定（並說明）。影片仍依上面的規則。
  view(id, haveKey = null, clip = { range: 'limited', media: null }) {
    let grade = this.grade(id)
    const photo = clip && (clip.photo === 'raw' || clip.photo === 'srgb') ? clip.photo : null
    if (photo) {
      if (grade.input !== photo || !grade.confirmed) {
        grade = { ...grade, input: photo, confirmed: true }
        this.commit(id, grade)
      }
    } else if (PHOTO_INPUTS.includes(grade.input)) {
      // 影片不能使用照片的輸入：回到預設且未確認
      grade = { ...grade, input: DEFAULT_INPUT, confirmed: false }
      this.commit(id, grade)
    }
    const media = clip && clip.media ? { size: clip.media.size, mtimeMs: clip.media.mtimeMs } : null
    let mediaNote = ''
    let mismatch = false
    if (media) {
      if (!grade.media) {
        grade = { ...grade, media }
        this.commit(id, grade)
      } else if (grade.media.size !== media.size || grade.media.mtimeMs !== media.mtimeMs) {
        if (photo) {
          grade = { ...grade, media }
          this.commit(id, grade)
          mediaNote = PHOTO_CHANGED_NOTE
        } else {
          mismatch = true
          mediaNote = '素材檔案已變更（大小或修改時間不同），調色設定未套用。請重新確認輸入色彩空間。'
          if (grade.confirmed) {
            grade = { ...grade, confirmed: false }
            this.commit(id, grade)
          }
        }
      }
    }
    const state = mismatch
      ? { params: null, luts: null, lutKey: null, lutNote: '', changed: false, error: '' }
      : frameState(grade, this.cache, photo ? 'full' : (clip && clip.range ? clip.range : 'limited'), photo ? 16 : 10)
    if (state.changed && grade.confirmed) {
      grade = { ...grade, confirmed: false }
      this.commit(id, grade)
    }
    const key = state.lutKey || 'none' // 沒有 LUT 也要有明確的鍵，renderer 才會在 LUT 被移除時更新
    const sendLuts = !!state.luts && key !== haveKey
    const list = this.hist.get(id) || []
    return {
      grade: { ...grade, lutNote: state.lutNote, mediaNote },
      gpu: {
        params: state.params,
        lutKey: key,
        luts: sendLuts ? state.luts : null,
        error: state.error,
      },
      canUndo: list.length > 0,
    }
  }
}

module.exports = { GradeBook, sanitize, defaultGrade, frameState, zhMessage, loadCube, rangeOf, INPUTS, VIDEO_INPUTS, PHOTO_INPUTS, INPUT_NAME, LUT_SPACES, DEFAULT_INPUT }
