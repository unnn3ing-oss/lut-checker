'use strict'
// Copies the ACES 2.0 WGSL functions and their lookup textures from the P0 generated output
// (p0/aces2, produced by OpenColorIO 2.6.0 via p0/aces2/build.py) into this folder.
// Only the function bodies are kept; the P0 entry point and its bindings are dropped, because
// pipeline.wgsl declares tex0_/tex1_ itself and owns the bindings.
const fs = require('fs')
const path = require('path')

const P0 = path.join(__dirname, '..', '..', '..', 'p0', 'aces2')
const src = fs.readFileSync(path.join(P0, 'shader.wgsl'), 'utf8')
const start = src.indexOf('fn ocio_remap')
const end = src.indexOf('fn main_1()')
if (start < 0 || end < 0 || end < start) throw Error('unexpected P0 shader layout')
const body = src.slice(start, end)
if (/unnamed|gl_GlobalInvocationID/.test(body)) throw Error('ACES body references entry-point bindings')
const header = src.split('\n').slice(0, 2).join('\n')
fs.writeFileSync(path.join(__dirname, 'aces2.wgsl'),
  header + '\n// Function bodies only, extracted by core/color/gpu/extract-aces2.js. Do not edit by hand.\n' + body)

const samples = JSON.parse(fs.readFileSync(path.join(P0, 'samples.json'), 'utf8'))
const textures = samples.textures.map(t => ({ binding: t.binding, width: t.width, channels: t.channels, values: t.values }))
fs.writeFileSync(path.join(__dirname, 'aces2-textures.json'), JSON.stringify(textures) + '\n')
console.log('wrote aces2.wgsl and aces2-textures.json', textures.map(t => [t.width, t.channels]))
