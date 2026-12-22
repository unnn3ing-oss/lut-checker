// WebGPU 繪製（影片與靜態畫格共用同一條路徑）。
//   1. upload：yuv422p10le（Y、Cb、Cr 三個平面）→ R'G'B'（浮點，不裁切）。
//   2. present：未確認輸入或按住看原始時直接顯示；確認後先經 core/color 的 pipeline.wgsl（含 aces2.wgsl）。
//   3. 顯示前才裁切到 0–1。
// 暫停的畫格與播放畫格都保留在 GPU 紋理裡，調整參數只重跑第 2、3 步，不重新解碼。
// 著色器與參數由主程序提供（core/color 的 WGSL 與 pack()）；這裡不做色彩計算。
(function (root) {
  'use strict'
  const Yuv = root.CglYuv

  // 1. YUV 10-bit → R'G'B' 浮點（與 app/yuv.js 的係數相同，不裁切）
  const YUV_SHADER = `
struct U { lev: vec4f, coef: vec4f };
struct Dims { w: u32, h: u32, pad0: u32, pad1: u32 };
@group(0) @binding(0) var yt: texture_2d<u32>;
@group(0) @binding(1) var bt: texture_2d<u32>;
@group(0) @binding(2) var rt: texture_2d<u32>;
@group(0) @binding(3) var<uniform> u: U;
@group(0) @binding(4) var<storage, read_write> outb: array<vec4f>;
@group(0) @binding(5) var<uniform> dims: Dims;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= dims.w || gid.y >= dims.h) { return; }
  let c = vec2u(gid.x / 2u, gid.y);
  let y = (f32(textureLoad(yt, gid.xy, 0).r) - u.lev.x) * u.lev.y;
  let cb = (f32(textureLoad(bt, c, 0).r) - u.lev.w) * u.lev.z;
  let cr = (f32(textureLoad(rt, c, 0).r) - u.lev.w) * u.lev.z;
  outb[gid.y * dims.w + gid.x] = vec4f(y + u.coef.x * cr, y - u.coef.y * cb - u.coef.z * cr, y + u.coef.w * cb, 1.0);
}`

  // 3. 顯示：讀取浮點緩衝，只在這裡裁切到 0–1
  const PRESENT_SHADER = `
struct Dims { w: u32, h: u32, pad0: u32, pad1: u32 };
@group(0) @binding(0) var<storage, read> src: array<vec4f>;
@group(0) @binding(1) var<uniform> dims: Dims;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let i = u32(p.y) * dims.w + u32(p.x);
  return vec4f(clamp(src[i].xyz, vec3f(0.0), vec3f(1.0)), 1.0);
}`

  // shaders：{ aces, pipeline, textures }（主程序讀入的 core/color/gpu 內容）
  async function create(canvas, { onLost, shaders } = {}) {
    if (!root.navigator || !root.navigator.gpu) throw new Error('此環境沒有 WebGPU')
    const adapter = await root.navigator.gpu.requestAdapter()
    if (!adapter) throw new Error('找不到可用的 WebGPU 轉接器')
    const device = await adapter.requestDevice()
    const context = canvas.getContext('webgpu')
    const format = root.navigator.gpu.getPreferredCanvasFormat()
    context.configure({ device, format, alphaMode: 'opaque' })

    const SU = GPUBufferUsage.STORAGE, UU = GPUBufferUsage.UNIFORM
    device.pushErrorScope('validation')
    const yuvPipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: YUV_SHADER }), entryPoint: 'main' } })
    const gradePipe = shaders && shaders.pipeline
      ? device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: shaders.aces + '\n' + shaders.pipeline }), entryPoint: 'main' } })
      : null
    const presentModule = device.createShaderModule({ code: PRESENT_SHADER })
    const err = await device.popErrorScope()
    if (err) throw new Error('著色器編譯失敗：' + err.message)

    // ACES 2.0 查表紋理（綁定 0、1），與 core/color/gpu/gpu.js 相同的排列
    const lookup = gradePipe && shaders.textures.slice(0, 2).map(t => {
      const tex = device.createTexture({ size: [t.width, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      const px = new Float32Array(t.width * 4)
      for (let i = 0; i < t.width; i++) for (let c = 0; c < t.channels; c++) px[i * 4 + c] = t.values[i * t.channels + c]
      device.queue.writeTexture({ texture: tex }, px, { bytesPerRow: t.width * 16 }, [t.width, 1])
      return tex.createView()
    })

    const uYuv = device.createBuffer({ size: 32, usage: UU | GPUBufferUsage.COPY_DST })
    let pBuf = null // 參數（大小由 setGrade 決定）
    let lutBuf = device.createBuffer({ size: 16, usage: SU | GPUBufferUsage.COPY_DST })
    let lutKey = 'none' // GPU 上目前的 LUT；'none' 表示沒有 LUT（著色器不讀取 LUT 緩衝）
    const presentPipes = new Map()
    const presentPipe = fmt => {
      if (!presentPipes.has(fmt)) {
        presentPipes.set(fmt, device.createRenderPipeline({
          layout: 'auto',
          vertex: { module: presentModule, entryPoint: 'vs' },
          fragment: { module: presentModule, entryPoint: 'fs', targets: [{ format: fmt }] },
          primitive: { topology: 'triangle-list' },
        }))
      }
      return presentPipes.get(fmt)
    }

    let W = 0, H = 0, planes = null, bufA = null, bufB = null, dimsBuf = null
    let frame = false, gradeReady = false
    let lost = null
    device.lost.then(info => {
      lost = info.message || info.reason || 'unknown'
      if (onLost) onLost(lost)
    })

    // 尺寸改變時重建紋理與緩衝（Y 為 W×H，Cb、Cr 為 W/2×H；浮點緩衝為 W×H×16 位元組）
    function ensure(width, height) {
      if (width === W && height === H && planes) return
      if (planes) { planes.forEach(t => t.destroy()); bufA.destroy(); bufB.destroy(); dimsBuf.destroy() }
      W = width; H = height
      planes = [[W, H], [W / 2, H], [W / 2, H]].map(([w, h]) => device.createTexture({
        size: [w, h], format: 'r16uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      }))
      bufA = device.createBuffer({ size: W * H * 16, usage: SU | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
      bufB = device.createBuffer({ size: W * H * 16, usage: SU | GPUBufferUsage.COPY_SRC })
      dimsBuf = device.createBuffer({ size: 16, usage: UU | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(dimsBuf, 0, new Uint32Array([W, H, 0, 0]))
      frame = false
    }

    // 色彩範圍與矩陣（開始播放或換來源時呼叫一次）
    function setColour({ range, space, height }) {
      const u = Yuv.uniformsFor({ range, space, height })
      device.queue.writeBuffer(uYuv, 0, new Float32Array([...u.lev, ...u.coef]))
    }

    // 上傳一張 yuv422p10le 影格並轉成 R'G'B' 浮點（buf 為 Y、Cb、Cr 連續排列的 16-bit 小端序資料）
    function upload(buf, width, height) {
      ensure(width, height)
      const bytes = new Uint8Array(buf.buffer || buf, buf.byteOffset || 0, buf.byteLength)
      let offset = 0
      for (const t of planes) {
        const w = t.width, h = t.height
        device.queue.writeTexture({ texture: t }, bytes, { offset, bytesPerRow: w * 2, rowsPerImage: h }, [w, h])
        offset += w * h * 2
      }
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(yuvPipe)
      pass.setBindGroup(0, device.createBindGroup({
        layout: yuvPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: planes[0].createView() },
          { binding: 1, resource: planes[1].createView() },
          { binding: 2, resource: planes[2].createView() },
          { binding: 3, resource: { buffer: uYuv } },
          { binding: 4, resource: { buffer: bufA } },
          { binding: 5, resource: { buffer: dimsBuf } },
        ],
      }))
      pass.dispatchWorkgroups(Math.ceil(W / 8), Math.ceil(H / 8))
      pass.end()
      device.queue.submit([enc.finish()])
      frame = true
    }

    // 測試用：直接寫入 R'G'B' 浮點（每像素 3 個值），跳過 YUV 轉換，讓 CPU 參考與 GPU 使用完全相同的輸入。
    function loadRgbForTest(rgb, width, height) {
      ensure(width, height)
      const px = new Float32Array(width * height * 4)
      for (let i = 0; i < width * height; i++) {
        px[i * 4] = rgb[i * 3]; px[i * 4 + 1] = rgb[i * 3 + 1]; px[i * 4 + 2] = rgb[i * 3 + 2]; px[i * 4 + 3] = 1
      }
      device.queue.writeBuffer(bufA, 0, px)
      frame = true
    }

    // 設定調色參數（主程序 pack() 的結果）。luts 只在 LUT 改變時才有；key 為 'none' 時表示 LUT 已移除。lutKey() 回報 GPU 上目前的 LUT。
    function setGrade({ params, luts, lutKey: key }) {
      if (params) {
        if (!pBuf || pBuf.size !== params.byteLength) {
          if (pBuf) pBuf.destroy()
          pBuf = device.createBuffer({ size: params.byteLength, usage: UU | GPUBufferUsage.COPY_DST })
        }
        device.queue.writeBuffer(pBuf, 0, params)
        gradeReady = true
      }
      if (luts) {
        lutBuf.destroy()
        lutBuf = device.createBuffer({ size: luts.byteLength, usage: SU | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(lutBuf, 0, luts)
        lutKey = key
      } else if (key === 'none') {
        lutKey = 'none'
      }
    }

    function gradeBind() {
      return device.createBindGroup({
        layout: gradePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: lookup[0] },
          { binding: 1, resource: lookup[1] },
          { binding: 2, resource: { buffer: bufA } },
          { binding: 3, resource: { buffer: bufB } },
          { binding: 4, resource: { buffer: lutBuf } },
          { binding: 5, resource: { buffer: pBuf } },
        ],
      })
    }

    // 把目前的畫格編碼到 enc：grade 為 true 且已設定參數時先跑調色，再顯示到 view
    function encodePresent(enc, { grade, view, pipeFormat }) {
      let src = bufA
      if (grade && gradeReady && gradePipe) {
        const pass = enc.beginComputePass()
        pass.setPipeline(gradePipe)
        pass.setBindGroup(0, gradeBind())
        pass.dispatchWorkgroups(Math.ceil((W * H) / 64))
        pass.end()
        src = bufB
      }
      const pipe = presentPipe(pipeFormat)
      const pass = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: src } }, { binding: 1, resource: { buffer: dimsBuf } }],
      }))
      pass.draw(3)
      pass.end()
    }

    // 畫到畫布。grade：是否套用調色（未確認或按住看原始時為 false）
    function present({ grade = false } = {}) {
      if (!frame) return
      const enc = device.createCommandEncoder()
      encodePresent(enc, { grade, view: context.getCurrentTexture().createView(), pipeFormat: format })
      device.queue.submit([enc.finish()])
    }

    // 讀回目前畫面（RGBA8，給測試比對用）。走的是同一個 encodePresent，只是目標換成離線紋理。
    async function readback({ grade = false } = {}) {
      if (!frame) throw new Error('沒有畫格可讀回')
      const target = device.createTexture({ size: [W, H], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const bytesPerRow = Math.ceil((W * 4) / 256) * 256
      const buf = device.createBuffer({ size: bytesPerRow * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      encodePresent(enc, { grade, view: target.createView(), pipeFormat: 'rgba8unorm' })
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

    // 讀回浮點緩衝（測試用）：which 為 'yuv'（R'G'B' 輸入）或 'graded'（調色後，需已 present 過）
    async function readbackFloat(which) {
      const src = which === 'graded' ? bufB : bufA
      const size = W * H * 16
      const buf = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(src, 0, buf, 0, size)
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const out = new Float32Array(buf.getMappedRange().slice(0))
      buf.unmap()
      buf.destroy()
      return out
    }

    // 效能量測（測試用）：連續送出 n 次調色與顯示，等待 GPU 完成後取平均（含排程與同步的牆鐘時間）。
    async function measure(n = 20, { grade = true } = {}) {
      if (!frame) throw new Error('沒有畫格可量測')
      const target = device.createTexture({ size: [W, H], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT })
      const t0 = performance.now()
      for (let i = 0; i < n; i++) {
        const enc = device.createCommandEncoder()
        encodePresent(enc, { grade, view: target.createView(), pipeFormat: 'rgba8unorm' })
        device.queue.submit([enc.finish()])
      }
      await device.queue.onSubmittedWorkDone()
      const ms = (performance.now() - t0) / n
      target.destroy()
      return ms
    }

    return {
      setColour, upload, loadRgbForTest, setGrade, present, readback, readbackFloat, measure,
      hasGrade: () => !!gradePipe, lutKey: () => lutKey,
      lostReason: () => lost, size: () => [W, H], device,
    }
  }

  const api = { create }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.CglGpu = api
})(typeof window !== 'undefined' ? window : globalThis)
