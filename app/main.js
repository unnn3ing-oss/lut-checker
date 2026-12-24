'use strict'
const path = require('node:path')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { app, BrowserWindow, ipcMain, dialog, MessageChannelMain } = require('electron')
const { createPlayer } = require('../core/player')
const { GradeBook, rangeOf } = require('./colorcore')
const { isRawName, targetSize } = require('../core/photo')
const { Exporter } = require('../core/export')
const EXPORT_POLICY = require('../core/exportpolicy')
const HALD = require('../core/hald')
const XMP = require('../core/xmp')
const crypto = require('crypto')

app.setName('ColorGradeLab')

// WebGPU：macOS 預設可用。只有開發時（未打包）且設定 P0_SOFTWARE_GPU，才改用軟體 GPU（swiftshader），供沒有 GPU 的 Linux 檢查畫面用。
if (!app.isPackaged && process.env.P0_SOFTWARE_GPU) {
  app.commandLine.appendSwitch('enable-unsafe-webgpu')
  app.commandLine.appendSwitch('enable-unsafe-swiftshader')
  app.commandLine.appendSwitch('use-webgpu-adapter', 'swiftshader')
  app.commandLine.appendSwitch('enable-features', 'Vulkan')
  app.commandLine.appendSwitch('use-vulkan', 'swiftshader')
  app.commandLine.appendSwitch('use-angle', 'swiftshader')
  app.commandLine.appendSwitch('disable-vulkan-surface')
  app.commandLine.appendSwitch('ignore-gpu-blocklist')
}
// 自動化檢查用（開發時才生效）：CGL_TEST_CDP 指定遠端除錯埠。
if (!app.isPackaged && process.env.CGL_TEST_CDP) app.commandLine.appendSwitch('remote-debugging-port', process.env.CGL_TEST_CDP)

// macOS 的 GUI 程式不會繼承終端機的 PATH，Homebrew 的 ffmpeg 在 /opt/homebrew/bin。
if (process.platform === 'darwin') {
  process.env.PATH = ['/opt/homebrew/bin', process.env.PATH || ''].filter(Boolean).join(path.delimiter)
}

// 測試用環境變數只在未打包（開發）時生效：CGL_TEST_ENGINE 指定替代引擎模組；CGL_TEST_ADD 列出啟動時要加入的檔案（以 PATH 分隔符號分隔）。
const TEST_HOOKS = !app.isPackaged
const ENGINE_MODULE = (TEST_HOOKS && process.env.CGL_TEST_ENGINE) || path.join(__dirname, '..', 'core', 'engine')

const MEDIA_FILTERS = [
  { name: '影片與照片', extensions: ['mp4', 'mov', 'm4v', 'mxf', 'mts', 'avi', 'mkv', 'arw', 'dng', 'cr2', 'cr3', 'nef', 'raf', 'orf', 'rw2', 'heif', 'heic', 'jpg', 'jpeg', 'png', 'tif', 'tiff'] },
  { name: '所有檔案', extensions: ['*'] }
]

let win = null
let engine = null
let engineError = ''
let player = null
let grades = null // 每個素材的調色設定（userData/grades.json）
let playerPort = null // 與 renderer 之間的 MessagePort（影格走這條通道，不經過 contextBridge）

// 找 ffmpeg / ffprobe：先看環境變數（FFMPEG / FFPROBE），再找 PATH。
function findTool (name, envName) {
  const candidates = []
  if (process.env[envName]) candidates.push(process.env[envName])
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, name))
  }
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK)
      if (fs.statSync(c).isFile()) return c
    } catch (_) { /* 不存在或不可執行 */ }
  }
  return null
}

// ffmpeg -version 的第一行版本字串；取不到回傳 null。
function ffmpegVersion (file) {
  try {
    const out = execFileSync(file, ['-version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
    const m = /ffmpeg version (\S+)/.exec(out)
    return m ? m[1] : null
  } catch (_) {
    return null
  }
}
// 接受 git 與 N- 開頭的開發版；其餘要求主版本 7 以上。
function versionOk (v) {
  if (/^(git|N-|n-)/i.test(v)) return true
  const m = /^n?(\d+)/i.exec(v)
  return !!m && Number(m[1]) >= 7
}

function toolStatus () {
  const ffmpeg = findTool('ffmpeg', 'FFMPEG')
  const ffprobe = findTool('ffprobe', 'FFPROBE')
  if (!ffmpeg || !ffprobe) {
    return { ok: false, message: '找不到 ffmpeg 或 ffprobe。請先安裝 FFmpeg（macOS 可執行 brew install ffmpeg），再重新開啟 ColorGradeLab。' }
  }
  const v = ffmpegVersion(ffmpeg)
  if (!v) return { ok: false, message: '無法執行 ffmpeg -version，請確認 FFmpeg 安裝正常。' }
  if (!versionOk(v)) {
    return { ok: false, message: '找到的 ffmpeg 版本為 ' + v + '，需要 7 以上。請執行 brew upgrade ffmpeg，再重新開啟 ColorGradeLab。' }
  }
  return { ok: true, message: '' }
}

function startEngine () {
  try {
    const mod = require(ENGINE_MODULE)
    engine = mod.createEngine({ cacheDir: undefined })
    player = createPlayer({ engine, send: msg => { if (playerPort) playerPort.postMessage(msg) } })
    engine.on('change', item => {
      send('engine:change', plain(item))
      if (player) player.handleEngineChange(item)
    })
  } catch (err) {
    engine = null
    engineError = '無法啟動核心引擎：' + (err && err.message ? err.message : String(err))
    console.error(engineError)
  }
}

// 只傳送可序列化的純資料給 renderer。
function plain (value) {
  return JSON.parse(JSON.stringify(value ?? null))
}

function send (channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

// IPC 參數驗證
const ID_RE = /^[A-Za-z0-9_.-]{1,128}$/
function checkId (id) {
  const ok = (typeof id === 'string' && ID_RE.test(id)) || (Number.isSafeInteger(id) && id > 0)
  if (!ok) throw new Error('素材編號格式不正確')
  return id
}
function checkMode (mode) {
  if (mode !== 'original' && mode !== 'proxy') throw new Error('預覽來源格式不正確')
  return mode
}
// 播放要求（來自 renderer 的 MessagePort）：素材編號、起始張數、循環、單張。
function checkPlay (msg) {
  const id = checkId(msg.id)
  const frame = Number.isSafeInteger(msg.frame) && msg.frame >= 0 && msg.frame < 1e9 ? msg.frame : 0
  const loop = msg.loop === true
  const count = msg.count === 1 ? 1 : null
  return { id, frame, loop, count }
}
function checkPaths (paths) {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 500) throw new Error('檔案清單格式不正確')
  return paths.map(p => {
    if (typeof p !== 'string' || p.length > 4096 || p.includes('\0') || !path.isAbsolute(p)) {
      throw new Error('檔案路徑格式不正確')
    }
    let st
    try { st = fs.statSync(p) } catch (_) { throw new Error('找不到檔案：' + path.basename(p)) }
    if (!st.isFile()) throw new Error('不是一般檔案：' + path.basename(p))
    return p
  })
}
// ---- 照片匯出（一次只能一個）：主程序持有原始解析度的 16-bit 資料；渲染程序分段讀取、調色後分段寫回。
// 渲染程序只提供 token、列範圍與像素資料，從不提供路徑。
let exportJob = null
const SAME_FILE_CI = process.platform === 'darwin' // macOS 預設檔案系統不分大小寫

// 匯出紀錄（本程式寫過的檔案：路徑鍵、大小、修改時間）；存在使用者資料夾，重新啟動後仍有效
let exportLedger = null
function ledgerFile () { return path.join(app.getPath('userData'), 'exports-ledger.json') }
function loadLedger () {
  if (exportLedger) return exportLedger
  try { exportLedger = JSON.parse(fs.readFileSync(ledgerFile(), 'utf8')).filter(r => r && r.key) } catch (_) { exportLedger = [] }
  return exportLedger
}
function saveLedger () {
  try { fs.writeFileSync(ledgerFile(), JSON.stringify(exportLedger || [])) } catch (_) { /* 紀錄失敗不影響匯出，之後同名檔案會被視為既有檔案 */ }
}
// 已匯入的原始檔案路徑（所有素材）
function importedPaths () { return Array.from(enginePaths.values()) }
function checkExportTarget (chosen, format) {
  return EXPORT_POLICY.decide({ chosen, format, imported: importedPaths(), ledger: loadLedger(), platform: process.platform })
}

function exportRelease () { exportJob = null }
// 中止進行中的匯出（結束程式、渲染程序消失、視窗關閉）：刪除暫存檔，不留下 .part
function abortExport () {
  const j = exportJob
  if (!j) return
  exportRelease()
  try { j.exporter.abort() } catch (_) { /* 已結束 */ }
}

function exportFail (err) {
  const j = exportJob
  exportRelease()
  if (j) { try { j.exporter.abort() } catch (_) { /* 已結束 */ } }
  throw new Error(err && err.code ? EXPORT_POLICY.writeErrorText(err) : (err && err.message) || '匯出失敗')
}

function requireExportJob (token) {
  if (!exportJob || exportJob.token !== token) throw new Error('匯出工作已結束')
  return exportJob
}

async function exportBegin ({ id, format, quality, size }) {
  const cid = checkId(id)
  if (exportJob) throw new Error('已有匯出進行中，請等它完成或取消')
  if (!clipInfo(cid).photo) throw new Error('這不是照片')
  if (format !== 'jpeg' && format !== 'tiff16') throw new Error('未知的輸出格式')
  if (size !== 'original' && size !== 'long2048') throw new Error('未知的尺寸')
  const q = Number(quality)
  if (format === 'jpeg' && !(Number.isInteger(q) && q >= 60 && q <= 100)) throw new Error('JPEG 品質必須是 60–100')
  const src = enginePaths.get(String(cid))
  if (!src) throw new Error('找不到照片檔案')
  const ext = format === 'jpeg' ? '.jpg' : '.tif'
  const defName = path.parse(src).name + '_graded' + ext
  const filters = format === 'jpeg' ? [{ name: 'JPEG', extensions: ['jpg'] }] : [{ name: 'TIFF', extensions: ['tif'] }]
  let chosen = process.env.CGL_TEST_EXPORT_PATH
  if (!(TEST_HOOKS && chosen)) {
    const r = await dialog.showSaveDialog(win || undefined, { title: '匯出照片', defaultPath: path.join(path.dirname(src), defName), filters })
    if (r.canceled || !r.filePath) return { cancelled: true }
    chosen = r.filePath
  }
  const check = checkExportTarget(chosen, format)
  if (!check.ok) throw new Error(check.message)
  const target = check.target
  // 原始解析度解碼（主程序持有，渲染程序分段讀取）
  const data = await requireEngine().photo(cid, { full: true }).catch(err => {
    throw new Error(err && err.code === 'NEED_LIBRAW' ? '需要安裝 LibRaw（brew install libraw）' : (err && err.message) || '無法解碼此照片')
  })
  const dst = targetSize(data.width, data.height, size === 'long2048' ? 2048 : null)
  const tmp = path.join(path.dirname(target), '.' + path.basename(target) + '.' + crypto.randomBytes(6).toString('hex') + '.part')
  const token = crypto.randomBytes(8).toString('hex')
  const exporter = new Exporter({ format, quality: q, srcW: data.width, srcH: data.height, dstW: dst.width, dstH: dst.height, tmpPath: tmp, ffmpeg: process.env.FFMPEG || 'ffmpeg' })
  exportJob = { token, exporter, data, target, tmp, srcPath: src, format }
  try {
    await exporter.open()
  } catch (err) {
    exportFail(err)
  }
  return { token, width: data.width, height: data.height, dstW: dst.width, dstH: dst.height, format, icc: data.icc || '', warning: data.warning || '' }
}

function exportRead ({ token, y0, rows, x0 = 0, w }) {
  const j = requireExportJob(token)
  const { width, height, codes } = j.data
  const y = Math.max(0, Math.floor(y0)), n = Math.min(Math.floor(rows), height - y)
  const x = Math.max(0, Math.floor(x0)), cw = Math.min(Math.floor(w == null ? width : w), width - x)
  if (!(n > 0) || !(cw > 0)) throw new Error('列範圍錯誤')
  if (x === 0 && cw === width) return codes.slice(y * width * 3, (y + n) * width * 3) // 整列：複本（經 IPC 傳給渲染程序）
  const out = new Uint16Array(n * cw * 3)
  for (let r = 0; r < n; r++) out.set(codes.subarray(((y + r) * width + x) * 3, ((y + r) * width + x + cw) * 3), r * cw * 3)
  return out
}

async function exportWrite ({ token, y0, rows, data }) {
  const j = requireExportJob(token)
  if (!(data instanceof Uint16Array)) throw new Error('像素資料格式錯誤')
  try {
    await j.exporter.pushRows(data, Math.floor(y0), Math.floor(rows))
  } catch (err) { exportFail(err) }
  return true
}

async function exportFinish ({ token }) {
  const j = requireExportJob(token)
  let tmp
  try {
    tmp = await j.exporter.finish()
    const again = checkExportTarget(j.target, j.format)
    if (!again.ok) throw new Error(again.message)
    EXPORT_POLICY.commitFile(tmp, j.target, { overwrite: fs.existsSync(j.target) }) // 新檔案用 link 放置（不覆寫）；本程式先前的檔案才 rename
    loadLedger()
    exportLedger = exportLedger.filter(r => r.key !== EXPORT_POLICY.keyOf(j.target, process.platform))
    exportLedger.push(EXPORT_POLICY.ledgerEntry(j.target, process.platform))
    saveLedger()
  } catch (err) { exportFail(err) }
  exportRelease()
  return { name: path.basename(j.target) }
}

function exportCancel ({ token }) {
  if (!exportJob || exportJob.token !== token) return false
  const j = exportJob
  exportRelease()
  try { j.exporter.abort() } catch (_) { /* 已結束 */ }
  return true
}

function requireEngine () {
  if (!engine) throw new Error(engineError || '核心引擎尚未就緒')
  return engine
}

// 只接受來自本視窗主框架、file:// 頁面的呼叫。
function handle (channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!win || event.sender !== win.webContents) throw new Error('拒絕未授權的呼叫')
    const url = event.senderFrame ? event.senderFrame.url : ''
    if (!url.startsWith('file:')) throw new Error('拒絕未授權的呼叫')
    return fn(...args)
  })
}


// 調色：設定只接受白名單欄位；LUT 只能經由原生對話框載入（路徑不由 renderer 提供）。
const GRADE_KEYS = ['input', 'confirmed', 'exp', 'shot', 'k', 'tint', 'lutCls', 'lutSpace']
const RESET_KEYS = ['exp', 'k', 'tint', 'all']
function checkPatch (patch, haveKey) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('調色設定格式不正確')
  const out = {}
  for (const k of Object.keys(patch)) {
    if (!GRADE_KEYS.includes(k)) throw new Error('未知的調色欄位：' + k)
    const v = patch[k]
    if (k === 'input' || k === 'lutCls' || k === 'lutSpace') {
      if (typeof v !== 'string' || v.length > 32) throw new Error('調色設定格式不正確')
    } else if (k === 'confirmed') {
      if (typeof v !== 'boolean') throw new Error('調色設定格式不正確')
    } else if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('調色設定格式不正確')
    out[k] = v
  }
  return { patch: out, haveKey: checkKey(haveKey) }
}
function checkKey (k) {
  if (k == null) return null
  if (typeof k !== 'string' || k.length > 4096) throw new Error('調色設定格式不正確')
  return k
}
function requireGrades () {
  if (!grades) throw new Error('調色設定尚未就緒')
  return grades
}
// 素材編號 -> 原始檔路徑（engine.add 的回傳順序與輸入路徑相同，所以可以對應）
const enginePaths = new Map()
function rememberPaths (paths, views) {
  if (!Array.isArray(paths) || !Array.isArray(views)) return
  paths.forEach((p, i) => { if (views[i] && views[i].id != null) enginePaths.set(String(views[i].id), p) })
}
// 只接受引擎清單中的素材；回傳色彩範圍（rangeOf：full 或 limited）與原始檔的大小、修改時間（檔案變更時調色不套用）。
function clipInfo (id) {
  const items = requireEngine().list()
  const it = (Array.isArray(items) ? items : []).find(x => String(x.id) === String(id))
  if (!it) throw new Error('找不到這個素材，可能已被移除')
  const file = enginePaths.get(String(id))
  // 照片：範圍一律 full，輸入依素材決定（RAW → raw，其他 → srgb）
  const photo = it.state === 'photo' ? (isRawName(file || it.name || '') ? 'raw' : 'srgb') : null
  const range = photo ? 'full' : rangeOf(it.source && it.source.colour ? it.source.colour.range : null)
  let media = null
  if (file) {
    try { const st = fs.statSync(file); media = { size: st.size, mtimeMs: st.mtimeMs } } catch (_) { media = null }
  }
  return { range, media, photo }
}
// 取得素材的檢視（經過素材檢查）
function gradeView (id, haveKey) {
  const cid = checkId(id)
  return requireGrades().view(cid, checkKey(haveKey), clipInfo(cid))
}
// 載入 LUT：失敗時說明原因並保留先前的設定（GradeBook.loadLut 不會改動設定）。
async function openLut (id, haveKey) {
  const book = requireGrades()
  const clip = clipInfo(id)
  const r = await dialog.showOpenDialog(win, { title: '載入 3D LUT', properties: ['openFile'], filters: [{ name: '3D LUT（.cube）', extensions: ['cube'] }] })
  if (r.canceled || !r.filePaths.length) return book.view(id, haveKey, clip)
  const file = r.filePaths[0]
  const prev = book.grade(id).lut
  try {
    book.loadLut(id, file)
  } catch (err) {
    const keep = prev ? '已保留先前的 LUT（' + prev.name + '），未做變更。' : '目前沒有先前的 LUT，未做變更。'
    throw new Error('無法載入「' + path.basename(file) + '」：' + (err && err.message ? err.message : String(err)) + ' ' + keep)
  }
  return book.view(id, haveKey, clip)
}

// ---------- 色卡（Lightroom preset → 3D LUT） ----------
// 寫入新檔案（色卡 TIFF、.cube）：與匯出相同的安全規則；先寫暫存檔，再以 link（或 rename）放到目標位置。
function saveNewFile ({ format, chosen, bytes }) {
  const check = checkExportTarget(chosen, format)
  if (!check.ok) throw new Error(check.message)
  const target = check.target
  if (format === 'cube' && requireGrades().lutPaths().has(path.resolve(target))) {
    throw new Error('這個 .cube 正被素材使用中，不能覆寫，請選擇其他檔名')
  }
  const tmp = path.join(path.dirname(target), '.' + path.basename(target) + '.' + crypto.randomBytes(6).toString('hex') + '.part')
  try {
    fs.writeFileSync(tmp, bytes)
    EXPORT_POLICY.commitFile(tmp, target, { overwrite: fs.existsSync(target) })
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch (_) { /* 暫存檔不存在 */ }
    throw new Error(err && err.code ? EXPORT_POLICY.writeErrorText(err) : (err && err.message) || '寫入失敗，請再試一次')
  }
  loadLedger()
  const key = EXPORT_POLICY.keyOf(target, process.platform)
  exportLedger = exportLedger.filter(r => r.key !== key)
  exportLedger.push(EXPORT_POLICY.ledgerEntry(target, process.platform))
  saveLedger()
  return target
}
// 原生儲存對話框（測試時可用環境變數指定路徑，僅在非封裝版本）
async function pickSavePath ({ envVar, title, defaultName, filters }) {
  let chosen = process.env[envVar]
  if (!(TEST_HOOKS && chosen)) {
    const r = await dialog.showSaveDialog(win || undefined, { title, defaultPath: path.join(app.getPath('documents'), defaultName), filters })
    if (r.canceled || !r.filePath) return null
    chosen = r.filePath
  }
  return chosen
}
async function saveChart () {
  const chosen = await pickSavePath({ envVar: 'CGL_TEST_CHART_PATH', title: '儲存色卡 TIFF', defaultName: 'lut-chart-16bit-srgb.tif', filters: [{ name: 'TIFF', extensions: ['tif'] }] })
  if (!chosen) return { cancelled: true }
  const chart = HALD.makeChart()
  const target = saveNewFile({ format: 'tiff16', chosen, bytes: chart.tiff })
  return { name: path.basename(target) }
}
// 預設 .cube 檔名：由色卡 TIFF 檔名推得，且不與既有檔案或使用中的 .cube 重複
function uniqueCubeName (base) {
  const dir = app.getPath('documents'), refs = requireGrades().lutPaths()
  let name = base + '.cube'
  for (let n = 2; fs.existsSync(path.join(dir, name)) || refs.has(path.resolve(dir, name)); n++) name = base + '-' + n + '.cube'
  return name
}
// 讀回 Lightroom 匯出的色卡：檢查 16-bit sRGB → 解碼完整解析度 → 色卡轉 .cube（顯示域）→ 存檔 → 套用到目前素材
async function lutFromChart (id, haveKey) {
  const cid = checkId(id)
  const book = requireGrades()
  clipInfo(cid)
  let file = process.env.CGL_TEST_LR_OPEN
  if (!(TEST_HOOKS && file)) {
    const r = await dialog.showOpenDialog(win, { title: '載入 Lightroom 匯出的色卡', properties: ['openFile'], filters: [{ name: 'TIFF', extensions: ['tif', 'tiff'] }] })
    if (r.canceled || !r.filePaths.length) return { cancelled: true }
    file = r.filePaths[0]
  }
  let head
  try { head = fs.readFileSync(file) } catch (_) { throw new Error('無法讀取所選的檔案') }
  const bad = HALD.checkLrChartTiff(head)
  if (bad) throw new Error(bad)
  let decoded
  try {
    decoded = await require(ENGINE_MODULE).decodeFile(file)
  } catch (_) { throw new Error('色卡 TIFF 可能已損毀，無法解碼。請重新在 Lightroom 匯出，或確認檔案未被截斷。') }
  let cube
  try { cube = HALD.chartToCube(decoded.codes, decoded.width, decoded.height) } catch (err) { throw new Error(err.message) }
  const chosen = await pickSavePath({ envVar: 'CGL_TEST_CUBE_PATH', title: '儲存 3D LUT（.cube）', defaultName: uniqueCubeName(path.basename(file, path.extname(file))), filters: [{ name: '3D LUT', extensions: ['cube'] }] })
  if (!chosen) return { cancelled: true }
  const out = saveNewFile({ format: 'cube', chosen, bytes: Buffer.from(cube, 'utf8') })
  // 套用為顯示域 LUT（色卡的輸入與輸出都是 sRGB 顯示值）；歷史紀錄由 loadLut 記錄，一次復原即可還原
  book.loadLut(cid, out)
  book.set(cid, { lutCls: 'display', lutSpace: 'display' })
  return { ...gradeView(cid, haveKey), lrName: path.basename(out) }
}

// Lightroom preset（.xmp）→ 顯示域 LUT。來源文字存在 userData/presets/src-<hash>.xmp（每個素材記下來源，強度改變時重新產生）；
// 產生的 .cube 也在 userData/presets；絕不寫到原始檔旁邊。不再被任何素材或復原紀錄參照的檔案會被清除。
const XMP_MAX_BYTES = XMP.MAX_BYTES
function presetsDir () { return path.join(app.getPath('userData'), 'presets') }
function presetFileName (base, strength, hash) {
  const safe = base.replace(/[^A-Za-z0-9._\u4e00-\u9fff-]/g, '_').slice(0, 40) || 'preset'
  return safe + '-s' + strength + '-' + hash + '.cube'
}
function xmpStrength (v) {
  const s = v === undefined ? 100 : Number(v)
  if (!Number.isInteger(s) || s < 0 || s > 100) throw new Error('強度必須是 0 到 100 的整數')
  return s
}
function writeAtomic (file, text) {
  const tmp = file + '.' + crypto.randomBytes(4).toString('hex') + '.part'
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch (_) { /* 暫存檔不存在 */ }
    throw new Error('無法寫入檔案（' + (err && err.code ? err.code : '未知錯誤') + '），請再試一次')
  }
}
// 只刪除 presets 資料夾裡、沒有被任何素材或復原紀錄參照的 .cube 與 src-*.xmp
function cleanupPresets (book) {
  const dir = presetsDir()
  const refs = book.lutPaths()
  let names = []
  try { names = fs.readdirSync(dir) } catch (_) { return }
  for (const name of names) {
    const isCube = name.endsWith('.cube')
    const isSrc = name.startsWith('src-') && name.endsWith('.xmp')
    if (!isCube && !isSrc) continue
    const full = path.resolve(dir, name)
    if (refs.has(full)) continue
    try { fs.unlinkSync(full) } catch (_) { /* 已不存在 */ }
  }
}
// 產生 .cube 並套用為顯示域 LUT；loadLut 記下一筆歷史（一次復原即可還原），再記下 preset 來源。
function applyPresetToClip (cid, text, name, strength, src) {
  const book = requireGrades()
  let r
  try { r = XMP.presetToCube(text, { strength }) } catch (err) { throw new Error(err.message) }
  const hash = crypto.createHash('sha256').update(text).update('|' + strength + '|' + XMP.CONVERTER_VERSION).digest('hex').slice(0, 12)
  const dir = presetsDir()
  fs.mkdirSync(dir, { recursive: true })
  const out = path.join(dir, presetFileName(path.basename(name, path.extname(name)), strength, hash))
  writeAtomic(out, r.cube)
  book.loadLut(cid, out)
  book.set(cid, { lutCls: 'display', lutSpace: 'display' })
  book.setPreset(cid, { src, name: path.basename(name), strength })
  cleanupPresets(book)
  return { name: path.basename(name), strength, applied: r.applied, ignored: r.ignored, lutName: path.basename(out), lutPath: out }
}
function readPresetText (file) {
  let st
  try { st = fs.statSync(file) } catch (_) { throw new Error('找不到這個 preset 檔案，可能已被移動或刪除') }
  if (!st.isFile()) throw new Error('不是一般檔案')
  if (st.size > XMP_MAX_BYTES) throw new Error('preset 檔案超過 1 MiB')
  return fs.readFileSync(file, 'utf8')
}
async function applyXmpFile (id, file, strength, haveKey) {
  const cid = checkId(id)
  const book = requireGrades()
  clipInfo(cid)
  const s = xmpStrength(strength)
  if (!/\.xmp$/i.test(file)) throw new Error('請選擇 .xmp 格式的 Lightroom preset')
  const text = readPresetText(file)
  // 來源文字另存一份（同內容只存一次），之後改強度時不需要原始檔
  const dir = presetsDir()
  fs.mkdirSync(dir, { recursive: true })
  const srcHash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)
  const src = path.join(dir, 'src-' + srcHash + '.xmp')
  if (!fs.existsSync(src)) writeAtomic(src, text)
  const rep = applyPresetToClip(cid, text, file, s, src)
  return { ...gradeView(cid, haveKey), xmpReport: { ...rep, id: String(cid) } }
}
async function openXmpPreset (id, strength, haveKey) {
  const cid = checkId(id)
  clipInfo(cid)
  let file = process.env.CGL_TEST_XMP_OPEN
  if (!(TEST_HOOKS && file)) {
    const r = await dialog.showOpenDialog(win, { title: '載入 Lightroom preset（.xmp）', properties: ['openFile'], filters: [{ name: 'Lightroom preset', extensions: ['xmp'] }] })
    if (r.canceled || !r.filePaths.length) return { cancelled: true }
    file = r.filePaths[0]
  }
  return applyXmpFile(cid, file, strength, haveKey)
}
// 改變強度：用來源文字重新產生（一次歷史紀錄）。強度相同時不做任何變更。
function presetStrength (id, strength, haveKey) {
  const cid = checkId(id)
  const book = requireGrades()
  clipInfo(cid)
  const s = xmpStrength(strength)
  const g = book.grade(cid)
  if (!g.preset) throw new Error('這個素材沒有 Lightroom preset，請先載入 .xmp')
  if (g.preset.strength === s) return { ...gradeView(cid, haveKey), xmpReport: null }
  const dir = path.resolve(presetsDir()) + path.sep
  const src = path.resolve(g.preset.src)
  if (!src.startsWith(dir)) throw new Error('preset 來源位置不正確，請重新載入 .xmp')
  let text
  try { text = fs.readFileSync(src, 'utf8') } catch (_) { throw new Error('找不到 preset 的來源檔，請重新載入 .xmp') }
  const rep = applyPresetToClip(cid, text, g.preset.name || 'preset.xmp', s, src)
  return { ...gradeView(cid, haveKey), xmpReport: { ...rep, id: String(cid) } }
}

// 批次套用：來源素材的調色 → 選取的其他素材（只複製勾選的項目；不複製輸入色彩空間或拍攝色溫）
// 照片的實際輸入（與 clipInfo 相同規則）：RAW → raw，其他 → srgb
function photoInputOf (file) { return isRawName(file) ? 'raw' : 'srgb' }
// 素材顯示名稱（找不到時回傳編號）
function nameOf (id) {
  const items = requireEngine().list()
  const it = (Array.isArray(items) ? items : []).find(x => String(x.id) === String(id))
  return it && it.name ? it.name : String(id)
}

function batchItems (sid, targetIds) {
  const list = requireEngine().list()
  const items = Array.isArray(list) ? list : []
  const byId = new Map(items.map(x => [String(x.id), x]))
  const seen = new Set()
  const out = []
  for (const raw of targetIds) {
    const tid = checkId(raw)
    const key = String(tid)
    if (key === String(sid) || seen.has(key)) continue
    seen.add(key)
    const it = byId.get(key)
    if (!it) { out.push({ id: tid, name: '（已移除）', skip: '找不到這個素材，可能已被移除' }); continue }
    const name = it.name || key
    if (it.state === 'photo') out.push({ id: tid, kind: 'photo', name, photo: photoInputOf(enginePaths.get(key) || it.name || '') })
    else if (it.state === 'unsupported') out.push({ id: tid, name, skip: '無法播放的檔案不能調色' })
    else if (it.state === 'waiting' || it.state === 'judging' || !it.source) out.push({ id: tid, name, skip: '判斷完成後才能調色' })
    else out.push({ id: tid, kind: 'video', name })
  }
  return out
}

function registerIpc () {
  handle('app:status', () => {
    const t = toolStatus()
    if (engineError) return { ok: false, message: engineError }
    return t
  })
  handle('color:shaders', () => {
    const dir = path.join(__dirname, '..', 'core', 'color', 'gpu')
    return {
      aces: fs.readFileSync(path.join(dir, 'aces2.wgsl'), 'utf8'),
      pipeline: fs.readFileSync(path.join(dir, 'pipeline.wgsl'), 'utf8'),
      textures: JSON.parse(fs.readFileSync(path.join(dir, 'aces2-textures.json'), 'utf8')),
    }
  })
  handle('grade:get', (id, haveKey) => gradeView(id, haveKey))
  handle('grade:set', (id, patch, opts) => {
    const cid = checkId(id)
    const c = checkPatch(patch, opts && opts.haveKey)
    const clip = clipInfo(cid)
    requireGrades().set(cid, c.patch, { checkpoint: !!(opts && opts.checkpoint), media: clip.media })
    return gradeView(cid, c.haveKey)
  })
  handle('grade:reset', (id, key, haveKey) => {
    if (!RESET_KEYS.includes(key)) throw new Error('未知的重設項目')
    const cid = checkId(id)
    clipInfo(cid)
    requireGrades().reset(cid, key)
    return gradeView(cid, haveKey)
  })
  handle('grade:undo', (id, haveKey) => {
    const cid = checkId(id)
    clipInfo(cid)
    const r = requireGrades().undo(cid)
    return { ...gradeView(cid, haveKey), undoSkipped: r.skipped.map(x => nameOf(x)) }
  })
  handle('lut:open', id => openLut(checkId(id), null))
  handle('lut:chart', () => saveChart())
  handle('lut:fromChart', (id, haveKey) => lutFromChart(id, checkKey(haveKey)))
  handle('preset:xmp', (id, strength, haveKey) => openXmpPreset(id, strength, checkKey(haveKey)))
  handle('preset:xmpFile', (id, file, strength, haveKey) => applyXmpFile(id, String(file), strength, checkKey(haveKey)))
  handle('preset:strength', (id, strength, haveKey) => presetStrength(id, strength, checkKey(haveKey)))
  handle('grade:batch', (sourceId, targetIds, opts, haveKey) => {
    const sid = checkId(sourceId)
    if (!Array.isArray(targetIds) || targetIds.length > 500) throw new Error('選取的素材格式不正確')
    if (!opts || typeof opts !== 'object') throw new Error('套用項目格式不正確')
    const o = { exp: opts.exp === true, k: opts.k === true, tint: opts.tint === true, lut: opts.lut === true }
    if (!o.exp && !o.k && !o.tint && !o.lut) throw new Error('請至少勾選一項要套用的設定')
    clipInfo(sid)
    const result = requireGrades().applyBatch(sid, batchItems(sid, targetIds), o)
    return { ...result, view: gradeView(sid, checkKey(haveKey)) }
  })
  handle('lut:remove', (id, haveKey) => {
    const cid = checkId(id)
    clipInfo(cid)
    requireGrades().removeLut(cid)
    return gradeView(cid, haveKey)
  })
  handle('files:open', async () => {
    requireEngine()
    const r = await dialog.showOpenDialog(win, { title: '匯入素材', properties: ['openFile', 'multiSelections'], filters: MEDIA_FILTERS })
    return r.canceled ? [] : r.filePaths
  })
  handle('engine:list', () => plain(requireEngine().list()))
  handle('engine:add', async paths => {
    const list = checkPaths(paths)
    const views = await requireEngine().add(list)
    rememberPaths(list, views)
    return plain(views)
  })
  handle('engine:cancel', async id => { await requireEngine().cancel(checkId(id)) })
  handle('engine:buildProxy', async id => { await requireEngine().buildProxy(checkId(id)) })
  handle('engine:remeasure', async id => { await requireEngine().remeasure(checkId(id)) })
  handle('engine:deleteProxy', async id => { await requireEngine().deleteProxy(checkId(id)) })
  handle('engine:remove', async id => { await requireEngine().remove(checkId(id)) })
  handle('engine:setPreview', async (id, mode) => { await requireEngine().setPreview(checkId(id), checkMode(mode)) })
  // 照片的 16-bit 資料（GPU 調色用）。錯誤訊息直接給 renderer 顯示（例如沒有 LibRaw 時的安裝提示）。
  handle('photo:get', async id => {
    const cid = checkId(id)
    if (!clipInfo(cid).photo) throw new Error('這不是照片')
    try {
      return await requireEngine().photo(cid)
    } catch (err) {
      throw new Error(err && err.message ? err.message : '無法讀取照片')
    }
  })
  handle('export:begin', opts => exportBegin(opts || {}))
  handle('export:read', opts => exportRead(opts || {}))
  handle('export:write', opts => exportWrite(opts || {}))
  handle('export:finish', opts => exportFinish(opts || {}))
  handle('export:cancel', opts => exportCancel(opts || {}))
  // 切換素材時結束該照片進行中的解碼（不影響之後重新選取）
  handle('photo:cancel', id => {
    requireEngine().cancelPhoto(checkId(id))
    return true
  })
  handle('engine:frame', async id => {
    let buf
    try {
      buf = await requireEngine().frame(checkId(id))
    } catch (err) {
      if (err && err.code === 'NEED_LIBRAW') throw new Error('NEED_LIBRAW')
      if (err && err.code === 'CANCELLED') throw new Error('CANCELLED')
      throw err
    }
    if (!(buf instanceof Uint8Array)) throw new Error('無法取得畫格')
    return buf
  })
}

// 建立播放用的 MessagePort：port2 交給頁面（經由 preload 轉交），port1 留在主程序。
function openPlayerPort () {
  const { port1, port2 } = new MessageChannelMain()
  stopPlayerPort() // 重新開啟通道（例如頁面重新載入）：先停止舊的播放
  playerPort = port1
  port1.on('close', () => { if (playerPort === port1) stopPlayerPort() })
  port1.on('message', e => {
    const msg = e.data || {}
    if (!player) return
    try {
      if (msg.t === 'start') player.start(checkPlay(msg)).catch(err => sendPort({ t: 'error', run: 0, text: err.message }))
      else if (msg.t === 'stop') player.stop()
      else if (msg.t === 'ack' && Number.isSafeInteger(msg.run)) player.ack(msg.run)
    } catch (err) {
      sendPort({ t: 'error', run: 0, text: err.message })
    }
  })
  port1.start()
  return port2
}
function stopPlayerPort () {
  if (player) player.stop()
  if (playerPort) { try { playerPort.close() } catch { /* 已關閉 */ } }
  playerPort = null
}
function sendPort (msg) { if (playerPort) playerPort.postMessage(msg) }

function createWindow () {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 640,
    title: 'ColorGradeLab',
    backgroundColor: '#141414',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false
    }
  })
  const wc = win.webContents
  // on（不是 once）：頁面重新載入時會再次送出通道
  wc.on('did-finish-load', () => {
    if (win && !win.isDestroyed()) wc.postMessage('player:port', null, [openPlayerPort()])
  })
  wc.on('render-process-gone', () => { stopPlayerPort(); abortExport() })
  wc.on('destroyed', () => stopPlayerPort())
  // 不開新視窗、不導覽到其他頁面、不給任何權限。
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', e => e.preventDefault())
  wc.on('will-attach-webview', e => e.preventDefault())
  wc.session.setPermissionRequestHandler((_wc, _perm, callback) => callback(false))
  wc.session.setPermissionCheckHandler(() => false)

  win.once('ready-to-show', () => win.show())
  win.on('closed', () => {
    // 視窗關閉：停止播放（釋放 hold），斷開播放通道
    stopPlayerPort()
    abortExport()
    win = null
  })
  win.loadFile(path.join(__dirname, 'index.html'))

  if (TEST_HOOKS && process.env.CGL_TEST_ADD && engine) {
    const paths = process.env.CGL_TEST_ADD.split(path.delimiter).filter(Boolean)
    wc.once('did-finish-load', () => {
      Promise.resolve(engine.add(paths)).then(views => rememberPaths(paths, views)).catch(err => console.error('test add failed:', err && err.message))
    })
  }
}

// 結束前等待引擎關閉（最多 3 秒），之後才真正離開。
let quitting = false
function closeEngineThenQuit (event) {
  abortExport()
  if (grades) grades.flush()
  if (player) player.stop()
  if (quitting || !engine) return
  event.preventDefault()
  quitting = true
  const current = engine
  engine = null
  const timeout = new Promise(resolve => setTimeout(resolve, 3000))
  const closing = Promise.resolve().then(() => current.close()).catch(err => console.error('engine close failed:', err && err.message))
  Promise.race([closing, timeout]).finally(() => app.quit())
}

app.whenReady().then(() => {
  grades = new GradeBook(path.join(app.getPath('userData'), 'grades.json'))
  startEngine()
  registerIpc()
  createWindow()
  if (grades.recovered) {
    const bad = grades.recovered.path
    win.webContents.once('did-finish-load', () => dialog.showMessageBox(win, {
      type: 'warning', message: '調色紀錄無法讀取',
      detail: '原本的調色紀錄檔格式錯誤，已改名保留為：\n' + bad + '\n\n目前的素材將從預設的調色設定開始。',
    }))
  }
  app.on('activate', () => { if (!win) createWindow() })
})

app.on('before-quit', closeEngineThenQuit)
app.on('window-all-closed', () => app.quit())
