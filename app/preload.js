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
  onChange: cb => {
    const handler = (_event, item) => cb(item)
    ipcRenderer.on('engine:change', handler)
    return () => ipcRenderer.removeListener('engine:change', handler)
  }
})
