'use strict'
// WebGPU host for pipeline.wgsl. Packing is pure JS (testable without a GPU) and calls the same
// validate() as the CPU reference, so both sides reject the same settings with the same messages.
const M = require('../math')
const SP = require('../spaces')
const CS = require('../colorspace')
const GRADE = require('../grade')
const LUT = require('../lut')
const { validate } = require('../validate')
const R = require('../range')

// Word layout of struct Params in pipeline.wgsl (4-byte words). Built from one allocator so the
// offsets cannot drift from the order of the struct members.
const W = {}
let cursor = 0
const alloc = (name, words) => { W[name] = cursor; cursor += words }
for (const m of ['to_aces', 'from_aces709', 'wb', 'scene_to', 'scene_from', 'out_from']) alloc(m, 12)
for (const v of ['slope', 'offset', 'power', 'misc', 'flags', 'scene', 'output_lut', 'display_lut']) alloc(v, 4)
for (const v of ['scene_min', 'scene_max', 'out_min', 'out_max', 'disp_min', 'disp_max']) alloc(v, 4)
const PARAM_WORDS = cursor
const PARAM_BYTES = PARAM_WORDS * 4

const IDENTITY = M.identity3()

function putMat(f, off, m) {
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) f[off + r * 4 + c] = m[r * 3 + c]
}

// Returns { params: ArrayBuffer (PARAM_BYTES), luts: Float32Array (vec4 per grid point) } or throws
// the same error validate() throws for the CPU path.
function pack(input, opts = {}) {
  const v = validate(input, opts)
  const f = new Float32Array(PARAM_WORDS)
  const u = new Uint32Array(f.buffer)
  const gamut = v.spec.gamut
  putMat(f, W.to_aces, CS.toAcesCg(gamut))
  putMat(f, W.from_aces709, CS.fromAcesCg('rec709'))
  putMat(f, W.wb, GRADE.wbMatrix(v.asShotK, v.targetK, v.tint))
  putMat(f, W.scene_to, IDENTITY)
  putMat(f, W.scene_from, IDENTITY)
  putMat(f, W.out_from, IDENTITY)
  for (let c = 0; c < 3; c++) {
    f[W.slope + c] = v.cdl.slope[c]
    f[W.offset + c] = v.cdl.offset[c]
    f[W.power + c] = v.cdl.power[c]
  }
  f[W.misc] = GRADE.exposureGain(v.exposureStops + GRADE.baselineStops(v.spec.kind))
  f[W.misc + 1] = v.cdl.sat
  const [curveA, curveB] = R.curveAffine(v.bits, v.range) // S-Log3 曲線輸入：y = a + b·E′（限制範圍時為 (64+876E′)/1023）
  f[W.misc + 2] = curveA
  f[W.misc + 3] = curveB

  // flags: bit0 S-Log3 input, bit4 sRGB input, bit5 linear (RAW) input; bits1–3 LUTs (see pipeline.wgsl)
  let flags = v.spec.kind === 'slog3' ? 1 : v.spec.kind === 'srgb' ? 16 : v.spec.kind === 'raw' ? 32 : 0
  const lutsList = []
  let total = 0
  const place = (cls, offWord, sizeWord, minW, maxW, bit) => {
    const entry = v.luts[cls]
    if (!entry) return
    const { lut, space } = entry
    flags |= bit
    if (cls === LUT.CLASS.SCENE) {
      if (space !== 'acescct') {
        putMat(f, W.scene_to, SP.TO[SP.GAMUT_OF[space]])
        putMat(f, W.scene_from, SP.FROM[SP.GAMUT_OF[space]])
      }
    } else if (cls === LUT.CLASS.OUTPUT && space !== 'acescct') {
      putMat(f, W.out_from, SP.FROM[SP.GAMUT_OF[space]])
    }
    u[offWord] = total
    u[offWord + 1] = lut.size
    u[offWord + 2] = space === 'acescct' || space === 'display' ? 0 : 1
    for (let c = 0; c < 3; c++) {
      f[minW + c] = lut.domainMin[c]
      f[maxW + c] = lut.domainMax[c]
    }
    lutsList.push(lut)
    total += lut.size ** 3
  }
  place(LUT.CLASS.SCENE, W.scene, W.scene + 1, W.scene_min, W.scene_max, 2)
  place(LUT.CLASS.OUTPUT, W.output_lut, W.output_lut + 1, W.out_min, W.out_max, 4)
  place(LUT.CLASS.DISPLAY, W.display_lut, W.display_lut + 1, W.disp_min, W.disp_max, 8)
  u[W.flags] = flags

  // Pack grid points as vec4 (rgb + pad), in the order place() assigned offsets.
  const luts = new Float32Array(Math.max(1, total) * 4)
  let at = 0
  for (const lut of lutsList) {
    for (let i = 0; i < lut.size ** 3; i++) {
      luts[(at + i) * 4] = lut.data[3 * i]
      luts[(at + i) * 4 + 1] = lut.data[3 * i + 1]
      luts[(at + i) * 4 + 2] = lut.data[3 * i + 2]
    }
    at += lut.size ** 3
  }
  return { params: f.buffer, luts }
}

function assembleShader(acesWgsl, pipelineWgsl) {
  return acesWgsl + '\n' + pipelineWgsl
}

// Runs the pipeline on a WebGPU device. src: Float32Array of normalized RGB (3 per pixel),
// textures: [{width, channels, values}] from aces2-textures.json (bindings 0 and 1).
async function run(device, shaderCode, textures, packed, src) {
  const n = src.length / 3
  const srcPadded = new Float32Array(n * 4)
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) srcPadded[i * 4 + c] = src[i * 3 + c]
  const srcBuf = device.createBuffer({ size: n * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(srcBuf, 0, srcPadded)
  const dstBuf = device.createBuffer({ size: n * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
  const readBuf = device.createBuffer({ size: n * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
  const lutBuf = device.createBuffer({ size: packed.luts.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(lutBuf, 0, packed.luts)
  const paramBuf = device.createBuffer({ size: PARAM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(paramBuf, 0, packed.params)
  const texEntries = textures.slice(0, 2).map((t, b) => {
    const tex = device.createTexture({ size: [t.width, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const px = new Float32Array(t.width * 4)
    for (let i = 0; i < t.width; i++) for (let c = 0; c < t.channels; c++) px[i * 4 + c] = t.values[i * t.channels + c]
    device.queue.writeTexture({ texture: tex }, px, { bytesPerRow: t.width * 16 }, [t.width, 1])
    return { binding: b, resource: tex.createView() }
  })
  const entries = [...texEntries,
    { binding: 2, resource: { buffer: srcBuf } },
    { binding: 3, resource: { buffer: dstBuf } },
    { binding: 4, resource: { buffer: lutBuf } },
    { binding: 5, resource: { buffer: paramBuf } }]
  device.pushErrorScope('validation')
  const module = device.createShaderModule({ code: shaderCode })
  const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } })
  const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries })
  const enc = device.createCommandEncoder()
  const pass = enc.beginComputePass()
  pass.setPipeline(pipeline)
  pass.setBindGroup(0, bind)
  pass.dispatchWorkgroups(Math.ceil(n / 64))
  pass.end()
  enc.copyBufferToBuffer(dstBuf, 0, readBuf, 0, n * 16)
  device.queue.submit([enc.finish()])
  const err = await device.popErrorScope()
  if (err) throw Error('WebGPU validation: ' + err.message)
  await readBuf.mapAsync(GPUMapMode.READ)
  const raw = new Float32Array(readBuf.getMappedRange().slice(0))
  readBuf.unmap()
  const out = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) out[i * 3 + c] = raw[i * 4 + c]
  return out
}

module.exports = { pack, assembleShader, run, PARAM_BYTES, PARAM_WORDS, W }
