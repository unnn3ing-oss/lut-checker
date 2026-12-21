'use strict'
const { app, BrowserWindow, ipcMain, powerMonitor, powerSaveBlocker } = require('electron')
const { spawn } = require('child_process')
const fs = require('fs'), path = require('path')
const { RESULTS, FFMPEG, frameBytes, decodeArgs, framer, scrub } = require('./common')
const args = process.argv.slice(2)
app.commandLine.appendSwitch('enable-unsafe-webgpu')
if (process.env.P0_SOFTWARE_GPU) { // only for checking the code on machines without a GPU
  app.commandLine.appendSwitch('use-webgpu-adapter', 'swiftshader')
  app.commandLine.appendSwitch('enable-unsafe-swiftshader')
  app.commandLine.appendSwitch('enable-features', 'Vulkan')
}
let sleepBlocker
const stopBlocker = () => { if (sleepBlocker !== undefined) powerSaveBlocker.stop(sleepBlocker); sleepBlocker = undefined }

// Realistic transport: decode in the main process, send frames to the renderer.
// One job at a time. Every message carries the run id, so messages from another run are ignored.
let job = null
// Clears the queue, stops sending and resolves when the old ffmpeg child has exited.
const stopJob = j => {
  j.stopped = true
  j.queue.length = 0
  j.ff.kill('SIGKILL')
  return j.exited
}
ipcMain.on('play-start', async (e, { id, file, width, height, hw }) => {
  if (job) await stopJob(job) // the next run starts only after the old child has exited
  const ff = spawn(FFMPEG, decodeArgs(file, hw), { stdio: ['ignore', 'pipe', 'inherit'] })
  const j = { id, ff, queue: [], inFlight: 0, stopped: false, exited: new Promise(r => ff.once('exit', r)) }
  job = j
  const pump = () => {
    while (j.queue.length && j.inFlight < 4) { j.inFlight++; e.sender.send('frame', { id, f: j.queue.shift() }) }
    if (j.queue.length > 2) ff.stdout.pause(); else ff.stdout.resume()
  }
  j.ack = () => { j.inFlight--; pump() }
  const push = framer(frameBytes(width, height), f => j.queue.push(f))
  ff.stdout.on('data', d => { if (!j.stopped) { push(d); pump() } })
  ff.on('close', code => {
    const end = () => {
      if (j.stopped) return // a stopped run sends no end message
      if (j.queue.length) return setTimeout(end, 20)
      e.sender.send('frame', { id, end: code ?? -1 }) // exit code lets the renderer fail a non-zero exit
    }
    end()
  })
})
ipcMain.on('play-ack', (_, { id }) => { if (job?.id === id && !job.stopped) job.ack() })
ipcMain.on('play-stop', (_, { id }) => { if (job?.id === id) stopJob(job) })
ipcMain.handle('on-battery', () => powerMonitor.onBatteryPower)
ipcMain.on('log', (_, line) => console.log(line))
ipcMain.on('done', (_, report) => {
  fs.mkdirSync(RESULTS, { recursive: true })
  const file = path.join(RESULTS, 'report.json')
  fs.writeFileSync(file, scrub(JSON.stringify(report, null, 2)))
  console.log('report:', file)
  stopBlocker()
  app.exit(report.failed ? 1 : 0) // app.exit skips will-quit, so the blocker is stopped above
})
app.whenReady().then(() => {
  sleepBlocker = powerSaveBlocker.start('prevent-display-sleep')
  const patches = args.includes('--patches')
  // Spike only: Node access in the renderer lets us measure the best-case decode path. The product must not do this.
  const win = new BrowserWindow({ width: 1280, height: 760, fullscreen: patches,
    webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false, backgroundThrottling: false } })
  win.webContents.on('console-message', e => console.log('[renderer]', e.message))
  win.loadFile(path.join(__dirname, patches ? 'patches.html' : 'index.html'), { query: { args: args.join(' ') } })
})
app.on('will-quit', stopBlocker)
app.on('window-all-closed', () => app.quit())
