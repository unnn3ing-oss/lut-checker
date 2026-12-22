// WebGPU 影格繪製：yuv422p10le（Y、Cb、Cr 三個平面）→ RGB。係數來自 yuv.js，與參考實作使用同一組算式。
// 每張影格上傳三個 16-bit 紋理（r16uint），著色器用 textureLoad 取值，不做取樣器插值。
(function (root) {
  'use strict'
  const Yuv = root.CglYuv

  const SHADER = `
struct U { lev: vec4f, coef: vec4f };
@group(0) @binding(0) var yt: texture_2d<u32>;
@group(0) @binding(1) var bt: texture_2d<u32>;
@group(0) @binding(2) var rt: texture_2d<u32>;
@group(0) @binding(3) var<uniform> u: U;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let at = vec2u(p.xy);
  let c = vec2u(at.x / 2u, at.y);
  let y = (f32(textureLoad(yt, at, 0).r) - u.lev.x) * u.lev.y;
  let cb = (f32(textureLoad(bt, c, 0).r) - u.lev.w) * u.lev.z;
  let cr = (f32(textureLoad(rt, c, 0).r) - u.lev.w) * u.lev.z;
  let r = clamp(y + u.coef.x * cr, 0.0, 1.0);
  let g = clamp(y - u.coef.y * cb - u.coef.z * cr, 0.0, 1.0);
  let b = clamp(y + u.coef.w * cb, 0.0, 1.0);
  return vec4f(r, g, b, 1.0);
}`

  // 建立 WebGPU 繪製器。沒有 WebGPU 時丟出例外（呼叫端改用靜態畫格）。
  // onLost(reason)：裝置遺失時呼叫（例如 GPU 行程重啟），呼叫端決定停止播放與重建。
  async function create(canvas, { onLost } = {}) {
    if (!root.navigator || !root.navigator.gpu) throw new Error('此環境沒有 WebGPU')
    const adapter = await root.navigator.gpu.requestAdapter()
    if (!adapter) throw new Error('找不到可用的 WebGPU 轉接器')
    const device = await adapter.requestDevice()
    const module = device.createShaderModule({ code: SHADER })
    const pipelines = new Map()
    const pipelineFor = format => {
      if (!pipelines.has(format)) {
        pipelines.set(format, device.createRenderPipeline({
          layout: 'auto',
          vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fs', targets: [{ format }] },
          primitive: { topology: 'triangle-list' },
        }))
      }
      return pipelines.get(format)
    }
    const uniform = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const context = canvas.getContext('webgpu')
    const format = root.navigator.gpu.getPreferredCanvasFormat()
    context.configure({ device, format, alphaMode: 'opaque' })

    let W = 0, H = 0, planes = null, bind = null, bindFormat = null
    let lost = null
    device.lost.then(info => {
      lost = info.message || info.reason || 'unknown'
      if (onLost) onLost(lost)
    })

    // 尺寸改變時重建紋理（Y 為 W×H，Cb、Cr 為 W/2×H）
    function ensure(width, height) {
      if (width === W && height === H && planes) return
      if (planes) planes.forEach(t => t.destroy())
      W = width; H = height
      planes = [[W, H], [W / 2, H], [W / 2, H]].map(([w, h]) => device.createTexture({
        size: [w, h], format: 'r16uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      }))
      bind = null
    }
    function bindGroup(pipe) {
      if (!bind || bindFormat !== pipe) {
        bind = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: planes[0].createView() },
            { binding: 1, resource: planes[1].createView() },
            { binding: 2, resource: planes[2].createView() },
            { binding: 3, resource: { buffer: uniform } },
          ],
        })
        bindFormat = pipe
      }
      return bind
    }

    // 設定色彩範圍與矩陣（開始播放或換來源時呼叫一次）
    function setColour({ range, space, height }) {
      const u = Yuv.uniformsFor({ range, space, height })
      device.queue.writeBuffer(uniform, 0, new Float32Array([...u.lev, ...u.coef]))
    }

    // 上傳一張 yuv422p10le 影格（buf 為 Y、Cb、Cr 連續排列的 16-bit 小端序資料）
    function upload(buf, width, height) {
      ensure(width, height)
      const bytes = new Uint8Array(buf.buffer || buf, buf.byteOffset || 0, buf.byteLength)
      let offset = 0
      for (const t of planes) {
        const w = t.width, h = t.height
        device.queue.writeTexture({ texture: t }, bytes, { offset, bytesPerRow: w * 2, rowsPerImage: h }, [w, h])
        offset += w * h * 2
      }
    }

    // 把目前紋理畫到畫布（或指定的紋理格式，供讀回測試用）
    function draw(target, pipeFormat) {
      const pipe = pipelineFor(pipeFormat)
      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bindGroup(pipe))
      pass.draw(3)
      pass.end()
      device.queue.submit([enc.finish()])
    }
    function present() {
      if (!planes) return
      draw(context.getCurrentTexture().createView(), format)
    }

    // 讀回目前畫面（RGBA8，給測試比對用）。
    async function readback() {
      const target = device.createTexture({ size: [W, H], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      draw(target.createView(), 'rgba8unorm')
      const bytesPerRow = Math.ceil((W * 4) / 256) * 256
      const buf = device.createBuffer({ size: bytesPerRow * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: target }, { buffer: buf, bytesPerRow }, [W, H])
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const padded = new Uint8Array(buf.getMappedRange())
      const out = new Uint8Array(W * H * 4)
      for (let y = 0; y < H; y++) out.set(padded.subarray(y * bytesPerRow, y * bytesPerRow + W * 4), y * W * 4)
      buf.unmap()
      buf.destroy()
      target.destroy()
      return out
    }

    return { setColour, upload, present, readback, lostReason: () => lost, size: () => [W, H] }
  }

  const api = { create, SHADER }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.CglGpu = api
})(typeof window !== 'undefined' ? window : globalThis)
