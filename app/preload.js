'use strict'
// 最小化的 preload：只暴露 renderer 需要的呼叫，不暴露 ipcRenderer 本身。
// 參數驗證在 main.js 進行（這裡只轉送）。
const { contextBridge, ipcRenderer, webUtils } = require('electron')

// 拖放的檔案路徑在捕捉階段取得（早於頁面腳本的 drop 監聽器），暫存後由 takeDroppedPaths() 取走。
let dropped = []
window.addEventListener('drop', e => {
  dropped = []
  const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : []
  for (const f of files) {
    try {
      const p = webUtils.getPathForFile(f)
      if (p) dropped.push(p)
    } catch (_) { /* 非檔案項目略過 */ }
  }
}, true)

// 播放通道：主程序送來 MessagePort，原樣轉交給頁面。影格走這條通道，不經過 contextBridge（每張影格不必複製一次）。
ipcRenderer.on('player:port', event => {
  const port = event.ports && event.ports[0]
  if (port) window.postMessage({ cgl: 'player-port' }, '*', [port])
})

contextBridge.exposeInMainWorld('cgl', {
  status: () => ipcRenderer.invoke('app:status'),
  openFiles: () => ipcRenderer.invoke('files:open'),
  takeDroppedPaths: () => { const p = dropped; dropped = []; return p },
  list: () => ipcRenderer.invoke('engine:list'),
  add: paths => ipcRenderer.invoke('engine:add', paths),
  cancel: id => ipcRenderer.invoke('engine:cancel', id),
  buildProxy: id => ipcRenderer.invoke('engine:buildProxy', id),
  remeasure: id => ipcRenderer.invoke('engine:remeasure', id),
  deleteProxy: id => ipcRenderer.invoke('engine:deleteProxy', id),
  remove: id => ipcRenderer.invoke('engine:remove', id),
  setPreview: (id, mode) => ipcRenderer.invoke('engine:setPreview', id, mode),
  frame: id => ipcRenderer.invoke('engine:frame', id),
  photoGet: id => ipcRenderer.invoke('photo:get', id),
  photoCancel: id => ipcRenderer.invoke('photo:cancel', id),
  exportBegin: opts => ipcRenderer.invoke('export:begin', opts),
  exportRead: (token, y0, rows, x0, w) => ipcRenderer.invoke('export:read', { token, y0, rows, x0, w }),
  exportWrite: (token, y0, rows, data) => ipcRenderer.invoke('export:write', { token, y0, rows, data }),
  exportFinish: token => ipcRenderer.invoke('export:finish', { token }),
  exportCancel: token => ipcRenderer.invoke('export:cancel', { token }),
  colorShaders: () => ipcRenderer.invoke('color:shaders'),
  gradeGet: (id, haveKey) => ipcRenderer.invoke('grade:get', id, haveKey),
  gradeSet: (id, patch, opts) => ipcRenderer.invoke('grade:set', id, patch, opts),
  gradeReset: (id, key, haveKey) => ipcRenderer.invoke('grade:reset', id, key, haveKey),
  gradeUndo: (id, haveKey) => ipcRenderer.invoke('grade:undo', id, haveKey),
  lutOpen: id => ipcRenderer.invoke('lut:open', id),
  lutRemove: (id, haveKey) => ipcRenderer.invoke('lut:remove', id, haveKey),
  gradeBatch: (sourceId, targetIds, opts, haveKey) => ipcRenderer.invoke('grade:batch', sourceId, targetIds, opts, haveKey),
  lutChart: () => ipcRenderer.invoke('lut:chart'),
  lutFromChart: (id, haveKey) => ipcRenderer.invoke('lut:fromChart', id, haveKey),
  presetXmp: (id, strength, haveKey) => ipcRenderer.invoke('preset:xmp', id, strength, haveKey),
  presetXmpFile: (id, file, strength, haveKey) => ipcRenderer.invoke('preset:xmpFile', id, file, strength, haveKey),
  presetStrength: (id, strength, haveKey) => ipcRenderer.invoke('preset:strength', id, strength, haveKey),
  onChange: cb => {
    const handler = (_event, item) => cb(item)
    ipcRenderer.on('engine:change', handler)
    return () => ipcRenderer.removeListener('engine:change', handler)
  }
})
