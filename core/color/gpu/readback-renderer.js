'use strict'
// Renderer side of the GPU readback test. Compares the WGSL pipeline against OpenColorIO references
// (core/color/reference) and the CPU reference, in 10-bit code values.
const fs = require('fs')
const path = require('path')
const { ipcRenderer } = require('electron')
const G = require('./gpu.js')
const R = require('../range')
const LUT = require('../lut')
const PIPE = require('../pipeline')

const dir = __dirname
const ref = name => JSON.parse(fs.readFileSync(path.join(dir, '..', 'reference', name), 'utf8'))
const readText = name => fs.readFileSync(path.join(dir, name), 'utf8')

const code10 = v => Math.round(Math.min(1, Math.max(0, v)) * 1023)

function summarize(name, gpu, want, count) {
  let max = 0, sum = 0, over1 = 0, maxFloat = 0, maxFloatInRange = 0, outOfRange = 0
  for (let i = 0; i < count; i++) {
    let e = 0
    for (let c = 0; c < 3; c++) {
      const k = i * 3 + c
      const d = Math.abs(code10(gpu[k]) - code10(want[k]))
      e = Math.max(e, d)
      const df = Math.abs(gpu[k] - want[k])
      maxFloat = Math.max(maxFloat, df)
      const inRange = want[k] >= 0 && want[k] <= 1 && gpu[k] >= 0 && gpu[k] <= 1
      if (inRange) maxFloatInRange = Math.max(maxFloatInRange, df)
      else outOfRange++
    }
    max = Math.max(max, e)
    sum += e
    if (e > 1) over1++
  }
  return { name, pixels: count, max10BitCodes: max, mean10BitCodes: +(sum / count).toFixed(4), pixelsOver1Code: over1, maxAbsFloat: maxFloat, maxAbsFloatInRange: maxFloatInRange, channelsOutOfRange_0_1: outOfRange }
}

async function main() {
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter) throw Error('no WebGPU adapter')
  const device = await adapter.requestDevice()
  const info = adapter.info || {}
  const aces = readText('aces2.wgsl')
  const pipelineSrc = readText('pipeline.wgsl')
  const shader = G.assembleShader(aces, pipelineSrc)
  const textures = JSON.parse(readText('aces2-textures.json'))
  const chain = ref('chain.json')
  const cases = []

  // 1 and 2: S-Log3 with S-Gamut3.Cine (primary) and S-Gamut3, full grade, ACES 2.0 view, vs OpenColorIO
  for (const [i, input] of [[0, 'slog3-cine'], [1, 'slog3-s3']]) {
    const c = chain.cases[i]
    const g = chain.grade
    const codes = c.codes.flat()
    const src = Float32Array.from(codes, v => R.decode(v, 10, 'full'))
    const opts = { exposureStops: g.exposure_stops, asShotK: g.asShotK, targetK: g.targetK, tint: g.tint, cdl: g.cdl }
    const out = await G.run(device, shader, textures, G.pack({ input, bits: 10, range: 'full', codes }, opts), src)
    cases.push(summarize(`${input} grade + ACES 2.0 vs OCIO`, out, c.display_aces2_sdr.flat(), c.codes.length))
  }

  // 3: Rec.709 display-referred, 8-bit full, no tone mapping, vs OCIO
  {
    const c = chain.cases[2]
    const g = chain.grade
    const codes = c.codes.flat()
    const src = Float32Array.from(codes, v => R.decode(v, 8, 'full'))
    const opts = { exposureStops: g.exposure_stops, asShotK: g.asShotK, targetK: g.targetK, tint: g.tint, cdl: g.cdl }
    const out = await G.run(device, shader, textures, G.pack({ input: 'rec709', bits: 8, range: 'full', codes }, opts), src)
    cases.push(summarize('rec709 display-referred grade vs OCIO', out, c.display.flat(), c.codes.length))
  }

  // 4: scene (ACEScct), output (S-Log3 space) and display LUTs, GPU vs CPU
  {
    const lutRef = ref('lut-tetrahedral.json')
    const lut = LUT.parseCube(lutRef.cube)
    const codes = []
    for (let i = 0; i < 300; i++) codes.push(60 + (i * 37) % 900, 100 + (i * 53) % 900, 200 + (i * 91) % 800)
    const cpuOpts = {
      exposureStops: 0.3, asShotK: 5500, targetK: 4200, tint: 10,
      luts: [
        { cls: LUT.CLASS.SCENE, lut, space: 'acescct' },
        { cls: LUT.CLASS.OUTPUT, lut, space: 'slog3-sgamut3cine' },
        { cls: LUT.CLASS.DISPLAY, lut, space: 'display' },
      ],
    }
    const input = { input: 'slog3-cine', bits: 10, range: 'full', codes }
    const cpu = PIPE.renderCpu(input, cpuOpts)
    const src = Float32Array.from(codes, v => R.decode(v, 10, 'full'))
    const gpuOut = await G.run(device, shader, textures, G.pack(input, cpuOpts), src)
    cases.push(summarize('S-Log3 cine: scene(acescct) + output(S-Log3) + display LUT, GPU vs CPU', gpuOut, cpu.display, codes.length / 3))
  }

  // 5: 65-point OCIO bake (S-Log3 S-Gamut3.Cine -> display) as output LUT, GPU and CPU vs direct OCIO
  {
    const zlib = require('zlib')
    const b = ref('bake-slog3-cine-display.json')
    const lut = LUT.parseCube(zlib.gunzipSync(fs.readFileSync(path.join(dir, '..', 'reference', b.cube_file))).toString('utf8'))
    const codes = b.codes_10bit_full.flatMap(c => [c, c, c])
    const input = { input: 'slog3-cine', bits: 10, range: 'full', codes }
    const want = b.ocio_direct_display.flat()
    const opts = { luts: [{ cls: LUT.CLASS.OUTPUT, lut, space: 'slog3-sgamut3cine' }] }
    const cpu = PIPE.renderCpu(input, opts)
    const src = Float32Array.from(codes, v => R.decode(v, 10, 'full'))
    const gpuOut = await G.run(device, shader, textures, G.pack(input, opts), src)
    cases.push(summarize('65-pt OCIO bake as output LUT: GPU vs OCIO direct', gpuOut, want, codes.length / 3))
    cases.push(summarize('65-pt OCIO bake as output LUT: CPU vs OCIO direct', cpu.display, want, codes.length / 3))
  }

  const pass = cases.every(c => c.max10BitCodes <= 1)
  ipcRenderer.send('readback-done', { adapter: { vendor: info.vendor || '', architecture: info.architecture || '', description: info.description || '' }, cases, pass, note: 'pass = every case within 1 10-bit code' })
}

main().catch(e => ipcRenderer.send('readback-error', String(e && e.stack || e)))
