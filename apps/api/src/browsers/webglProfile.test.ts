// The WebGL profiles: every figure is Chrome's own on that backend (webglProfile.ts says where it was
// read), and they agree with one another the way ANGLE derives them, so no page can find two that
// contradict.

import { expect, test } from 'bun:test';
import { GL, webglProfileFor } from './webglProfile';

const D3D11_INTEL = 'ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)';
const D3D11_NVIDIA = 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 (0x00001F82) Direct3D11 vs_5_0 ps_5_0, D3D11)';
const MESA_INTEL = 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)';
const MESA_AMD = 'ANGLE (AMD, AMD Radeon Graphics (radeonsi, renoir, LLVM 15.0.7, DRM 3.54, 6.5.0-35-generic), OpenGL 4.6)';
const METAL = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)';
const get = (r: string) => { const p = webglProfileFor(r)!; return (k: keyof typeof GL) => p.params[GL[k]]; };

test('Direct3D 11: the limits every real Windows capture reports, NVIDIA one vertex register short', () => {
  const intel = get(D3D11_INTEL), nvidia = get(D3D11_NVIDIA);
  expect([intel('MAX_TEXTURE_SIZE'), intel('MAX_RENDERBUFFER_SIZE'), intel('MAX_VIEWPORT_DIMS'), intel('ALIASED_POINT_SIZE_RANGE')])
    .toEqual([16384, 16384, [32767, 32767], [1, 1024]]);
  expect([intel('MAX_VARYING_VECTORS'), intel('MAX_FRAGMENT_UNIFORM_VECTORS'), intel('MAX_TEXTURE_IMAGE_UNITS'), intel('MAX_COMBINED_TEXTURE_IMAGE_UNITS')])
    .toEqual([30, 1024, 16, 32]);
  expect([intel('MAX_VERTEX_UNIFORM_VECTORS'), nvidia('MAX_VERTEX_UNIFORM_VECTORS')]).toEqual([4096, 4095]);
  expect([intel('MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS'), nvidia('MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS')]).toEqual([212992, 212988]);
  expect(webglProfileFor(D3D11_INTEL)!.hide).toEqual(['WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc', 'WEBGL_compressed_texture_etc1']);
});

test('Mesa and Metal: the WebGL 1 limits of real captures, per driver; ETC and ASTC hidden only where the GPU lacks them', () => {
  expect([get(MESA_INTEL)('ALIASED_POINT_SIZE_RANGE'), get(MESA_INTEL)('ALIASED_LINE_WIDTH_RANGE'), get(MESA_INTEL)('MAX_VIEWPORT_DIMS')]).toEqual([[1, 255], [1, 7.375], [16384, 16384]]);
  expect([get(MESA_AMD)('ALIASED_POINT_SIZE_RANGE'), get(MESA_AMD)('ALIASED_LINE_WIDTH_RANGE')]).toEqual([[1, 2048], [1, 2048]]);
  expect([get(METAL)('ALIASED_POINT_SIZE_RANGE'), get(METAL)('MAX_VARYING_VECTORS')]).toEqual([[1, 511], 30]);
  expect([webglProfileFor(MESA_INTEL)!.hide, webglProfileFor(METAL)!.hide, webglProfileFor(MESA_AMD)!.hide.length]).toEqual([[], [], 3]);
  // A renderer of no known backend reports the guest's own.
  expect(webglProfileFor('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)')).toBeNull();
});

test('every profile agrees with itself as ANGLE derives one limit from another', () => {
  for (const r of [D3D11_INTEL, D3D11_NVIDIA, MESA_INTEL, MESA_AMD, METAL]) {
    const p = get(r);
    const n = (k: keyof typeof GL) => p(k) as number;
    // A vector is 4 components; a varying is one output of the vertex stage and one input of the fragment one.
    expect(n('MAX_VERTEX_UNIFORM_COMPONENTS')).toBe(n('MAX_VERTEX_UNIFORM_VECTORS') * 4);
    expect(n('MAX_FRAGMENT_UNIFORM_COMPONENTS')).toBe(n('MAX_FRAGMENT_UNIFORM_VECTORS') * 4);
    expect([n('MAX_VARYING_COMPONENTS'), n('MAX_VERTEX_OUTPUT_COMPONENTS'), n('MAX_FRAGMENT_INPUT_COMPONENTS')]).toEqual(Array(3).fill(n('MAX_VARYING_VECTORS') * 4));
    expect(n('MAX_COMBINED_TEXTURE_IMAGE_UNITS')).toBe(n('MAX_TEXTURE_IMAGE_UNITS') + n('MAX_VERTEX_TEXTURE_IMAGE_UNITS'));
    // ANGLE's combined uniform components: blocks x block size / 4 + the stage's own (the guest's
    // 14 blocks of 64 KiB where the profile does not set them).
    const blocks = (p('MAX_VERTEX_UNIFORM_BLOCKS') as number | undefined) ?? 14, size = (p('MAX_UNIFORM_BLOCK_SIZE') as number | undefined) ?? 65536;
    expect(n('MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS')).toBe(blocks * size / 4 + n('MAX_VERTEX_UNIFORM_COMPONENTS'));
    expect(n('MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS')).toBe(blocks * size / 4 + n('MAX_FRAGMENT_UNIFORM_COMPONENTS'));
    // The viewport holds the largest renderbuffer; every texture fits the viewport.
    expect((p('MAX_VIEWPORT_DIMS') as number[])[0]).toBeGreaterThanOrEqual(n('MAX_RENDERBUFFER_SIZE'));
    expect(n('MAX_TEXTURE_SIZE')).toBe(n('MAX_RENDERBUFFER_SIZE'));
    expect(n('STENCIL_BITS')).toBe(8);
    // What SwiftShader can do it says itself: no profile claims more multisampling.
    expect(webglProfileFor(r)!.params[0x8d57]).toBeUndefined();
  }
});
