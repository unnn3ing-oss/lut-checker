// ColorGradeLab color pipeline (compute). Same order as core/color/pipeline.js:
// input decode -> ACEScg (matrix) -> white balance and exposure -> ACEScct -> CDL (noClamp)
// -> scene LUT (declared space: ACEScct or S-Log3; converted there and back)
// -> output (ACES 2.0 view for S-Log3, or output LUT in its declared space; inverse BT.1886 for Rec.709)
// -> display LUT. Range decode and quantize happen on the host, so values here are normalized floats.
// aces2.wgsl (ACES 2.0, from OpenColorIO 2.6.0 via p0/aces2) is prepended by gpu.js.

struct Mat {
  r0: vec4<f32>,
  r1: vec4<f32>,
  r2: vec4<f32>,
}

struct Params {
  to_aces: Mat,
  from_aces709: Mat,
  wb: Mat,
  scene_to: Mat,
  scene_from: Mat,
  out_from: Mat,
  slope: vec4<f32>,
  offset: vec4<f32>,
  power: vec4<f32>,
  misc: vec4<f32>,          // x: exposure gain, y: saturation, z: S-Log3 curve offset a, w: curve scale b (y = a + b·E′)
  flags: vec4<u32>,         // x: bit0 S-Log3 input, bit1 scene LUT, bit2 output LUT, bit3 display LUT, bit4 sRGB input, bit5 linear (RAW) input
  scene: vec4<u32>,         // x: offset into luts, y: grid size, z: space (0 ACEScct, 1 S-Log3)
  output_lut: vec4<u32>,    // same fields
  display_lut: vec4<u32>,   // x: offset, y: grid size
  scene_min: vec4<f32>,
  scene_max: vec4<f32>,
  out_min: vec4<f32>,
  out_max: vec4<f32>,
  disp_min: vec4<f32>,
  disp_max: vec4<f32>,
}

@group(0) @binding(0) var tex0_: texture_2d<f32>;
@group(0) @binding(1) var tex1_: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> src_buf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> dst_buf: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> luts: array<vec4<f32>>;
@group(0) @binding(5) var<uniform> P: Params;

const LOG10_2: f32 = 0.30102999566398;
const CCT_A: f32 = 10.5402377416545;
const CCT_B: f32 = 0.0729055341958355;
const CCT_X_BRK: f32 = 0.0078125;
const CCT_Y_BRK: f32 = 10.5402377416545 * 0.0078125 + 0.0729055341958355;

fn mv(m: Mat, v: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(dot(m.r0.xyz, v), dot(m.r1.xyz, v), dot(m.r2.xyz, v));
}

fn slog3_decode(y: f32) -> f32 {
  if (y >= 171.2102946929 / 1023.0) {
    return pow(10.0, (1023.0 * y - 420.0) / 261.5) * 0.19 - 0.01;
  }
  return (1023.0 * y - 95.0) * 0.01125 / (171.2102946929 - 95.0);
}

fn slog3_encode(x: f32) -> f32 {
  if (x >= 0.01125) {
    return (420.0 + log2((x + 0.01) / 0.19) * LOG10_2 * 261.5) / 1023.0;
  }
  return (x * (171.2102946929 - 95.0) / 0.01125 + 95.0) / 1023.0;
}

fn srgb_decode(v: f32) -> f32 {
  let a = abs(v);
  var y: f32;
  if (a <= 0.04045) { y = a / 12.92; } else { y = pow((a + 0.055) / 1.055, 2.4); }
  return sign(v) * y;
}

fn srgb_encode(l: f32) -> f32 {
  let a = abs(l);
  var y: f32;
  if (a <= 0.0031308) { y = 12.92 * a; } else { y = 1.055 * pow(a, 1.0 / 2.4) - 0.055; }
  return sign(l) * y;
}

fn bt1886_decode(v: f32) -> f32 {
  if (v < 0.0) { return -pow(-v, 2.4); }
  return pow(v, 2.4);
}

fn bt1886_encode(l: f32) -> f32 {
  if (l < 0.0) { return -pow(-l, 1.0 / 2.4); }
  return pow(l, 1.0 / 2.4);
}

fn cct_encode(x: f32) -> f32 {
  if (x <= CCT_X_BRK) { return CCT_A * x + CCT_B; }
  return (log2(x) + 9.72) / 17.52;
}

fn cct_decode(y: f32) -> f32 {
  if (y <= CCT_Y_BRK) { return (y - CCT_B) / CCT_A; }
  return pow(2.0, y * 17.52 - 9.72);
}

fn cct_encode3(v: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(cct_encode(v.x), cct_encode(v.y), cct_encode(v.z));
}

fn cct_decode3(v: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(cct_decode(v.x), cct_decode(v.y), cct_decode(v.z));
}

fn slog3_enc3(v: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(slog3_encode(v.x), slog3_encode(v.y), slog3_encode(v.z));
}

fn slog3_dec3(v: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(slog3_decode(v.x), slog3_decode(v.y), slog3_decode(v.z));
}

// ASC CDL with noClamp: negative bases bypass the power. Saturation uses Rec.709 luma (as in the CDL).
fn cdl3(c: vec3<f32>) -> vec3<f32> {
  let b0 = c.x * P.slope.x + P.offset.x;
  let b1 = c.y * P.slope.y + P.offset.y;
  let b2 = c.z * P.slope.z + P.offset.z;
  var s0 = b0;
  var s1 = b1;
  var s2 = b2;
  if (b0 > 0.0) { s0 = pow(b0, P.power.x); }
  if (b1 > 0.0) { s1 = pow(b1, P.power.y); }
  if (b2 > 0.0) { s2 = pow(b2, P.power.z); }
  let sop = vec3<f32>(s0, s1, s2);
  let luma = dot(sop, vec3<f32>(0.2126, 0.7152, 0.0722));
  return vec3<f32>(luma) + P.misc.y * (sop - vec3<f32>(luma));
}

fn comp(v: vec3<f32>, k: u32) -> f32 {
  if (k == 0u) { return v.x; }
  if (k == 1u) { return v.y; }
  return v.z;
}

fn stride(k: u32, n: u32) -> u32 {
  if (k == 0u) { return 1u; }
  if (k == 1u) { return n; }
  return n * n;
}

// Tetrahedral interpolation, the same index order and sort as core/color/lut.js.
fn tetra(off: u32, n: u32, dmin: vec3<f32>, dmax: vec3<f32>, v: vec3<f32>) -> vec3<f32> {
  let t = clamp((v - dmin) / (dmax - dmin), vec3<f32>(0.0), vec3<f32>(1.0));
  let p = t * f32(n - 1u);
  let bi = min(vec3<u32>(n - 2u), vec3<u32>(floor(p)));
  let f = p - vec3<f32>(bi);
  var i = 0u;
  var j = 1u;
  var k = 2u;
  var t2 = 0u;
  if (comp(f, j) > comp(f, i)) { t2 = i; i = j; j = t2; }
  if (comp(f, k) > comp(f, j)) { t2 = j; j = k; k = t2; }
  if (comp(f, j) > comp(f, i)) { t2 = i; i = j; j = t2; }
  let base = bi.x + n * (bi.y + n * bi.z);
  let h = base + stride(i, n);
  let l = h + stride(j, n);
  let q = l + stride(k, n);
  let fi = comp(f, i);
  let fj = comp(f, j);
  let fk = comp(f, k);
  return luts[off + base].xyz * (1.0 - fi) + luts[off + h].xyz * (fi - fj)
       + luts[off + l].xyz * (fj - fk) + luts[off + q].xyz * fk;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= arrayLength(&src_buf)) { return; }
  let v = src_buf[i].xyz;
  let slog = (P.flags.x & 1u) != 0u;
  let srgb = (P.flags.x & 16u) != 0u;
  let raw = (P.flags.x & 32u) != 0u;
  var lin: vec3<f32>;
  if (slog) {
    lin = slog3_dec3(vec3<f32>(P.misc.z) + P.misc.w * v);
  } else if (srgb) {
    lin = vec3<f32>(srgb_decode(v.x), srgb_decode(v.y), srgb_decode(v.z));
  } else if (raw) {
    lin = v; // 相機 RAW：線性
  } else {
    lin = vec3<f32>(bt1886_decode(v.x), bt1886_decode(v.y), bt1886_decode(v.z));
  }
  var aces = mv(P.to_aces, lin);
  aces = mv(P.wb, aces) * P.misc.x;
  var cct = cdl3(cct_encode3(aces));
  var acesg = cct_decode3(cct);
  if ((P.flags.x & 2u) != 0u) {
    if (P.scene.z == 0u) {
      cct = tetra(P.scene.x, P.scene.y, P.scene_min.xyz, P.scene_max.xyz, cct);
    } else {
      let e = tetra(P.scene.x, P.scene.y, P.scene_min.xyz, P.scene_max.xyz, slog3_enc3(mv(P.scene_from, acesg)));
      cct = cct_encode3(mv(P.scene_to, slog3_dec3(e)));
    }
    acesg = cct_decode3(cct);
  }
  var disp: vec3<f32>;
  if (slog || raw) {
    if ((P.flags.x & 4u) != 0u) {
      var x: vec3<f32>;
      if (P.output_lut.z == 0u) {
        x = cct_encode3(acesg);
      } else {
        x = slog3_enc3(mv(P.out_from, acesg));
      }
      disp = tetra(P.output_lut.x, P.output_lut.y, P.out_min.xyz, P.out_max.xyz, x);
    } else {
      var px = vec4<f32>(acesg, 1.0);
      disp = OCIOMain_u0028_vf4_u003b(&px).xyz;
    }
  } else {
    let l = mv(P.from_aces709, acesg);
    if (srgb) {
      disp = vec3<f32>(srgb_encode(l.x), srgb_encode(l.y), srgb_encode(l.z));
    } else {
      disp = vec3<f32>(bt1886_encode(l.x), bt1886_encode(l.y), bt1886_encode(l.z));
    }
  }
  if ((P.flags.x & 8u) != 0u) {
    disp = tetra(P.display_lut.x, P.display_lut.y, P.disp_min.xyz, P.disp_max.xyz, disp);
  }
  dst_buf[i] = vec4<f32>(disp, 1.0);
}
