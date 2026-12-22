'use strict'
const path = require('node:path')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { app, BrowserWindow, ipcMain, dialog } = require('electron')

app.setName('ColorGradeLab')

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
    engine.on('change', item => send('engine:change', plain(item)))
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

function registerIpc () {
  handle('app:status', () => {
    const t = toolStatus()
    if (engineError) return { ok: false, message: engineError }
    return t
  })
  handle('files:open', async () => {
    requireEngine()
    const r = await dialog.showOpenDialog(win, { title: '匯入素材', properties: ['openFile', 'multiSelections'], filters: MEDIA_FILTERS })
    return r.canceled ? [] : r.filePaths
  })
  handle('engine:list', () => plain(requireEngine().list()))
  handle('engine:add', async paths => plain(await requireEngine().add(checkPaths(paths))))
  handle('engine:cancel', async id => { await requireEngine().cancel(checkId(id)) })
  handle('engine:buildProxy', async id => { await requireEngine().buildProxy(checkId(id)) })
  handle('engine:remeasure', async id => { await requireEngine().remeasure(checkId(id)) })
  handle('engine:deleteProxy', async id => { await requireEngine().deleteProxy(checkId(id)) })
  handle('engine:remove', async id => { await requireEngine().remove(checkId(id)) })
  handle('engine:setPreview', async (id, mode) => { await requireEngine().setPreview(checkId(id), checkMode(mode)) })
  handle('engine:frame', async id => {
    let buf
    try {
      buf = await requireEngine().frame(checkId(id))
    } catch (err) {
      if (err && err.code === 'NEED_LIBRAW') throw new Error('NEED_LIBRAW')
      throw err
    }
    if (!(buf instanceof Uint8Array)) throw new Error('無法取得畫格')
    return buf
  })
}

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
  // 不開新視窗、不導覽到其他頁面、不給任何權限。
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', e => e.preventDefault())
  wc.on('will-attach-webview', e => e.preventDefault())
  wc.session.setPermissionRequestHandler((_wc, _perm, callback) => callback(false))
  wc.session.setPermissionCheckHandler(() => false)

  win.once('ready-to-show', () => win.show())
  win.on('closed', () => { win = null })
  win.loadFile(path.join(__dirname, 'index.html'))

  if (TEST_HOOKS && process.env.CGL_TEST_ADD && engine) {
    const paths = process.env.CGL_TEST_ADD.split(path.delimiter).filter(Boolean)
    wc.once('did-finish-load', () => {
      Promise.resolve(engine.add(paths)).catch(err => console.error('test add failed:', err && err.message))
    })
  }
}

// 結束前等待引擎關閉（最多 3 秒），之後才真正離開。
let quitting = false
function closeEngineThenQuit (event) {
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
  startEngine()
  registerIpc()
  createWindow()
  app.on('activate', () => { if (!win) createWindow() })
})

app.on('before-quit', closeEngineThenQuit)
app.on('window-all-closed', () => app.quit())
