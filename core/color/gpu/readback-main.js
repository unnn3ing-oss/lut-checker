'use strict'
// Electron main process for the GPU readback test. Run with the flags from the project brief:
//   xvfb-run -a app/node_modules/.bin/electron core/color/gpu/readback-main.js \
//     --enable-unsafe-webgpu --enable-unsafe-swiftshader --use-webgpu-adapter=swiftshader \
//     --enable-features=Vulkan --use-vulkan=swiftshader --use-angle=swiftshader \
//     --disable-vulkan-surface --ignore-gpu-blocklist
// Test-only: the renderer uses node require to read the committed shader and reference files.
const path = require('path')
const { app, BrowserWindow, ipcMain } = require('electron')

ipcMain.on('readback-done', (_e, result) => {
  console.log(JSON.stringify(result, null, 2))
  app.exit(result.pass ? 0 : 1)
})
ipcMain.on('readback-error', (_e, message) => {
  console.error('GPU readback error: ' + message)
  app.exit(2)
})

app.whenReady().then(() => {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  })
  win.loadFile(path.join(__dirname, 'readback.html'))
})
