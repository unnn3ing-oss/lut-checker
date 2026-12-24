'use strict'
// Runs shader.wgsl on the current GPU and compares against the OCIO CPU reference (10-bit code values).
async function runAces2(device, shader, data) {
  const n = data.input.length / 3
  const make = (size, usage) => device.createBuffer({ size, usage })
  const src = new Float32Array(n * 4)
  for (let i = 0; i < n; i++) src.set(data.input.slice(i * 3, i * 3 + 3), i * 4)
  const inBuf = make(src.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
  const outBuf = make(src.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC)
  const readBuf = make(src.byteLength, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST)
  device.queue.writeBuffer(inBuf, 0, src)
  const entries = data.textures.map(t => {
    const tex = device.createTexture({ size: [t.width, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const px = new Float32Array(t.width * 4)
    for (let i = 0; i < t.width; i++) for (let c = 0; c < t.channels; c++) px[i * 4 + c] = t.values[i * t.channels + c]
    device.queue.writeTexture({ texture: tex }, px, { bytesPerRow: t.width * 16 }, [t.width, 1])
    return { binding: t.binding, resource: tex.createView() }
  })
  const k = data.textures.length
  entries.push({ binding: k, resource: { buffer: inBuf } }, { binding: k + 1, resource: { buffer: outBuf } })
  device.pushErrorScope('validation')
  const module = device.createShaderModule({ code: shader })
  const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module } })
  const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries })
  const enc = device.createCommandEncoder()
  const pass = enc.beginComputePass()
  pass.setPipeline(pipeline); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(Math.ceil(n / 64)); pass.end()
  enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, src.byteLength)
  device.queue.submit([enc.finish()])
  const error = await device.popErrorScope()
  if (error) throw Error(error.message)
  await readBuf.mapAsync(GPUMapMode.READ)
  const out = new Float32Array(readBuf.getMappedRange().slice(0))
  readBuf.unmap()
  const result = {}
  let start = 0
  for (const [name, count] of Object.entries(data.groups)) {
    const errors = []
    for (let i = start; i < start + count; i++) {
      let e = 0
      // compare what reaches the display: values clamped to 0..1
      for (let c = 0; c < 3; c++) {
        const a = Math.min(1, Math.max(0, out[i * 4 + c])), b = Math.min(1, Math.max(0, data.reference[i * 3 + c]))
        const d = Math.abs(a - b) * 1023
        e = Number.isFinite(d) ? Math.max(e, d) : Infinity
      }
      errors.push(e)
    }
    start += count
    errors.sort((a, b) => a - b)
    result[name] = { samples: count, max: errors[count - 1], p99: errors[Math.ceil(count * 0.99) - 1], over1: errors.filter(e => e > 1).length }
  }
  result.pass = result.main.over1 === 0 && result.neutral.over1 === 0
  return result
}
