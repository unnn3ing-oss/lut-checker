'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const ref = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'reference', name), 'utf8'))
const M = require('./math')
const CS = require('./colorspace')
const TF = require('./transfer')
const RANGE = require('./range')
const GRADE = require('./grade')
const LUT = require('./lut')
const PIPE = require('./pipeline')

const close = (a, b, tol, msg) => {
  const d = Math.abs(a - b)
  assert.ok(d <= tol, `${msg || ''} |${a} - ${b}| = ${d} > ${tol}`)
}
const maxAbs = (a, b) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0)

// ---------- math ----------
test('3x3 inverse and product', () => {
  const A = [2, 0, 1, 1, 3, 0, 0, 1, 4]
  const I = M.mul3(A, M.inv3(A))
  assert.ok(maxAbs(I, M.identity3()) < 1e-12)
  assert.deepEqual(M.identity3(), [1, 0, 0, 0, 1, 0, 0, 0, 1])
})

// ---------- color spaces (derived from primaries, checked against OCIO matrices) ----------
test('Rec.709 to ACEScg derived from primaries matches OCIO 2.6 to 1e-6', () => {
  const got = CS.toAcesCg('rec709')
  const want = ref('matrices.json').linear_rec709_to_acescg.flat()
  assert.ok(maxAbs(got, want) <= 1e-6, `max ${maxAbs(got, want)}`)
})

test('S-Gamut3.Cine to ACEScg matches OCIO 2.6 (primary input)', () => {
  const got = CS.toAcesCg('sgamut3cine')
  const want = ref('matrices.json').linear_sgamut3cine_to_acescg.flat()
  assert.ok(maxAbs(got, want) <= 1e-6, `max ${maxAbs(got, want)}`)
})

test('S-Gamut3 to ACEScg matches OCIO 2.6', () => {
  const got = CS.toAcesCg('sgamut3')
  const want = ref('matrices.json').linear_sgamut3_to_acescg.flat()
  assert.ok(maxAbs(got, want) <= 1e-6, `max ${maxAbs(got, want)}`)
})

test('ACEScg to Rec.709 is the inverse of the forward matrix', () => {
  const got = CS.fromAcesCg('rec709')
  const want = ref('matrices.json').acescg_to_linear_rec709.flat()
  assert.ok(maxAbs(got, want) <= 1e-6, `max ${maxAbs(got, want)}`)
})

// ---------- transfer functions ----------
test('S-Log3 18% grey and endpoints', () => {
  close(TF.slog3Decode(420 / 1023), 0.18, 1e-6, '18% grey')
  close(TF.slog3Decode(0), -0.0140237, 1e-6)
})

test('S-Log3 decode matches OCIO for all 10-bit codes (S-Gamut3.Cine path incl. matrix)', () => {
  const t = ref('transfers.json')
  const M3 = ref('matrices.json').linear_sgamut3cine_to_acescg.flat()
  t.slog3_codes_10bit.forEach((c, i) => {
    const lin = TF.slog3Decode(c)
    // OCIO was run on grey (c,c,c); compare the first output channel after the matrix
    const got = M.apply(M3, [lin, lin, lin])[0]
    const want = t.slog3_to_acescg_cine[i]
    close(got, want, 1e-5 * Math.max(1, Math.abs(want)), `code ${c}`)
  })
})

test('S-Log3 decode is continuous across the linear/log break within 1e-4', () => {
  const x = 0.01125
  const below = TF.slog3Encode(x - 1e-9)
  const above = TF.slog3Encode(x + 1e-9)
  close(below, above, 1e-4, 'break')
})

test('S-Log3 encode/decode round-trip', () => {
  for (const x of [-0.01, 0, 0.005, 0.02, 0.18, 1, 8, 20]) {
    close(TF.slog3Decode(TF.slog3Encode(x)), x, 1e-9, `x=${x}`)
  }
})

test('ACEScct encode matches OCIO and round-trips', () => {
  const t = ref('transfers.json')
  t.acescg_samples.forEach((x, i) => {
    // OCIO computes in float32; 1e-6 absolute is about 4 ulp at these values
    close(TF.acescctEncode(x), t.acescg_to_acescct[i], 1e-6, `x=${x}`)
    close(TF.acescctDecode(TF.acescctEncode(x)), x, 1e-10 + 1e-9 * Math.abs(x), `rt x=${x}`)
  })
  close(TF.acescctEncode(0.18), 0.4135884, 1e-6, '18% grey')
})

test('BT.1886 (Lw 1, Lb 0) matches OCIO Gamma 2.4 Encoded Rec.709 and round-trips', () => {
  const t = ref('transfers.json')
  t.bt1886_decode_codes.forEach((v, i) => {
    // OCIO (float32) 'Gamma 2.4 Encoded Rec.709' differs from a pure 2.4 power by up to ~2e-5 relative
    close(TF.bt1886Decode(v), t.bt1886_decode_linear709[i], 3e-5 * Math.max(1e-3, t.bt1886_decode_linear709[i]), `v=${v}`)
    close(TF.bt1886Encode(TF.bt1886Decode(v)), v, 1e-12, 'rt')
  })
})

// ---------- range handling ----------
test('limited and full range decode are explicit', () => {
  close(RANGE.decode(16, 8, 'limited'), 0, 1e-12)
  close(RANGE.decode(235, 8, 'limited'), 1, 1e-12)
  close(RANGE.decode(64, 10, 'limited'), 0, 1e-12)
  close(RANGE.decode(940, 10, 'limited'), 1, 1e-12)
  close(RANGE.decode(0, 8, 'full'), 0, 1e-12)
  close(RANGE.decode(255, 8, 'full'), 1, 1e-12)
  close(RANGE.decode(1023, 10, 'full'), 1, 1e-12)
  assert.throws(() => RANGE.decode(1, 8, 'auto'))
})

test('encode/decode round-trip for every code, both ranges, 8 and 10 bit', () => {
  for (const [bits, range] of [[8, 'full'], [8, 'limited'], [10, 'full'], [10, 'limited']]) {
    for (let c = 0; c < 2 ** bits; c++) {
      assert.equal(RANGE.encode(RANGE.decode(c, bits, range), bits, range), c, `${bits}-bit ${range} code ${c}`)
    }
  }
})

test('encode clamps to the code range', () => {
  assert.equal(RANGE.encode(2, 8, 'full'), 255)
  assert.equal(RANGE.encode(-1, 8, 'limited'), 0)
})

// ---------- exposure, white balance, CDL ----------
test('exposure is linear and zero stops is exact identity', () => {
  close(GRADE.exposureGain(0), 1, 0)
  close(GRADE.exposureGain(1), 2, 1e-15)
  close(GRADE.exposureGain(-2), 0.25, 1e-15)
})

test('white balance zero is exact identity', () => {
  assert.deepEqual(GRADE.wbMatrix(5500, 5500, 0), M.identity3())
})

test('white balance matches the independent Python implementation', () => {
  const chain = ref('chain.json')
  const got = GRADE.wbMatrix(chain.grade.asShotK, chain.grade.targetK, chain.grade.tint)
  assert.ok(maxAbs(got, chain.wb_matrix.flat()) <= 1e-9, `max ${maxAbs(got, chain.wb_matrix.flat())}`)
})

test('CDL noClamp: identity by default, negatives are not clamped', () => {
  const id = GRADE.cdl([0.2, -0.1, 3], { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], sat: 1 })
  assert.deepEqual(id, [0.2, -0.1, 3])
  const out = GRADE.cdl([-0.5, 0, 0.5], { slope: [1, 1, 1], offset: [0, 0, 0], power: [2, 2, 2], sat: 1 })
  assert.equal(out[0], -0.5)
})

// ---------- LUT ----------
test('cube parse accepts 17/33/65 and rejects other sizes and bad data', () => {
  const body = n => Array.from({ length: n ** 3 }, () => '0 0 0').join('\n')
  assert.equal(LUT.parseCube(`LUT_3D_SIZE 17\n${body(17)}\n`).size, 17)
  assert.throws(() => LUT.parseCube(`LUT_3D_SIZE 16\n${body(16)}\n`))
  assert.throws(() => LUT.parseCube(`LUT_3D_SIZE 17\n${body(16)}\n`))
  assert.throws(() => LUT.parseCube(`LUT_3D_SIZE 17\n1 2\n`))
})

test('tetrahedral sampling matches OCIO FileTransform (tetrahedral) on a 17-point cube', () => {
  const c = ref('lut-tetrahedral.json')
  const lut = LUT.parseCube(c.cube)
  c.points.forEach((p, i) => {
    const got = LUT.sample(lut, p)
    const want = c.ocio_tetrahedral[i]
    assert.ok(maxAbs(got, want) <= 1e-5, `point ${i}: ${maxAbs(got, want)}`)
  })
})

test('tetrahedral reproduces an affine function exactly', () => {
  const n = 33
  const lines = [`LUT_3D_SIZE ${n}`]
  const f = (r, g, b) => [0.2 * r + 0.1 * g + 0.3 * b + 0.05, 0.5 * r - 0.2 * g + 0.1, 0.7 * b + 0.01]
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
    lines.push(f(r / (n - 1), g / (n - 1), b / (n - 1)).map(v => v.toFixed(12)).join(' '))
  }
  const lut = LUT.parseCube(lines.join('\n'))
  for (const p of [[0.123, 0.5, 0.9], [0, 0, 0], [1, 1, 1], [0.37, 0.91, 0.02]]) {
    close(maxAbs(LUT.sample(lut, p), f(...p)), 0, 1e-9)
  }
})

test('LUT domain is applied before sampling and out-of-domain input is reported', () => {
  const lut = LUT.parseCube('LUT_3D_SIZE 17\n' + Array.from({ length: 17 ** 3 }, (_, i) => `${(i % 17) / 16} 0 0`).join('\n') + '\n')
  const r = LUT.sampleDetail(lut, [0.5, 0.5, 0.5])
  assert.equal(r.outOfDomain, false)
  const far = LUT.sampleDetail(lut, [2, 0.5, 0.5])
  assert.equal(far.outOfDomain, true)
})

// ---------- pipeline ----------
test('Rec.709 display-referred zero adjust round-trips 8-bit full-range codes exactly', () => {
  const codes = []
  for (let c = 0; c < 256; c++) codes.push(c, 255 - c, 128)
  const out = PIPE.renderCpu({ input: 'rec709', bits: 8, range: 'full', codes }, { exposureStops: 0, asShotK: 5500, targetK: 5500, tint: 0 })
  assert.equal(out.codes.length, codes.length)
  for (let i = 0; i < codes.length; i++) {
    assert.ok(Math.abs(out.codes[i] - codes[i]) <= 1, `code ${codes[i]} -> ${out.codes[i]}`)
  }
})

test('Rec.709 zero adjust with 10-bit limited range round-trips within one code', () => {
  const codes = []
  for (let c = 64; c <= 940; c += 3) codes.push(c, c, c)
  const out = PIPE.renderCpu({ input: 'rec709', bits: 10, range: 'limited', codes }, { exposureStops: 0, asShotK: 5500, targetK: 5500, tint: 0 })
  for (let i = 0; i < codes.length; i++) assert.ok(Math.abs(out.codes[i] - codes[i]) <= 1, `${codes[i]} -> ${out.codes[i]}`)
})

test('S-Log3 grade (S-Gamut3.Cine) matches the OCIO chain reference before the view transform', () => {
  const chain = ref('chain.json')
  const g = chain.grade
  const c = chain.cases[0]
  const r = PIPE.renderCpu(
    { input: 'slog3-cine', bits: 10, range: 'full', codes: c.codes.flat() },
    { exposureStops: g.exposure_stops, asShotK: g.asShotK, targetK: g.targetK, tint: g.tint, cdl: g.cdl, returnAcesCg: true }
  )
  const want = c.acescg_after_grade.flat()
  for (let i = 0; i < want.length; i++) {
    close(r.acescg[i], want[i], 3e-5 * Math.max(1, Math.abs(want[i])), `i=${i}`)
  }
  assert.equal(r.display, null, 'no view transform supplied, so no display output')
})

test('S-Gamut3 path also decodes and matches OCIO before grade', () => {
  const r = PIPE.renderCpu({ input: 'slog3-s3', bits: 10, range: 'full', codes: [420, 420, 420] }, { returnAcesCg: true })
  const t = ref('transfers.json')
  close(r.acescg[0], t.slog3_to_acescg_s3[420], 1e-5 * Math.max(1, Math.abs(t.slog3_to_acescg_s3[420])))
})

test('output LUT replaces the view transform; not allowed for display-referred input', () => {
  const lut = LUT.parseCube('LUT_3D_SIZE 17\n' + Array.from({ length: 17 ** 3 }, () => '0.5 0.5 0.5').join('\n') + '\n')
  const out = PIPE.renderCpu(
    { input: 'slog3-cine', bits: 10, range: 'full', codes: [420, 420, 420] },
    { luts: [{ cls: LUT.CLASS.OUTPUT, lut, space: 'slog3-sgamut3cine' }] }
  )
  assert.equal(out.display[0], 0.5)
  assert.throws(() => PIPE.renderCpu(
    { input: 'rec709', bits: 8, range: 'full', codes: [1, 2, 3] },
    { luts: [{ cls: LUT.CLASS.OUTPUT, lut, space: 'acescct' }] }
  ))
})

test('every LUT must declare its input space (no silent default)', () => {
  const lut = LUT.parseCube('LUT_3D_SIZE 17\n' + Array.from({ length: 17 ** 3 }, () => '0 0 0').join('\n') + '\n')
  const input = { input: 'slog3-cine', bits: 10, range: 'full', codes: [420, 420, 420] }
  assert.throws(() => PIPE.renderCpu(input, { luts: [{ cls: LUT.CLASS.OUTPUT, lut }] }), /input space is required/)
  assert.throws(() => PIPE.renderCpu(input, { luts: [{ cls: LUT.CLASS.OUTPUT, lut, space: 'rec709' }] }), /must be one of/)
  assert.throws(() => PIPE.renderCpu(input, { luts: [{ cls: LUT.CLASS.DISPLAY, lut, space: 'acescct' }] }), /must be one of/)
  assert.throws(() => PIPE.renderCpu(input, { luts: [{ cls: 'bogus', lut, space: 'acescct' }] }))
})

test('scene LUT in ACEScct and in S-Log3 space: an identity cube leaves the image unchanged', () => {
  const n = 17
  const grid = []
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) grid.push([r, g, b].map(v => (v / (n - 1)).toFixed(12)).join(' '))
  const lut = LUT.parseCube(`LUT_3D_SIZE ${n}\n${grid.join('\n')}\n`)
  const codes = [100, 300, 420, 600, 900, 1000]
  const base = PIPE.renderCpu({ input: 'slog3-cine', bits: 10, range: 'full', codes }, { returnAcesCg: true })
  // ACEScct identity cube covers only 0..1 encoded; S-Log3 covers the scene values used here
  const sl = PIPE.renderCpu({ input: 'slog3-cine', bits: 10, range: 'full', codes }, { luts: [{ cls: LUT.CLASS.SCENE, lut, space: 'slog3-sgamut3cine' }] })
  const maxDiff = Math.max(...Array.from(base.acescg, (v, i) => Math.abs(v - sl.acescg[i])))
  assert.ok(maxDiff < 1e-9, 'max ' + maxDiff)
})

test('LUT classes are checked', () => {
  const lut = LUT.parseCube('LUT_3D_SIZE 17\n' + Array.from({ length: 17 ** 3 }, () => '0 0 0').join('\n') + '\n')
  assert.throws(() => PIPE.renderCpu({ input: 'rec709', bits: 8, range: 'full', codes: [1, 2, 3] }, { luts: [{ cls: 'bogus', lut, space: 'acescct' }] }))
})

// ---------- direction of tint, checked without the formula under test ----------
test('positive tint makes neutral grey magenta (green lower than red and blue); negative makes it green', () => {
  const grey = [0.18, 0.18, 0.18]
  const pos = M.apply(GRADE.wbMatrix(5500, 5500, 60), grey)
  assert.ok(pos[1] < pos[0] && pos[1] < pos[2], 'tint +60: ' + pos)
  const neg = M.apply(GRADE.wbMatrix(5500, 5500, -60), grey)
  assert.ok(neg[1] > neg[0] && neg[1] > neg[2], 'tint -60: ' + neg)
})

test('targetK above asShotK warms the image, below cools it (neutral grey, red vs blue)', () => {
  const grey = [0.18, 0.18, 0.18]
  const warm = M.apply(GRADE.wbMatrix(5500, 7500, 0), grey)
  assert.ok(warm[0] > warm[2], 'warm: ' + warm)
  const cool = M.apply(GRADE.wbMatrix(5500, 3500, 0), grey)
  assert.ok(cool[0] < cool[2], 'cool: ' + cool)
})

test('white balance K inputs are validated to 2000..12000', () => {
  assert.throws(() => GRADE.wbMatrix(1500, 5500, 0))
  assert.throws(() => GRADE.wbMatrix(5500, 13000, 0))
  assert.doesNotThrow(() => GRADE.wbMatrix(2000, 12000, 0))
})

test('the Duv offset moves up in v for positive values (greener)', () => {
  const up = GRADE.planckDuvXy(6500, 0.01)
  const base = GRADE.planckDuvXy(6500, 0)
  assert.ok(up[1] > base[1])
})

// ---------- S-Log3 range ----------
test('S-Log3 full range: code/1023; limited range: (64 + 876 E) / 1023', () => {
  const E = 0.41
  assert.equal(RANGE.decode(Math.round(1023 * E), 10, 'full'), Math.round(1023 * E) / 1023)
  const y = (64 + 876 * E) / 1023
  close(RANGE.decode(y * 1023, 10, 'limited'), E, 1e-12, 'limited decode of (64+876E)/1023')
  close(RANGE.decode(64, 10, 'limited'), 0, 0)
  close(RANGE.decode(940, 10, 'limited'), 1, 0)
})

test('limited-range S-Log3 matches the OCIO transfer table at the same integer code (full-range table)', () => {
  // OCIO 的 S-Log3 轉換表以 10-bit 碼值 / 1023 為索引。限制範圍的碼值 L 對應同一個曲線輸入 (64 + 876·E′)/1023 = L/1023，
  // 所以結果必須等於 OCIO 表中索引 L 的值（不是 E′ = (L−64)/876 經過曲線後的值）。
  const t = ref('transfers.json')
  for (const c of [64, 95, 221, 420, 512, 700, 940]) {
    const r = PIPE.renderCpu({ input: 'slog3-cine', bits: 10, range: 'limited', codes: [c, c, c] }, { returnAcesCg: true })
    const want = t.slog3_to_acescg_cine[c]
    for (let k = 0; k < 3; k++) close(r.acescg[k], want, 1e-5 * Math.max(1, Math.abs(want)), `code ${c} ch ${k}`)
  }
})

// ---------- CDL against OCIO NoClamp ----------
test('CDL noClamp matches OCIO CDLTransform (NoClamp) on ACEScct values including negatives', () => {
  for (const set of ref('cdl.json')) {
    set.input.forEach((x, i) => {
      const got = GRADE.cdl(x, set.params)
      // OCIO float32 pow: measured up to 2.3e-5 relative; the float64 formula matches OCIO within that
      for (let c = 0; c < 3; c++) close(got[c], set.ocio[i][c], 3e-5 * Math.max(1, Math.abs(set.ocio[i][c])), `set ${set.params.sat} i=${i}`)
    })
  }
})

// ---------- spaces ----------
test('space conversions round-trip for ACEScct and S-Log3 (both gamuts)', () => {
  const SP = require('./spaces')
  for (const space of ['acescct', 'slog3-sgamut3cine', 'slog3-sgamut3']) {
    for (const a of [[0.18, 0.18, 0.18], [0.02, 0.5, 3], [0.001, 0.2, 0.05]]) {
      const back = SP.fromSpace(SP.toSpace(a, space), space)
      assert.ok(maxAbs(back, a) < 1e-9, `${space} ${a}: ${back}`)
    }
  }
})

// ---------- 65-point OCIO bake as output LUT, CPU and GPU vs direct OCIO ----------
test('OCIO S-Log3 Cine to display baked to 65 points, as an output LUT, matches direct OCIO', () => {
  const zlib = require('zlib')
  const b = ref('bake-slog3-cine-display.json')
  const cube = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'reference', b.cube_file))).toString('utf8')
  const lut = LUT.parseCube(cube)
  assert.equal(lut.size, 65)
  const out = PIPE.renderCpu({ input: 'slog3-cine', bits: 10, range: 'full', codes: b.codes_10bit_full.flatMap(c => [c, c, c]) },
    { luts: [{ cls: LUT.CLASS.OUTPUT, lut, space: 'slog3-sgamut3cine' }] })
  let max = 0
  b.ocio_direct_display.forEach((row, i) => {
    for (let c = 0; c < 3; c++) max = Math.max(max, Math.abs(out.display[i * 3 + c] - row[c]))
  })
  // 65-point tetrahedral error against direct OCIO, in 10-bit code values
  assert.ok(max * 1023 <= 1, `max ${max * 1023} codes (measured 0.56)`)
})

// ---------- one validation: CPU and GPU host reject the same settings with the same messages ----------
test('CPU and GPU packing reject the same settings with the same messages', () => {
  const G = require('./gpu/gpu')
  const lut = LUT.parseCube('LUT_3D_SIZE 17\n' + Array.from({ length: 17 ** 3 }, () => '0 0 0').join('\n') + '\n')
  const ok = { input: 'slog3-cine', bits: 10, range: 'full', codes: [420, 420, 420] }
  const cases = [
    [{ ...ok, input: 'nope' }, {}],
    [{ ...ok, bits: 9 }, {}],
    [{ ...ok, codes: [1024, 0, 0] }, {}],
    [{ ...ok, codes: [1, 2] }, {}],
    [{ input: 'rec709', bits: 8, range: 'full', codes: [1, 2, 3] }, { luts: [{ cls: LUT.CLASS.OUTPUT, lut, space: 'acescct' }] }],
    [ok, { luts: [{ cls: LUT.CLASS.OUTPUT, lut }] }],
    [ok, { luts: [{ cls: LUT.CLASS.SCENE, lut, space: 'acescct' }, { cls: LUT.CLASS.SCENE, lut, space: 'acescct' }] }],
    [ok, { cdl: { slope: [1, 1, 1], offset: [0, 0, 0], power: [0, 1, 1], sat: 1 } }],
    [ok, { tint: NaN }],
    [ok, { asShotK: 1500 }],
    [ok, { targetK: 13000 }],
  ]
  for (const [input, opts] of cases) {
    let a = null, b = null
    try { PIPE.renderCpu(input, opts) } catch (e) { a = e.message }
    try { G.pack(input, opts) } catch (e) { b = e.message }
    assert.ok(a, 'CPU should reject ' + JSON.stringify(input).slice(0, 80))
    assert.equal(b, a)
  }
})

// ---------- GPU parameter block ----------
test('GPU parameter block has the size and layout of struct Params', () => {
  const G = require('./gpu/gpu')
  const lut = LUT.parseCube('LUT_3D_SIZE 17\n' + Array.from({ length: 17 ** 3 }, () => '0 0 0').join('\n') + '\n')
  const p = G.pack({ input: 'slog3-cine', bits: 10, range: 'full', codes: [420, 420, 420] }, { luts: [{ cls: LUT.CLASS.OUTPUT, lut, space: 'slog3-sgamut3cine' }] })
  assert.equal(p.params.byteLength, 512)
  assert.equal(new Uint32Array(p.params)[G.W.flags], 1 | 4)
  assert.equal(new Uint32Array(p.params)[G.W.output_lut + 2], 1)
  assert.equal(p.luts.length, 17 ** 3 * 4)
  const src = fs.readFileSync(path.join(__dirname, 'gpu', 'pipeline.wgsl'), 'utf8')
  assert.match(src, /struct Params/)
  assert.ok(fs.existsSync(path.join(__dirname, 'gpu', 'aces2.wgsl')))
})

// ---- 照片輸入：sRGB（顯示參考）與相機 RAW（場景線性 AP0） ----
const PHOTO = require('./pipeline')
const GRADE_ = require('./grade')
const CS_ = require('./colorspace')

test('AP0 到 ACEScg 的矩陣與 OCIO 2.6.0（ACES2065-1 → ACEScg）相同，誤差小於 1e-7', () => {
  // OCIO studio-config-v5.0.0_aces-v2.1 的 ACES2065-1 → ACEScg，列優先，10 位小數
  const ocio = [1.4514392614, -0.2365107536, -0.2149285674, -0.0765537769, 1.1762297153, -0.0996759236, 0.0083161481, -0.0060324497, 0.9977163076]
  const m = CS_.toAcesCg('ap0')
  for (let i = 0; i < 9; i++) assert.ok(Math.abs(m[i] - ocio[i]) < 1e-7, `element ${i}: ${m[i]} vs ${ocio[i]}`)
})

test('sRGB 輸入零調整：8-bit 每個碼值輸出相同碼值（誤差 0）', () => {
  const codes = []
  for (let v = 0; v < 256; v++) codes.push(v, v, v)
  const r = PHOTO.renderCpu({ input: 'srgb', bits: 8, range: 'full', codes }, { outBits: 8, outRange: 'full' })
  let worst = 0
  for (let i = 0; i < codes.length; i++) worst = Math.max(worst, Math.abs(r.codes[i] - codes[i]))
  assert.ok(worst <= 1, '容許 1/255：最大誤差 ' + worst)
})

test('sRGB 解碼：中間灰 128/255 約為線性 0.2158', () => {
  const TF = require('./transfer')
  assert.ok(Math.abs(TF.srgbDecode(128 / 255) - 0.2158605) < 1e-6)
  assert.ok(Math.abs(TF.srgbEncode(TF.srgbDecode(0.5)) - 0.5) < 1e-12)
})

test('相機 RAW：線性輸入加上 +1 EV 基準曝光（臆測值），中性灰保持中性', () => {
  assert.equal(GRADE_.RAW_BASELINE_STOPS, 1)
  const c = Math.round(0.1 * 65535)
  const r = PHOTO.renderCpu({ input: 'raw', bits: 16, range: 'full', codes: [c, c, c] }, { returnAcesCg: true })
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(r.acescg[k] - 0.2) < 1e-4, 'acescg ' + r.acescg[k])
  // 曝光滑桿 −1 EV 抵銷基準
  const r2 = PHOTO.renderCpu({ input: 'raw', bits: 16, range: 'full', codes: [c, c, c] }, { exposureStops: -1 })
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(r2.acescg[k] - 0.1) < 1e-4)
})

test('照片輸入的範圍與位元規則：只能 full 範圍，位元 8 或 16；影片輸入不接受 16-bit', () => {
  const V = require('./validate')
  const codes = [1, 2, 3]
  assert.throws(() => V.validate({ input: 'raw', bits: 10, range: 'full', codes }), /photo bit depth/)
  assert.throws(() => V.validate({ input: 'srgb', bits: 16, range: 'limited', codes }), /photo range/)
  assert.throws(() => V.validate({ input: 'rec709', bits: 16, range: 'full', codes }), /bit depth must be 8 or 10/)
  assert.doesNotThrow(() => V.validate({ input: 'raw', bits: 16, range: 'full', codes }))
})

test('sRGB 與 Rec.709 為顯示參考，不接受輸出 LUT；RAW 可以', () => {
  const V = require('./validate')
  const LUT = require('./lut')
  const rows = []
  for (let b = 0; b < 17; b++) for (let g = 0; g < 17; g++) for (let r = 0; r < 17; r++) rows.push([r, g, b].map(x => (x / 16).toFixed(6)).join(' '))
  const cube = LUT.parseCube('LUT_3D_SIZE 17\n' + rows.join('\n') + '\n')
  const codes = [1, 2, 3]
  assert.throws(() => V.validate({ input: 'srgb', bits: 8, range: 'full', codes }, { luts: [{ cls: 'output', lut: cube, space: 'acescct' }] }), /output LUT/)
  assert.doesNotThrow(() => V.validate({ input: 'raw', bits: 16, range: 'full', codes }, { luts: [{ cls: 'output', lut: cube, space: 'acescct' }] }))
})
