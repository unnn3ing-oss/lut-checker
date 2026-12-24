// WebGPU 繪製（影片與靜態畫格共用同一套著色器）。三種繪製模式：
//   raw   ：未確認輸入或按住看原始。YUV→R'G'B' 後直接顯示（不做調色）。
//   exact ：暫停且穩定的畫格。YUV→R'G'B' →（core/color 的 pipeline.wgsl＋aces2.wgsl，與 CPU 參考相同的算式）→ 顯示。
//   lut   ：播放中與拖曳滑桿時。調色結果先烘焙成 65³ 的 3D 紋理（每次參數改變只烘焙一次，且每個動畫影格最多一次），
//           之後每張畫格在同一個片段著色器裡完成 YUV→R'G'B'、四面體內插、顯示（不經過中間的儲存緩衝）。
// 裁切到 0–1 只在最後顯示時做（與 exact 相同）。烘焙使用同一個 grade 著色器，所以沒有第二份色彩計算。
// 著色器與參數由主程序提供（core/color 的 WGSL 與 pack()）；這裡不做色彩計算。
(function (root) {
  'use strict'
  const Yuv = root.CglYuv

  // LUT 格點數 97³（每軸步長 ≈ 0.0104～0.0125）。烘焙緩衝 97³×16 位元組 ≈ 14.6 MB，遠低於預設儲存緩衝上限。
  // 一維派發 ceil(912673/64) = 14261 組，低於預設每維 65535 上限，不需要分段。
  const LUT_N = 97
  const LUT_POINTS = LUT_N * LUT_N * LUT_N
  // LUT 輸入域（編碼值 E′，R'G'B'）依輸入而定：S-Log3 的合法碼值只落在 0–1；Rec.709 與限制範圍的色度會讓 R'G'B' 略超出，故用 -0.1–1.1。
  const DOMAIN_SLOG = [0, 1], DOMAIN_OTHER = [-0.1, 1.1]
  const domainFor = input => (String(input || '').startsWith('slog3') ? DOMAIN_SLOG : DOMAIN_OTHER)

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

  // 烘焙：把 65³ 的格點結果（grade 著色器的輸出）寫入 3D 紋理，限制在 0–1（顯示前的裁切在這裡先做）
  const STORE_SHADER = `
@group(0) @binding(0) var<storage, read> src: array<vec4f>;
@group(0) @binding(1) var dst: texture_storage_3d<rgba16float, write>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= arrayLength(&src)) { return; }
  let n = ${LUT_N}u;
  let p = vec3u(i % n, (i / n) % n, i / (n * n));
  textureStore(dst, vec3i(p), vec4f(clamp(src[i].xyz, vec3f(0.0), vec3f(1.0)), 1.0));
}`

  // 3. 顯示（exact 與 raw）：讀取浮點緩衝，只在這裡裁切到 0–1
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

  // lut：YUV 直接進入片段著色器，四面體內插 3D 紋理（與 pack 的參數無關，只依賴烘焙結果與 LUT 域）
  const LUT_PRESENT_SHADER = `
struct U { lev: vec4f, coef: vec4f };
struct L { lo: vec4f, scale: vec4f };
@group(0) @binding(0) var yt: texture_2d<u32>;
@group(0) @binding(1) var bt: texture_2d<u32>;
@group(0) @binding(2) var rt: texture_2d<u32>;
@group(0) @binding(3) var<uniform> u: U;
@group(0) @binding(4) var lut: texture_3d<f32>;
@group(0) @binding(5) var<uniform> lp: L;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}

// 四面體內插：f1 ≥ f2 ≥ f3 為排序後的分數，e1、e2 為對應的座標軸單位向量
fn tet3(b: vec3i, f1: f32, f2: f32, f3: f32, e1: vec3i, e2: vec3i) -> vec3f {
  let c0 = textureLoad(lut, b, 0).xyz;
  let c1 = textureLoad(lut, b + e1, 0).xyz;
  let c2 = textureLoad(lut, b + e1 + e2, 0).xyz;
  let c3 = textureLoad(lut, b + vec3i(1, 1, 1), 0).xyz;
  return (1.0 - f1) * c0 + (f1 - f2) * c1 + (f2 - f3) * c2 + f3 * c3;
}

fn lookup(e: vec3f) -> vec3f {
  let t = clamp((e - lp.lo.xyz) * lp.scale.xyz, vec3f(0.0), vec3f(${LUT_N - 1}.0 - 0.0001));
  let b = vec3i(floor(t));
  let f = t - floor(t);
  let X = vec3i(1, 0, 0); let Y = vec3i(0, 1, 0); let Z = vec3i(0, 0, 1);
  if (f.x >= f.y) {
    if (f.y >= f.z) { return tet3(b, f.x, f.y, f.z, X, Y); }
    if (f.x >= f.z) { return tet3(b, f.x, f.z, f.y, X, Z); }
    return tet3(b, f.z, f.x, f.y, Z, X);
  }
  if (f.x >= f.z) { return tet3(b, f.y, f.x, f.z, Y, X); }
  if (f.y >= f.z) { return tet3(b, f.y, f.z, f.x, Y, Z); }
  return tet3(b, f.z, f.y, f.x, Z, Y);
}

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let xy = vec2u(p.xy);
  let y = (f32(textureLoad(yt, xy, 0).r) - u.lev.x) * u.lev.y;
  let c = vec2u(xy.x / 2u, xy.y);
  let cb = (f32(textureLoad(bt, c, 0).r) - u.lev.w) * u.lev.z;
  let cr = (f32(textureLoad(rt, c, 0).r) - u.lev.w) * u.lev.z;
  let e = vec3f(y + u.coef.x * cr, y - u.coef.y * cb - u.coef.z * cr, y + u.coef.w * cb);
  return vec4f(clamp(lookup(e), vec3f(0.0), vec3f(1.0)), 1.0);
}`

  // shaders：{ aces, pipeline, textures }（主程序讀入的 core/color/gpu 內容）
  async function create(canvas, { onLost, shaders } = {}) {
    if (!root.navigator || !root.navigator.gpu) throw new Error('此環境沒有 WebGPU')
    const adapter = await root.navigator.gpu.requestAdapter()
    if (!adapter) throw new Error('找不到可用的 WebGPU 轉接器')
    // 時間戳記查詢（timestamp-query）若可用則使用，否則改用牆鐘時間
    const tsOk = adapter.features && adapter.features.has('timestamp-query')
    const device = await adapter.requestDevice(tsOk ? { requiredFeatures: ['timestamp-query'] } : {})
    const context = canvas.getContext('webgpu')
    const format = root.navigator.gpu.getPreferredCanvasFormat()
    context.configure({ device, format, alphaMode: 'opaque' })

    const SU = GPUBufferUsage.STORAGE, UU = GPUBufferUsage.UNIFORM
    device.pushErrorScope('validation')
    const yuvPipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: YUV_SHADER }), entryPoint: 'main' } })
    const gradePipe = shaders && shaders.pipeline
      ? device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: shaders.aces + '\n' + shaders.pipeline }), entryPoint: 'main' } })
      : null
    const storePipe = gradePipe ? device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: STORE_SHADER }), entryPoint: 'main' } }) : null
    const presentModule = device.createShaderModule({ code: PRESENT_SHADER })
    const lutModule = device.createShaderModule({ code: LUT_PRESENT_SHADER })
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

    // 3D LUT 與格點輸入（格點座標只建立一次）
    const lutTex = storePipe ? device.createTexture({ size: [LUT_N, LUT_N, LUT_N], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING }) : null
    const lutView = lutTex ? lutTex.createView() : null
    const gridIn = storePipe ? device.createBuffer({ size: LUT_POINTS * 16, usage: SU | GPUBufferUsage.COPY_DST }) : null
    const gridOut = storePipe ? device.createBuffer({ size: LUT_POINTS * 16, usage: SU }) : null
    const lpBuf = device.createBuffer({ size: 32, usage: UU | GPUBufferUsage.COPY_DST })
    let domKey = ''
    // 依域重寫格點座標與查表參數；域沒有改變時不做任何事。回傳是否改變。
    function setDomain([lo, hi]) {
      const key = lo + ',' + hi
      if (key === domKey) return false
      domKey = key
      if (!gridIn) return true // 沒有調色著色器：不需要格點
      const g = new Float32Array(LUT_POINTS * 4)
      const step = (hi - lo) / (LUT_N - 1)
      for (let i = 0; i < LUT_POINTS; i++) {
        const x = i % LUT_N, y = Math.floor(i / LUT_N) % LUT_N, z = Math.floor(i / (LUT_N * LUT_N))
        g[i * 4] = lo + x * step; g[i * 4 + 1] = lo + y * step; g[i * 4 + 2] = lo + z * step; g[i * 4 + 3] = 1
      }
      device.queue.writeBuffer(gridIn, 0, g)
      const sc = (LUT_N - 1) / (hi - lo)
      device.queue.writeBuffer(lpBuf, 0, new Float32Array([lo, lo, lo, 0, sc, sc, sc, 0]))
      return true
    }
    setDomain(DOMAIN_OTHER)

    const uYuv = device.createBuffer({ size: 32, usage: UU | GPUBufferUsage.COPY_DST })
    let pBuf = null // 參數（大小由 setGrade 決定）
    let lutBuf = device.createBuffer({ size: 16, usage: SU | GPUBufferUsage.COPY_DST })
    let lutKey = 'none' // GPU 上目前的 LUT；'none' 表示沒有 LUT（著色器不讀取 LUT 緩衝）
    const presentPipes = new Map(), lutPipes = new Map()
    const bindsPresentFmt = new Map(), bindsLutFmt = new Map()
    const pipeFor = (cache, module, fmt) => {
      if (!cache.has(fmt)) {
        cache.set(fmt, device.createRenderPipeline({
          layout: 'auto',
          vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fs', targets: [{ format: fmt }] },
          primitive: { topology: 'triangle-list' },
        }))
      }
      return cache.get(fmt)
    }

    let W = 0, H = 0, planes = null, bufA = null, bufB = null, dimsBuf = null
    let frame = false, planesValid = false, yuvValid = false, gradeReady = false, lutDirty = true
    let bindsYuv = null
    let lost = null
    device.lost.then(info => {
      lost = info.message || info.reason || 'unknown'
      if (onLost) onLost(lost)
    })

    // 計時：timestamp-query（若可用）或牆鐘時間（onSubmittedWorkDone）。只計 present 路徑的 GPU 工作，不含讀回。
    const timing = { ms: null, n: 0, bakes: 0, source: tsOk ? 'timestamp' : 'wall' }
    const TS_RING = 3
    let qs = null, tsResolve = null, tsRing = [], tsBusy = []
    if (tsOk) {
      qs = device.createQuerySet({ type: 'timestamp', count: 2 })
      tsResolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      for (let i = 0; i < TS_RING; i++) {
        tsRing.push(device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }))
        tsBusy.push(false)
      }
    }
    let wallBusy = false
    const record = ms => {
      timing.ms = timing.ms == null ? ms : timing.ms * 0.8 + ms * 0.2
      timing.n++
    }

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
      bindsYuv = null; bindsLutFmt.clear(); bindsPresentFmt.clear()
      frame = false
    }

    // 色彩範圍與矩陣（開始播放或換來源時呼叫一次）
    function setColour({ range, space, height }) {
      const u = Yuv.uniformsFor({ range, space, height })
      device.queue.writeBuffer(uYuv, 0, new Float32Array([...u.lev, ...u.coef]))
    }

    // 上傳一張 yuv422p10le 影格（只寫入三個平面；YUV 轉換在需要時才做，lut 模式不需要）
    function upload(buf, width, height) {
      ensure(width, height)
      const bytes = new Uint8Array(buf.buffer || buf, buf.byteOffset || 0, buf.byteLength)
      let offset = 0
      for (const t of planes) {
        const w = t.width, h = t.height
        device.queue.writeTexture({ texture: t }, bytes, { offset, bytesPerRow: w * 2, rowsPerImage: h }, [w, h])
        offset += w * h * 2
      }
      frame = true; planesValid = true; yuvValid = false
    }

    // 測試用：直接寫入 R'G'B' 浮點（每像素 3 個值），跳過 YUV 轉換，讓 CPU 參考與 GPU 使用完全相同的輸入。
    function loadRgbForTest(rgb, width, height) {
      ensure(width, height)
      const px = new Float32Array(width * height * 4)
      for (let i = 0; i < width * height; i++) {
        px[i * 4] = rgb[i * 3]; px[i * 4 + 1] = rgb[i * 3 + 1]; px[i * 4 + 2] = rgb[i * 3 + 2]; px[i * 4 + 3] = 1
      }
      device.queue.writeBuffer(bufA, 0, px)
      frame = true; planesValid = false; yuvValid = true
    }

    // 照片：16-bit 碼值（RGB，0–65535）正規化為 0–1 後寫入輸入緩衝。sRGB 為編碼值，RAW 為線性值（與 core/color 的 srgb／raw 輸入相同）。
    // 照片沒有 YUV 平面，因此只走精確路徑（exact）；拖曳時也一樣。
    function loadPhoto(codes, width, height) {
      ensure(width, height)
      const n = width * height
      const px = new Float32Array(n * 4)
      const k = 1 / 65535
      for (let i = 0; i < n; i++) {
        px[i * 4] = codes[i * 3] * k; px[i * 4 + 1] = codes[i * 3 + 1] * k; px[i * 4 + 2] = codes[i * 3 + 2] * k; px[i * 4 + 3] = 1
      }
      device.queue.writeBuffer(bufA, 0, px)
      frame = true; planesValid = false; yuvValid = true
    }

    // 設定調色參數（主程序 pack() 的結果）。luts 只在 LUT 改變時才有；key 為 'none' 時表示 LUT 已移除。
    // 參數或 LUT 改變時只標記需要重新烘焙；實際烘焙在下一次以 lut 模式繪製時做（每張畫面最多一次）。
    function setGrade({ params, luts, lutKey: key, lutDomain = null }) {
      if (lutDomain && setDomain(lutDomain)) lutDirty = true
      if (params) {
        if (!pBuf || pBuf.size !== params.byteLength) {
          if (pBuf) pBuf.destroy()
          pBuf = device.createBuffer({ size: params.byteLength, usage: UU | GPUBufferUsage.COPY_DST })
        }
        device.queue.writeBuffer(pBuf, 0, params)
        gradeReady = true
        lutDirty = true
      }
      if (luts) {
        lutBuf.destroy()
        lutBuf = device.createBuffer({ size: luts.byteLength, usage: SU | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(lutBuf, 0, luts)
        lutKey = key
        lutDirty = true
      } else if (key === 'none') {
        if (lutKey !== 'none') lutDirty = true
        lutKey = 'none'
      }
    }

    function gradeBind(src, dst) {
      return device.createBindGroup({
        layout: gradePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: lookup[0] },
          { binding: 1, resource: lookup[1] },
          { binding: 2, resource: { buffer: src } },
          { binding: 3, resource: { buffer: dst } },
          { binding: 4, resource: { buffer: lutBuf } },
          { binding: 5, resource: { buffer: pBuf } },
        ],
      })
    }

    // 烘焙：格點 → grade 著色器（同一組參數）→ 3D 紋理。只在 lutDirty 時執行。
    function encodeBake(enc) {
      const g = enc.beginComputePass()
      g.setPipeline(gradePipe)
      g.setBindGroup(0, gradeBind(gridIn, gridOut))
      g.dispatchWorkgroups(Math.ceil(LUT_POINTS / 64))
      g.end()
      const s = enc.beginComputePass()
      s.setPipeline(storePipe)
      s.setBindGroup(0, device.createBindGroup({
        layout: storePipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: gridOut } }, { binding: 1, resource: lutView }],
      }))
      s.dispatchWorkgroups(Math.ceil(LUT_POINTS / 64))
      s.end()
      lutDirty = false
      timing.bakes++
    }

    function lutBind(pipe, fmt) {
      if (!bindsLutFmt.has(fmt)) {
        bindsLutFmt.set(fmt, device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: planes[0].createView() },
            { binding: 1, resource: planes[1].createView() },
            { binding: 2, resource: planes[2].createView() },
            { binding: 3, resource: { buffer: uYuv } },
            { binding: 4, resource: lutView },
            { binding: 5, resource: { buffer: lpBuf } },
          ],
        }))
      }
      return bindsLutFmt.get(fmt)
    }

    function presentBind(pipe, fmt, src) {
      let m = bindsPresentFmt.get(fmt)
      if (!m) bindsPresentFmt.set(fmt, m = new Map())
      let b = m.get(src)
      if (!b) {
        b = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: src } }, { binding: 1, resource: { buffer: dimsBuf } }],
        })
        m.set(src, b)
      }
      return b
    }

    // 有效模式：沒有參數或沒有 LUT 資料時，lut 與 exact 都退回 raw；lut 另需要 YUV 平面（測試用的 RGB 上傳沒有平面）。
    function effectiveMode(mode) {
      if (mode === 'raw' || !gradeReady || !gradePipe) return 'raw'
      if (mode === 'lut' && !planesValid) return 'exact'
      return mode
    }

    // 把目前的畫格編碼到 enc。ts：為 true 時把第一個與最後一個 pass 的時間戳記寫入 ts 槽位。
    function encodeFrame(enc, { mode, view, pipeFormat, ts = null }) {
      const eff = effectiveMode(mode)
      const baking = eff === 'lut' && lutDirty
      const steps = []
      if (eff === 'lut' && lutDirty) steps.push('bake')
      if (eff === 'lut') steps.push('lutRender')
      else {
        if (!yuvValid) steps.push('yuv')
        if (eff === 'exact') steps.push('grade')
        steps.push('render')
      }
      // 只有第一個與最後一個 pass 需要時間戳記；中間的 pass 不帶 timestampWrites（兩個索引都未定義會使命令緩衝失效）
      const tsFor = i => {
        if (!ts || (i !== 0 && i !== steps.length - 1)) return undefined
        return {
          querySet: qs,
          beginningOfPassWriteIndex: i === 0 ? 0 : undefined,
          endOfPassWriteIndex: i === steps.length - 1 ? 1 : undefined,
        }
      }
      steps.forEach((kind, i) => {
        if (kind === 'bake') { encodeBake(enc); return }
        if (kind === 'yuv') {
          const pass = enc.beginComputePass({ timestampWrites: tsFor(i) })
          encodeYuvPass(pass)
          pass.end()
          yuvValid = true
          return
        }
        if (kind === 'grade') {
          const pass = enc.beginComputePass({ timestampWrites: tsFor(i) })
          pass.setPipeline(gradePipe)
          pass.setBindGroup(0, gradeBind(bufA, bufB))
          pass.dispatchWorkgroups(Math.ceil((W * H) / 64))
          pass.end()
          return
        }
        const isLut = kind === 'lutRender'
        const pipe = isLut ? pipeFor(lutPipes, lutModule, pipeFormat) : pipeFor(presentPipes, presentModule, pipeFormat)
        const pass = enc.beginRenderPass({
          colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
          timestampWrites: tsFor(i),
        })
        pass.setPipeline(pipe)
        pass.setBindGroup(0, isLut ? lutBind(pipe, pipeFormat) : presentBind(pipe, pipeFormat, eff === 'exact' ? bufB : bufA))
        pass.draw(3)
        pass.end()
      })
      return baking
    }

    // YUV 計算的 pass（encodeFrame 與 readbackFloat 共用）
    function encodeYuvPass(pass) {
      pass.setPipeline(yuvPipe)
      pass.setBindGroup(0, bindsYuv || (bindsYuv = device.createBindGroup({
        layout: yuvPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: planes[0].createView() },
          { binding: 1, resource: planes[1].createView() },
          { binding: 2, resource: planes[2].createView() },
          { binding: 3, resource: { buffer: uYuv } },
          { binding: 4, resource: { buffer: bufA } },
          { binding: 5, resource: { buffer: dimsBuf } },
        ],
      })))
      pass.dispatchWorkgroups(Math.ceil(W / 8), Math.ceil(H / 8))
    }

    // 畫到畫布。mode：'raw'、'exact'、'lut'；舊呼叫方式 { grade: true } 等同 exact。
    function present({ grade = false, mode } = {}) {
      if (!frame) return
      const m = mode || (grade ? 'exact' : 'raw')
      // 烘焙的那一張不計入 GPU 時間（烘焙是一次性工作，不是每張畫面的成本）
      const baking = effectiveMode(m) === 'lut' && lutDirty
      const useTs = !baking && !!qs && tsRing.some((_, i) => !tsBusy[i])
      const slot = useTs ? tsBusy.indexOf(false) : -1
      const enc = device.createCommandEncoder()
      encodeFrame(enc, { mode: m, view: context.getCurrentTexture().createView(), pipeFormat: format, ts: slot >= 0 })
      if (slot >= 0) {
        enc.resolveQuerySet(qs, 0, 2, tsResolve, 0)
        enc.copyBufferToBuffer(tsResolve, 0, tsRing[slot], 0, 16)
        tsBusy[slot] = true
      }
      device.queue.submit([enc.finish()])
      if (slot >= 0) {
        tsRing[slot].mapAsync(GPUMapMode.READ).then(() => {
          const t = new BigUint64Array(tsRing[slot].getMappedRange().slice(0))
          tsRing[slot].unmap()
          tsBusy[slot] = false
          if (t[1] > t[0]) record(Number(t[1] - t[0]) / 1e6)
        }).catch(() => { tsBusy[slot] = false })
      } else if (!wallBusy && !baking) {
        // 沒有時間戳記時：以牆鐘時間量測（最多一個進行中，避免累積）
        wallBusy = true
        const t0 = performance.now()
        device.queue.onSubmittedWorkDone().then(() => { record(performance.now() - t0); wallBusy = false })
      }
    }

    // 讀回目前畫面（RGBA8，給測試比對用）。走的是同一個 encodeFrame，只是目標換成離線紋理。
    async function readback({ grade = false, mode } = {}) {
      if (!frame) throw new Error('沒有畫格可讀回')
      const target = device.createTexture({ size: [W, H], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const bytesPerRow = Math.ceil((W * 4) / 256) * 256
      const buf = device.createBuffer({ size: bytesPerRow * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      encodeFrame(enc, { mode: mode || (grade ? 'exact' : 'raw'), view: target.createView(), pipeFormat: 'rgba8unorm' })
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
      const enc = device.createCommandEncoder()
      if (which === 'yuv' && !yuvValid && planesValid) {
        const pass = enc.beginComputePass()
        encodeYuvPass(pass)
        pass.end()
        yuvValid = true
      }
      const src = which === 'graded' ? bufB : bufA
      const size = W * H * 16
      const buf = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      enc.copyBufferToBuffer(src, 0, buf, 0, size)
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const out = new Float32Array(buf.getMappedRange().slice(0))
      buf.unmap()
      buf.destroy()
      return out
    }

    // 效能量測（測試用）：連續送出 n 次，等待 GPU 完成後取平均（含排程與同步的牆鐘時間）。mode 同 present。
    async function measure(n = 20, { grade = true, mode } = {}) {
      if (!frame) throw new Error('沒有畫格可量測')
      const target = device.createTexture({ size: [W, H], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT })
      const m = mode || (grade ? 'exact' : 'raw')
      const t0 = performance.now()
      for (let i = 0; i < n; i++) {
        const enc = device.createCommandEncoder()
        encodeFrame(enc, { mode: m, view: target.createView(), pipeFormat: 'rgba8unorm' })
        device.queue.submit([enc.finish()])
      }
      await device.queue.onSubmittedWorkDone()
      const ms = (performance.now() - t0) / n
      target.destroy()
      return ms
    }

    // 在錯誤範圍內執行一段 GPU 工作（匯出分段用）：驗證錯誤或記憶體不足都會丟出例外，不會靜默失敗
    async function scoped(fn) {
      device.pushErrorScope('validation')
      device.pushErrorScope('out-of-memory')
      let r
      try { r = await fn() } catch (err) {
        await device.popErrorScope(); await device.popErrorScope()
        throw err
      }
      const oom = await device.popErrorScope()
      const val = await device.popErrorScope()
      const e = oom || val
      if (e) throw new Error('GPU 錯誤：' + (e.message || e.constructor.name))
      return r
    }

    return {
      scoped, setColour, upload, loadRgbForTest, loadPhoto, setGrade, present, readback, readbackFloat, measure, destroy: () => device.destroy(),
      hasGrade: () => !!gradePipe, lutKey: () => lutKey, lutN: LUT_N, lutDomain: () => domKey.split(',').map(Number),
      // 診斷：present 的 GPU 時間（毫秒，指數平滑）與來源（timestamp 或 wall）
      stats: () => ({ ms: timing.ms, n: timing.n, bakes: timing.bakes, source: timing.source }),
      lostReason: () => lost, size: () => [W, H], device, domainFor,
    }
  }

  const api = { create, domainFor, DOMAIN_SLOG, DOMAIN_OTHER, LUT_N }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.CglGpu = api
})(typeof window !== 'undefined' ? window : globalThis)
