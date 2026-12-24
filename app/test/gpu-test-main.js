'use strict'
// 測試用主程序：在 Electron（WebGPU，軟體模擬時加 P0_SOFTWARE_GPU 相關旗標）中執行 gpu-test-renderer.js，結果印到 stdout。
// 執行：xvfb-run -a app/node_modules/.bin/electron app/test/gpu-test-main.js --no-sandbox <旗標同 core/color/gpu/readback-main.js>
const path = require('path')
const { app, BrowserWindow, ipcMain } = require('electron')

ipcMain.on('gpu-test-done', (_e, result) => {
  console.log(JSON.stringify(result, null, 2))
  app.exit(result.pass ? 0 : 1)
})
ipcMain.on('gpu-test-error', (_e, message) => {
  console.error('GPU app test error: ' + message)
  app.exit(2)
})

app.whenReady().then(() => {
  const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } })
  win.loadFile(path.join(__dirname, 'gpu-test.html'))
})
