// YUV 4:2:2 10-bit → RGB 的係數（renderer 的 WebGPU 著色器與測試共用，避免兩處各寫一份）。
// 範圍：tv 為 Y 64–940、C 64–960（除數 876／896）；pc 為 0–1023（除數 1023）。
// 矩陣：bt709、bt601（含 bt470bg／smpte170m）、bt2020nc。未標記時：720 以上視為 bt709，其餘為 bt601。
// 色度取樣：4:2:2 水平減半，每對亮度共用同一個色度（最近鄰，與 FFmpeg 的 yuv422 轉換一致）。
(function (root) {
  'use strict'
  const LEVELS = {
    tv: { yOff: 64, yDen: 876, cDen: 896 },
    pc: { yOff: 0, yDen: 1023, cDen: 1023 },
  }
  const MATRIX = {
    bt709: { kr: 0.2126, kb: 0.0722 },
    bt601: { kr: 0.299, kb: 0.114 },
    bt2020nc: { kr: 0.2627, kb: 0.0593 },
  }

  function rangeOf(range) {
    return range === 'pc' || range === 'jpeg' ? 'pc' : 'tv'
  }

  function matrixOf(space, height) {
    if (space === 'bt709' || space === 'bt601' || space === 'bt2020nc') return space
    if (space === 'bt470bg' || space === 'smpte170m') return 'bt601'
    return height >= 720 ? 'bt709' : 'bt601'
  }

  // 著色器的 uniform：lev = [Y 偏移, 1/Y 除數, 1/C 除數, 512]；coef = [R 的 Cr 係數, G 的 Cb 係數, G 的 Cr 係數, B 的 Cb 係數]。
  function uniformsFor({ range, space, height }) {
    const lv = LEVELS[rangeOf(range)]
    const m = MATRIX[matrixOf(space, height)]
    const kg = 1 - m.kb - m.kr
    return {
      lev: [lv.yOff, 1 / lv.yDen, 1 / lv.cDen, 512],
      coef: [2 * (1 - m.kr), (2 * m.kb * (1 - m.kb)) / kg, (2 * m.kr * (1 - m.kr)) / kg, 2 * (1 - m.kb)],
    }
  }

  // 單一像素（參考實作，與著色器相同的算式）。y、cb、cr 為 10-bit 碼值，回傳 0–1 的 RGB。
  function pixelToRgb(y, cb, cr, u) {
    const yy = (y - u.lev[0]) * u.lev[1]
    const cbb = (cb - u.lev[3]) * u.lev[2]
    const crr = (cr - u.lev[3]) * u.lev[2]
    const clamp = v => (v < 0 ? 0 : v > 1 ? 1 : v)
    return [
      clamp(yy + u.coef[0] * crr),
      clamp(yy - u.coef[1] * cbb - u.coef[2] * crr),
      clamp(yy + u.coef[3] * cbb),
    ]
  }

  // 整張影格的參考轉換：buf 為 yuv422p10le（Y、Cb、Cr 依序的平面，小端序 16-bit）。回傳 RGBA8（Uint8ClampedArray）。
  function frameToRgba8(buf, width, height, u) {
    const view = new Uint16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2)
    const cw = width / 2
    const yPlane = 0
    const cbPlane = width * height
    const crPlane = cbPlane + cw * height
    const out = new Uint8ClampedArray(width * height * 4)
    for (let row = 0; row < height; row++) {
      for (let x = 0; x < width; x++) {
        const y = view[yPlane + row * width + x]
        const c = row * cw + (x >> 1)
        const rgb = pixelToRgb(y, view[cbPlane + c], view[crPlane + c], u)
        const o = (row * width + x) * 4
        out[o] = Math.round(rgb[0] * 255)
        out[o + 1] = Math.round(rgb[1] * 255)
        out[o + 2] = Math.round(rgb[2] * 255)
        out[o + 3] = 255
      }
    }
    return out
  }

  const api = { LEVELS, MATRIX, rangeOf, matrixOf, uniformsFor, pixelToRgb, frameToRgba8 }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.CglYuv = api
})(typeof window !== 'undefined' ? window : globalThis)
