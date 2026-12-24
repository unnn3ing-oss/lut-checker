'use strict'
// 測試用 renderer（Electron，contextIsolation 關閉，只供測試）。
// 比對 app/gpu.js 的實際繪製路徑（yuv422p10le 上傳、調色、顯示與讀回）與 core/color 的 CPU 參考、以及 core/color/gpu 的 WGSL 參考。
// 參數走 app/colorcore.js 的 frameState（與主程序相同），所以測的是 app 實際使用的參數。
const fs = require('fs')
const os = require('os')
const path = require('path')
const { ipcRenderer } = require('electron')

window.CglYuv = require('../yuv.js')
const CglGpu = require('../gpu.js')
const CC = require('../colorcore.js')
const CORE = path.join(__dirname, '..', '..', 'core', 'color')
const CGPU = require(path.join(CORE, 'gpu', 'gpu.js'))
const LUTM = require(path.join(CORE, 'lut.js'))
const PIPE = require(path.join(CORE, 'pipeline.js'))
const RANGE = require(path.join(CORE, 'range.js'))

const read = (...p) => fs.readFileSync(path.join(CORE, ...p), 'utf8')
const shaders = {
  aces: read('gpu', 'aces2.wgsl'),
  pipeline: read('gpu', 'pipeline.wgsl'),
  textures: JSON.parse(read('gpu', 'aces2-textures.json')),
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cgl-gpu-test-'))
const lutRef = JSON.parse(read('reference', 'lut-tetrahedral.json'))
const lutFile = path.join(TMP, 'ref.cube')
fs.writeFileSync(lutFile, lutRef.cube)
const LUT = LUTM.parseCube(lutRef.cube)
// 與主程序相同的檔案識別（大小、修改時間、SHA-256），LUT 紀錄才會被套用
const lutRec = (cls, space) => {
  const st = fs.statSync(lutFile)
  return { path: lutFile, name: 'ref.cube', size: st.size, mtimeMs: st.mtimeMs, sha256: require('crypto').createHash('sha256').update(fs.readFileSync(lutFile)).digest('hex'), cls, space }
}

function rng(seed) {
  let s = seed >>> 0
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 }
}

// yuv422p10le 測試畫格：先產生範圍內的 R'G'B'（0–1），再換成 YUV（4:2:2，色度取水平兩點平均）並量化成 10-bit 碼值。
// 矩陣依 space：bt709 或 smpte170m（bt601）。這樣解碼後的 R'G'B' 大多落在 0–1，CPU 參考的量化不會截斷。
function makeYuv(W, H, range, seed, space = 'bt709') {
  const r = rng(seed)
  const k = space === 'smpte170m' ? { kr: 0.299, kb: 0.114 } : { kr: 0.2126, kb: 0.0722 }
  const kg = 1 - k.kr - k.kb
  const rgb = new Float64Array(W * H * 3)
  for (let i = 0; i < rgb.length; i++) rgb[i] = 0.05 + 0.9 * r()
  const Y = new Uint16Array(W * H), Cb = new Uint16Array((W / 2) * H), Cr = new Uint16Array((W / 2) * H)
  const yq = v => Math.min(range === 'pc' ? 1023 : 940, Math.max(range === 'pc' ? 0 : 64, Math.round(range === 'pc' ? v * 1023 : 64 + v * 876)))
  const cq = v => Math.min(range === 'pc' ? 1023 : 960, Math.max(range === 'pc' ? 0 : 64, Math.round(range === 'pc' ? 512 + v * 1023 : 512 + v * 896)))
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 3
    const R = rgb[o], G = rgb[o + 1], B = rgb[o + 2]
    Y[y * W + x] = yq(k.kr * R + kg * G + k.kb * B)
    if (x % 2 === 0) {
      const o2 = o + 3 * (x + 1 < W ? 1 : 0)
      const Rm = (R + rgb[o2]) / 2, Gm = (G + rgb[o2 + 1]) / 2, Bm = (B + rgb[o2 + 2]) / 2
      const Ym = k.kr * Rm + kg * Gm + k.kb * Bm
      const c = y * (W / 2) + x / 2
      Cb[c] = cq((Bm - Ym) / (2 * (1 - k.kb)))
      Cr[c] = cq((Rm - Ym) / (2 * (1 - k.kr)))
    }
  }
  const all = new Uint16Array(Y.length + Cb.length + Cr.length)
  all.set(Y, 0); all.set(Cb, Y.length); all.set(Cr, Y.length + Cb.length)
  return { W, H, range, space, Y, Cb, Cr, bytes: new Uint8Array(all.buffer) }
}

// 未截斷的 R'G'B'（與 GPU 第一步相同的算式，直接以浮點計算）
function srcRgb(f, space) {
  const u = window.CglYuv.uniformsFor({ range: f.range, space, height: f.H })
  const out = new Float64Array(f.W * f.H * 3)
  for (let y = 0; y < f.H; y++) for (let x = 0; x < f.W; x++) {
    const yy = (f.Y[y * f.W + x] - u.lev[0]) * u.lev[1]
    const c = y * (f.W / 2) + (x >> 1)
    const cb = (f.Cb[c] - u.lev[3]) * u.lev[2], cr = (f.Cr[c] - u.lev[3]) * u.lev[2]
    const o = (y * f.W + x) * 3
    out[o] = yy + u.coef[0] * cr
    out[o + 1] = yy - u.coef[1] * cb - u.coef[2] * cr
    out[o + 2] = yy + u.coef[3] * cb
  }
  return out
}
const to8 = v => Math.round(Math.min(1, Math.max(0, v)) * 255)
// 把正規化值換成 10-bit 碼值（供 CPU 參考使用；限制範圍為 64 + v·876）
function codeOf(v, range) {
  const c = range === 'pc' ? Math.round(v * 1023) : Math.round(64 + v * 876)
  return Math.min(1023, Math.max(0, c))
}
// a：讀回的 RGBA（stride 4）；b：RGBA（stride 4）或 RGB（stride 3，CPU 參考）
function maxDiff(a, b, n, sa, sb = 3) {
  let m = 0, over = 0, sum = 0
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) {
    const d = Math.abs(a[i * sa + c] - b[i * sb + c])
    m = Math.max(m, d); sum += d; if (d > 1) over++
  }
  return { max: m, mean: +(sum / (n * 3)).toFixed(4), overOne: over }
}
// 任意 RGB（0–1）→ yuv422p10le（與 makeYuv 相同的量化，色度取水平兩點平均）
function yuvFromRgb(rgb, W, H, range) {
  const k = { kr: 0.2126, kb: 0.0722 }, kg = 1 - k.kr - k.kb
  const Y = new Uint16Array(W * H), Cb = new Uint16Array((W / 2) * H), Cr = new Uint16Array((W / 2) * H)
  const yq = v => Math.min(range === 'pc' ? 1023 : 940, Math.max(range === 'pc' ? 0 : 64, Math.round(range === 'pc' ? v * 1023 : 64 + v * 876)))
  const cq = v => Math.min(range === 'pc' ? 1023 : 960, Math.max(range === 'pc' ? 0 : 64, Math.round(range === 'pc' ? 512 + v * 1023 : 512 + v * 896)))
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 3
    const R = rgb[o], G = rgb[o + 1], B = rgb[o + 2]
    Y[y * W + x] = yq(k.kr * R + kg * G + k.kb * B)
    if (x % 2 === 0) {
      const o2 = o + 3 * (x + 1 < W ? 1 : 0)
      const Rm = (R + rgb[o2]) / 2, Gm = (G + rgb[o2 + 1]) / 2, Bm = (B + rgb[o2 + 2]) / 2
      const Ym = k.kr * Rm + kg * Gm + k.kb * Bm
      const c = y * (W / 2) + x / 2
      Cb[c] = cq((Bm - Ym) / (2 * (1 - k.kb)))
      Cr[c] = cq((Rm - Ym) / (2 * (1 - k.kr)))
    }
  }
  const all = new Uint16Array(Y.length + Cb.length + Cr.length)
  all.set(Y, 0); all.set(Cb, Y.length); all.set(Cr, Y.length + Cb.length)
  return { W, H, range, space: 'bt709', Y, Cb, Cr, bytes: new Uint8Array(all.buffer) }
}

const grade = (input, o = {}) => ({ input, confirmed: o.confirmed !== false, exp: o.exp || 0, shot: o.shot || 5500, k: o.k === undefined ? (o.shot || 5500) : o.k, tint: o.tint || 0, lut: o.lut || null })

async function main() {
  const canvas = document.getElementById('c')
  const gpu = await CglGpu.create(canvas, { shaders })
  const device = gpu.device
  const cache = { files: new Map(), packed: new Map() }
  const cases = []
  const rec = (name, r, extra) => cases.push(Object.assign({ name }, r, extra || {}))

  // 讀回一張（經由 app 的實際繪製路徑）
  const draw = async (f, params, lutsObj, applyGrade) => {
    gpu.setColour({ range: f.range, space: f.space, height: f.H })
    gpu.upload(f.bytes, f.W, f.H)
    if (params) gpu.setGrade({ params: params.params, luts: params.luts, lutKey: params.lutKey })
    return gpu.readback({ grade: !!applyGrade })
  }
  // CPU 參考與 GPU 使用完全相同的輸入：整數碼值經 R.decode 的浮點值直接寫入 GPU（YUV 轉換另外在直通與零調整比對）
  const drawCodes = async (codes, rangeName, params, W, H) => {
    gpu.loadRgbForTest(Float32Array.from(codes, c => RANGE.decode(c, 10, rangeName)), W, H)
    if (params) gpu.setGrade({ params: params.params, luts: params.luts, lutKey: params.lutKey })
    return gpu.readback({ grade: true })
  }
  const gradeState = (g, range = 'full') => { const s = CC.frameState(g, cache, range); if (s.error) throw new Error(s.error); return s }

  // 1. 直通（未確認）＝ YUV→R'G'B' 的 8-bit 顯示，與 CPU 直接計算相同（容許 1/255 的浮點捨入）
  for (const [range, space] of [['tv', 'bt709'], ['pc', 'bt709'], ['tv', 'smpte170m']]) {
    const f = makeYuv(64, 36, range, 7, space)
    const got = await draw(f, null, null, false)
    const want = srcRgb(f, space)
    const n = f.W * f.H
    const a = new Float64Array(n * 3)
    for (let i = 0; i < n * 3; i++) a[i] = to8(want[i])
    rec(`直通：YUV→R'G'B' 8-bit 對 CPU（${range}，${space}）`, maxDiff(got, a, n, 4, 3), { tolerance: 1 })
  }

  // 2. Rec.709 零調整：應與來源相同（1/255 之內）
  {
    const f = makeYuv(64, 36, 'tv', 11)
    const pass = await draw(f, null, null, false)
    const st = gradeState(grade('rec709'))
    const graded = await draw(f, st, null, true)
    rec('Rec.709 零調整 對 來源（tv）', maxDiff(graded, pass, 64 * 36, 4, 4), { tolerance: 1 })
    const f2 = makeYuv(64, 36, 'pc', 12)
    const pass2 = await draw(f2, null, null, false)
    const graded2 = await draw(f2, gradeState(grade('rec709')), null, true)
    rec('Rec.709 零調整 對 來源（pc）', maxDiff(graded2, pass2, 64 * 36, 4, 4), { tolerance: 1 })
  }

  // 3. Rec.709 調整後 對 CPU 參考（8-bit）
  {
    const f = makeYuv(64, 36, 'tv', 21)
    const g = grade('rec709', { exp: 0.5, shot: 5500, k: 4200, tint: 10 })
    const src = srcRgb(f, 'bt709')
    const codes = []
    for (let i = 0; i < 64 * 36 * 3; i++) codes.push(codeOf(src[i], 'tv'))
    const got = await drawCodes(codes, 'limited', gradeState(g), 64, 36)
    const cpu = PIPE.renderCpu({ input: 'rec709', bits: 10, range: 'limited', codes }, { exposureStops: 0.5, asShotK: 5500, targetK: 4200, tint: 10, outBits: 8, outRange: 'full' })
    rec("Rec.709 曝光 0.5、色溫 4200K、色調 +10 對 CPU（8-bit）", maxDiff(got, cpu.codes, 64 * 36, 4, 3), { tolerance: 2 })
  }
  // 3a. 只有曝光（無色溫、色調）對 CPU：區分白平衡與曝光各自的差異
  for (const [label, o] of [['Rec.709 只改曝光 +0.5', { exp: 0.5 }], ['Rec.709 只改色溫 4200K', { k: 4200 }], ['Rec.709 只改色調 +10', { tint: 10 }]]) {
    const f = makeYuv(64, 36, 'tv', 22)
    const g = grade('rec709', Object.assign({ shot: 5500 }, o))
    const src = srcRgb(f, 'bt709')
    const codes = []
    for (let i = 0; i < 64 * 36 * 3; i++) codes.push(codeOf(src[i], 'tv'))
    const got = await drawCodes(codes, 'limited', gradeState(g), 64, 36)
    const cpu = PIPE.renderCpu({ input: 'rec709', bits: 10, range: 'limited', codes }, { exposureStops: o.exp || 0, asShotK: 5500, targetK: o.k || 5500, tint: o.tint || 0, outBits: 8, outRange: 'full' })
    rec(label + ' 對 CPU（8-bit）', maxDiff(got, cpu.codes, 64 * 36, 4, 3), { tolerance: 2 })
  }

  // 4. S-Log3/S-Gamut3.Cine 調色後的浮點結果 對 core/color/gpu 的 WGSL 參考（同一組 R'G'B' 輸入）
  {
    const f = makeYuv(64, 36, 'pc', 31)
    gpu.setColour({ range: 'pc', space: 'bt709', height: f.H })
    gpu.upload(f.bytes, f.W, f.H)
    const st = gradeState(grade('slog3-cine', { exp: 0.5, shot: 5500, k: 4200, tint: 10 }))
    gpu.setGrade({ params: st.params, luts: st.luts, lutKey: st.lutKey })
    gpu.present({ grade: true })
    const graded = await gpu.readbackFloat('graded')
    const inF = await gpu.readbackFloat('yuv')
    const n = 64 * 36
    const src = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) src[i * 3 + c] = inF[i * 4 + c]
    const packed = { params: st.params, luts: st.luts }
    const ref = await CGPU.run(device, shaders.aces + '\n' + shaders.pipeline, shaders.textures, packed, src)
    let m = 0
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) m = Math.max(m, Math.abs(graded[i * 4 + c] - ref[i * 3 + c]))
    rec("S-Log3 Cine 調色（浮點）對 core WGSL 參考，最大絕對誤差", { max: m, unit: 'float' }, { tolerance: 1e-4, floatCheck: true })
  }

  // 4b. S-Log3 經 YUV 上傳與調色（灰階，色度中性）：
  //   (a) YUV 解碼後的 E′ 對 core/color/range.js 的 decode（tv：(code−64)/876；pc：code/1023）；
  //   (b) 調色後的浮點結果對 core WGSL 參考（同一組解碼後的輸入與參數）。
  for (const range of ['tv', 'pc']) {
    const W = 64, H = 36, n = W * H
    const r = rng(71)
    const Y = new Uint16Array(n), C = new Uint16Array((W / 2) * H).fill(512)
    for (let i = 0; i < n; i++) {
      const e = 0.05 + 0.85 * r()
      Y[i] = range === 'pc' ? Math.round(e * 1023) : Math.round(64 + 876 * e)
    }
    const all = new Uint16Array(Y.length + 2 * C.length)
    all.set(Y, 0); all.set(C, n); all.set(C, n + C.length)
    gpu.setColour({ range, space: 'bt709', height: H })
    gpu.upload(new Uint8Array(all.buffer), W, H)
    const cr = range === 'pc' ? 'full' : 'limited'
    const st = gradeState(grade('slog3-cine', { exp: 0.5, shot: 5500, k: 4200, tint: 10 }), cr)
    gpu.setGrade({ params: st.params, luts: st.luts, lutKey: st.lutKey })
    gpu.present({ grade: true })
    const inF = await gpu.readbackFloat('yuv')
    const graded = await gpu.readbackFloat('graded')
    let dIn = 0
    const src = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) {
      src[i * 3 + c] = inF[i * 4 + c]
      dIn = Math.max(dIn, Math.abs(inF[i * 4 + c] - RANGE.decode(Y[i], 10, cr)))
    }
    rec(`S-Log3 Cine（${range}）YUV 解碼 對 range.js 的 decode（浮點）`, { max: dIn, unit: 'float' }, { tolerance: 1e-6, floatCheck: true })
    const ref = await CGPU.run(device, shaders.aces + '\n' + shaders.pipeline, shaders.textures, { params: st.params, luts: st.luts }, src)
    let dOut = 0
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) dOut = Math.max(dOut, Math.abs(graded[i * 4 + c] - ref[i * 3 + c]))
    rec(`S-Log3 Cine（${range}）YUV 上傳後調色 對 core WGSL 參考（浮點）`, { max: dOut, unit: 'float' }, { tolerance: 1e-4, floatCheck: true })
  }

  // 4c. OCIO 參考（bake-slog3-cine-display.json，以完整範圍碼值為索引的灰階 display 值）：
  //   YUV 灰階碼值 L 經 app 的實際路徑（上傳、調色、顯示）後，應等於 OCIO 表中索引 L 的值。
  //   限制範圍（tv）：碼值 L 在 64–940 之間；全範圍（pc）：0–1023 全部。
  {
    const bake = JSON.parse(read('reference', 'bake-slog3-cine-display.json'))
    for (const range of ['tv', 'pc']) {
      const rows = bake.codes_10bit_full.map((c, i) => [c, i]).filter(([c]) => range === 'pc' || (c >= 64 && c <= 940))
      const W = rows.length + (rows.length % 2), H = 1, n = W
      const Y = new Uint16Array(n), C = new Uint16Array(W / 2 * H).fill(512)
      rows.forEach(([c], i) => { Y[i] = c })
      Y[n - 1] = Y[rows.length - 1] // 補齊到偶數寬度（重複最後一個碼值）
      const all = new Uint16Array(n + 2 * C.length)
      all.set(Y, 0); all.set(C, n); all.set(C, n + C.length)
      const cr = range === 'pc' ? 'full' : 'limited'
      gpu.setColour({ range, space: 'bt709', height: H })
      gpu.upload(new Uint8Array(all.buffer), W, H)
      const st = gradeState(grade('slog3-cine'), cr)
      gpu.setGrade({ params: st.params, luts: st.luts, lutKey: st.lutKey })
      gpu.present({ grade: true })
      const out = await gpu.readbackFloat('graded')
      let m = 0
      rows.forEach(([, i], k) => {
        for (let ch = 0; ch < 3; ch++) m = Math.max(m, Math.abs(out[k * 4 + ch] - bake.ocio_direct_display[i][ch]))
      })
      rec(`S-Log3 Cine 灰階（${range}）實際路徑 對 OCIO 參考（display 浮點，${rows.length} 個碼值）`, { max: m, unit: 'float' }, { tolerance: 1 / 255, floatCheck: true })
    }
  }

  // 5. 單一 LUT（場景型、輸出型、顯示域）：GPU 8-bit 對 CPU 參考
  const lutCases = [
    ['場景型 LUT（ACEScct，Rec.709 來源）', 'rec709', 'scene', 'acescct'],
    ['輸出型 LUT（S-Log3 S-Gamut3.Cine）', 'slog3-cine', 'output', 'slog3-sgamut3cine'],
    ['顯示域 LUT', 'rec709', 'display', 'display'],
  ]
  for (const [label, input, cls, space] of lutCases) {
    const f = makeYuv(64, 36, input === 'rec709' ? 'tv' : 'pc', 41)
    const lutSt = gradeState(grade(input, { exp: 0.3, shot: 5500, k: 4200, tint: 10, lut: lutRec(cls, space) }), f.range === 'pc' ? 'full' : 'limited')
    const src = srcRgb(f, 'bt709')
    const codes = []
    for (let i = 0; i < 64 * 36 * 3; i++) codes.push(codeOf(src[i], f.range))
    const got = await drawCodes(codes, f.range === 'pc' ? 'full' : 'limited', lutSt, 64, 36)
    const cpuInput = { input, bits: 10, range: f.range === 'pc' ? 'full' : 'limited', codes }
    const cpu = PIPE.renderCpu(cpuInput, { exposureStops: 0.3, asShotK: 5500, targetK: 4200, tint: 10, outBits: 8, outRange: 'full', luts: [{ cls, lut: LUT, space }] })
    rec(label + ' 對 CPU（8-bit）', maxDiff(got, cpu.codes, 64 * 36, 4, 3), { tolerance: 2, input, range: f.range })
  }

  // 6. 暫停與播放用同一條路徑：只改參數不重新解碼，結果與重新上傳後的結果逐位元相同
  {
    const f = makeYuv(64, 36, 'pc', 51)
    const A = gradeState(grade('slog3-cine', { exp: -1, shot: 5500, k: 6000, tint: -20 }))
    const B = gradeState(grade('slog3-cine', { exp: 1.5, shot: 5500, k: 3800, tint: 35 }))
    const freshB = await draw(f, B, null, true)
    await draw(f, A, null, true)
    gpu.setGrade({ params: B.params, luts: null, lutKey: B.lutKey })
    const afterDrag = await gpu.readback({ grade: true })
    rec('拖曳參數後（不重新上傳）對新上傳的畫面', maxDiff(afterDrag, freshB, 64 * 36, 4, 4), { tolerance: 0, exact: true })
    const pass = await draw(f, null, null, false)
    gpu.setGrade({ params: A.params, luts: null, lutKey: A.lutKey })
    const bypass = await gpu.readback({ grade: false })
    rec('按住看原始（不套用調色）對直通', maxDiff(bypass, pass, 64 * 36, 4, 4), { tolerance: 0, exact: true })
  }

  // 8. LUT 路徑（播放與拖曳使用）對精確路徑（暫停時使用）的誤差。兩者都經過 app 的實際繪製與 8-bit 輸出，
  //    來源是 10-bit YCbCr 4:2:2（限制範圍，與 yuvFromRgb 相同的量化與色度下採樣）。
  //    閘門（相機式內容）：8-bit 誤差 P99 ≤ 1、最大 ≤ 5。隨機與光譜式內容只記錄，不列入閘門。
  {
    const W = 128, H = 64
    const TF = require(path.join(CORE, 'transfer.js'))
    // 相機式場景（線性）：區塊式自然色 ＋ 雜訊；+4EV 高光；Rec.709 邊界飽和；中性灰
    const sceneLin = (kind, seed) => {
      const rr = rng(seed)
      const lin = new Float64Array(W * H * 3)
      for (let by = 0; by < H; by += 8) for (let bx = 0; bx < W; bx += 8) {
        let base
        if (kind === 'edge') {
          const hi = Math.floor(rr() * 3), lo = (hi + 1 + Math.floor(rr() * 2)) % 3
          base = [0, 0, 0]; base[hi] = 1; base[lo] = rr() < 0.5 ? 0 : 1; base[3 - hi - lo] = rr()
        } else if (kind === 'neutral') {
          const g = 0.01 + 1.5 * rr(); base = [g, g, g]
        } else {
          base = [0.02 + 0.55 * rr(), 0.02 + 0.55 * rr(), 0.02 + 0.55 * rr()]
        }
        const gain = kind === 'highlight' && bx >= W / 2 && by < H / 2 ? 16 : 1 // +4EV
        for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) for (let c = 0; c < 3; c++) {
          const v = base[c] * gain * (1 + (kind === 'neutral' ? 0.005 : 0.03) * (rr() + rr() + rr() - 1.5) * 2)
          lin[(y * W + x) * 3 + c] = Math.max(0, v)
        }
      }
      return lin
    }
    // 輸入編碼：S-Log3（TF.slog3Encode）或 Rec.709（bt1886 編碼，以 0–1 的線性為基準）
    const encodeFor = (lin, input) => {
      const out = new Float64Array(lin.length)
      for (let i = 0; i < lin.length; i++) out[i] = input === 'rec709' ? Math.min(1, TF.bt1886Encode(Math.min(1, lin[i]))) : TF.slog3Encode(lin[i])
      return out
    }
    const coverage = (src, dom) => {
      let o = 0
      for (let i = 0; i < W * H; i++) for (let c = 0; c < 3; c++) if (src[i * 3 + c] < dom[0] || src[i * 3 + c] > dom[1]) { o++; break }
      return 100 * o / (W * H)
    }
    // 讀回兩條路徑，比較 8-bit 碼值
    const compare = async (rgb, g, label, gate) => {
      const f = yuvFromRgb(rgb, W, H, 'tv')
      gpu.setColour({ range: 'tv', space: 'bt709', height: H })
      gpu.upload(f.bytes, W, H)
      const st = gradeState(g, 'limited')
      const dom = CglGpu.domainFor(g.input)
      gpu.setGrade({ params: st.params, luts: st.luts, lutKey: st.lutKey || 'none', lutDomain: dom })
      const exact = await gpu.readback({ mode: 'exact' })
      const lutImg = await gpu.readback({ mode: 'lut' })
      const src = srcRgb(f, 'bt709')
      const diffs = []
      let mx = 0, at = { x: 0, y: 0, c: 0 }
      for (let i = 0; i < W * H; i++) for (let c = 0; c < 3; c++) {
        const d = Math.abs(exact[i * 4 + c] - lutImg[i * 4 + c])
        diffs.push(d)
        if (d > mx) { mx = d; at = { x: i % W, y: Math.floor(i / W), c } }
      }
      diffs.sort((x, y) => x - y)
      const mean = diffs.reduce((x, y) => x + y, 0) / diffs.length
      const p99 = diffs[Math.floor(diffs.length * 0.99)]
      const cov = coverage(src, dom)
      const note = `平均 ${mean.toFixed(3)}、P99 ${p99}、最大 ${mx}（位置 (${at.x},${at.y}) 通道 ${at.c}）；域外像素 ${cov.toFixed(2)}%（域 ${dom[0]}–${dom[1]}）`
      if (gate) {
        rec(`LUT 相機式內容 P99：${label}`, { max: p99, mean: +mean.toFixed(4), note }, { tolerance: 1 })
        rec(`LUT 相機式內容 最大值：${label}`, { max: mx, note }, { tolerance: 5 })
      } else {
        rec(`LUT 僅記錄：${label}`, { max: mx, mean: +mean.toFixed(4), p99, note }, { report: true })
      }
    }
    // 閘門：相機式內容 × 設定
    const camera = [
      ['S-Log3 預設（自然色＋雜訊）', 'natural', 'slog3-cine', {}],
      ['S-Log3 +2EV', 'natural', 'slog3-cine', { exp: 2 }],
      ['S-Log3 WB 3200K（暖）', 'natural', 'slog3-cine', { shot: 5500, k: 3200 }],
      ['S-Log3 WB 8000K（冷）', 'natural', 'slog3-cine', { shot: 5500, k: 8000 }],
      ['S-Log3 +4EV 高光', 'highlight', 'slog3-cine', {}],
      ['S-Log3 Rec.709 邊界飽和', 'edge', 'slog3-cine', {}],
      ['S-Log3 中性灰階', 'neutral', 'slog3-cine', {}],
      ['Rec.709 預設（自然色＋雜訊）', 'natural', 'rec709', {}],
      ['Rec.709 邊界飽和', 'edge', 'rec709', {}],
    ]
    for (const [label, kind, input, o] of camera) {
      const g = grade(input, o)
      await compare(encodeFor(sceneLin(kind, 301), input), g, label, true)
    }
    // 只記錄：隨機 R'G'B'（全域）與光譜式（色相掃過全部飽和色）
    {
      const rr = rng(777)
      const rnd = new Float64Array(W * H * 3)
      for (let i = 0; i < rnd.length; i++) rnd[i] = rr()
      await compare(rnd, grade('slog3-cine'), 'S-Log3 隨機 R′G′B′（全域）', false)
      const spec = new Float64Array(W * H * 3)
      for (let x = 0; x < W; x++) for (let y = 0; y < H; y++) {
        const h = 6 * x / W, c = 1, X = c * (1 - Math.abs((h % 2) - 1))
        const rgbh = [[c, X, 0], [X, c, 0], [0, c, X], [0, X, c], [X, 0, c], [c, 0, X]][Math.floor(h) % 6]
        for (let k = 0; k < 3; k++) spec[(y * W + x) * 3 + k] = Math.min(1, Math.max(0, TF.slog3Encode(rgbh[k] * (0.05 + 0.9 * y / H))))
      }
      await compare(spec, grade('slog3-cine'), '光譜式（色相掃描，S-Log3 編碼）', false)
    }
  }

  // 9. 烘焙次數：參數不變時播放的每張畫面不重新烘焙；參數改變時只烘焙一次
  {
    const f = makeYuv(64, 36, 'tv', 91)
    gpu.setColour({ range: 'tv', space: 'bt709', height: 36 })
    gpu.upload(f.bytes, 64, 36)
    const A = gradeState(grade('slog3-cine', { exp: 0.5, shot: 5500, k: 4200, tint: 10 }), 'limited')
    const B = gradeState(grade('slog3-cine', { exp: -0.5, shot: 5500, k: 6000, tint: -5 }), 'limited')
    gpu.setGrade({ params: A.params, luts: A.luts, lutKey: A.lutKey || 'none' })
    const b0 = gpu.stats().bakes
    for (let i = 0; i < 30; i++) gpu.present({ mode: 'lut' })
    const afterPlay = gpu.stats().bakes
    gpu.setGrade({ params: B.params, luts: B.luts, lutKey: B.lutKey || 'none' })
    for (let i = 0; i < 30; i++) gpu.present({ mode: 'lut' })
    const afterChange = gpu.stats().bakes
    cases.push({ name: '烘焙次數：30 張畫面（參數不變）', ms: afterPlay - b0, unit: '次', exactCount: 1, expect: 1, timing: false, max: (afterPlay - b0) === 1 ? 0 : 1, tolerance: 0 })
    cases.push({ name: '烘焙次數：參數改變後再 30 張畫面', ms: afterChange - afterPlay, unit: '次', max: (afterChange - afterPlay) === 1 ? 0 : 1, tolerance: 0 })
  }

  // 10. 照片（16-bit 碼值，全範圍）：sRGB 零調整；相機 RAW 對 CPU 參考（曝光、白平衡、輸出 LUT）。
  {
    const W = 64, H = 32
    const rr = rng(909)
    const codes16 = new Uint16Array(W * H * 3)
    for (let i = 0; i < codes16.length; i++) codes16[i] = Math.floor(rr() * 65536)
    const photoState = g => { const st = CC.frameState(g, cache, 'full', 16); if (st.error) throw new Error(st.error); return st }
    // sRGB：無調整時 16-bit 輸入對 8-bit 輸出應相同（容許 1 碼值）
    gpu.loadPhoto(codes16, W, H)
    const gs = photoState(grade('srgb'))
    gpu.setGrade({ params: gs.params, luts: gs.luts, lutKey: gs.lutKey || 'none', lutDomain: CglGpu.domainFor('srgb') })
    const outS = await gpu.readback({ mode: 'exact' })
    let worstS = 0
    for (let p = 0; p < W * H; p++) for (let c = 0; c < 3; c++) worstS = Math.max(worstS, Math.abs(outS[p * 4 + c] - Math.round(codes16[p * 3 + c] / 257)))
    rec('照片 sRGB 零調整：16-bit 輸入對 8-bit 輸出（最大碼值誤差）', { max: worstS }, { tolerance: 1 })
    // 相機 RAW：GPU 精確路徑 對 CPU 參考（+0.5 EV、色溫 4200K、色調 +10，輸出 LUT）
    const rawG = grade('raw', { exp: 0.5, shot: 5500, k: 4200, tint: 10, lut: lutRec('output', 'acescct') })
    const rs = photoState(rawG)
    gpu.loadPhoto(codes16, W, H)
    gpu.setGrade({ params: rs.params, luts: rs.luts, lutKey: rs.lutKey || 'none', lutDomain: CglGpu.domainFor('raw') })
    const outR = await gpu.readback({ mode: 'exact' })
    const cpuR = PIPE.renderCpu({ input: 'raw', bits: 16, range: 'full', codes: Array.from(codes16) }, { exposureStops: 0.5, asShotK: 5500, targetK: 4200, tint: 10, outBits: 8, outRange: 'full', luts: [{ cls: 'output', lut: LUT, space: 'acescct' }] })
    let worstR = 0
    for (let p = 0; p < W * H; p++) for (let c = 0; c < 3; c++) worstR = Math.max(worstR, Math.abs(outR[p * 4 + c] - cpuR.codes[p * 3 + c]))
    rec('相機 RAW（+0.5 EV、4200K、輸出 LUT）：GPU 對 CPU 參考（8-bit 最大碼值誤差）', { max: worstR }, { tolerance: 2 })
  }

  // 7. 效能：1920×1080（GPU 內的調色與顯示；軟體模擬的數字不代表實機）
  {
    const f = makeYuv(1920, 1080, 'pc', 61)
    const st = gradeState(grade('slog3-cine', { exp: 0.5, shot: 5500, k: 4200, tint: 10 }))
    await draw(f, st, null, true)
    const withGrade = await gpu.measure(20, { grade: true })
    const noGrade = await gpu.measure(20, { grade: false })
    cases.push({ name: '1920×1080 每張畫面（調色＋顯示，牆鐘時間，含同步）', ms: +withGrade.toFixed(2), unit: 'ms', note: '軟體模擬（swiftshader），不代表實機', timing: true })
    cases.push({ name: '1920×1080 每張畫面（僅顯示）', ms: +noGrade.toFixed(2), unit: 'ms', note: '軟體模擬（swiftshader），不代表實機', timing: true })
    const lutMs = await gpu.measure(20, { mode: 'lut' })
    cases.push({ name: '1920×1080 每張畫面（3D LUT 播放路徑）', ms: +lutMs.toFixed(2), unit: 'ms', note: `軟體模擬（swiftshader），只看相對值：約為精確路徑的 ${(100 * lutMs / withGrade).toFixed(0)}%`, timing: true })
  }

  const pass = cases.every(c => c.timing || c.report || (c.exact ? c.max === 0 : c.max <= c.tolerance))
  ipcRenderer.send('gpu-test-done', { pass, cases, note: '精確比對：max 為 0；8-bit 誤差以碼值計（1/255）；浮點誤差為絕對值。' })
}

main().catch(e => ipcRenderer.send('gpu-test-error', String(e && e.stack || e)))
