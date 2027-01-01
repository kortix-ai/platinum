// What WebGL reports on the GPU a fingerprint names: the limits, shader precisions and extensions of
// Chrome on that GPU, where the guest's own renderer (SwiftShader, on the CPU) reports others. The
// init script (guest/stealth.cjs) answers getParameter, getShaderPrecisionFormat and the extension
// lists from it; nothing else of the renderer changes.
//
// Every figure here was read off real Chrome, never derived:
//   - Windows (ANGLE on Direct3D 11): 54 Chrome captures of the Vinyzu chrome-fingerprints set (as
//     normalised in okasi/stealth-guard profiles/clearcote), 20 Intel, 28 NVIDIA and 6 AMD GPUs,
//     the drawn ones among them. Every limit agrees across all 54 but three, which go by vendor
//     (MAX_VERTEX_UNIFORM_VECTORS and its components: NVIDIA reserves one register; MAX_SAMPLES).
//     They are ANGLE's Direct3D 11 feature-level caps (renderer11_utils.cpp GenerateCaps), which is
//     why they do not move with the GPU or the Chrome version.
//   - Linux (ANGLE on Mesa's OpenGL 4.6) and macOS (ANGLE on Metal): the WebGL 1 limits, bit depths
//     and precisions in 39 361 fingerprint captures of Arkose Labs' collector (Arker1337/
//     funcaptcha-solver nfps), every capture of the drawn renderers' families agreeing: Mesa Intel
//     KBL and TGL GT2 (66), AMD Renoir on radeonsi (38), Chrome on Apple M1 Pro over Metal (2). Those captures
//     carry no WebGL 2 limits, so for Linux and macOS only the WebGL 2 limits that are fixed
//     multiples of a WebGL 1 one (a uniform or varying vector is 4 components) are answered; the
//     rest stay the renderer's own.
// Left as the renderer's own everywhere, because the renderer could not back them: MAX_SAMPLES
// (SwiftShader multisamples 4x; a page that asks for the 8x or 16x real GPUs list would fail),
// the drawing buffer of a canvas wider than SwiftShader's 8192 px, and extensions SwiftShader does
// not have (KHR_parallel_shader_compile, which every real capture lists). Extensions it has that
// the real GPU's Chrome does not (ETC and ASTC textures, which Direct3D 11 and radeonsi lack) are
// hidden: a page can neither list them nor turn them on.

/** GL enums by name, the values a page passes to getParameter. */
export const GL = {
  ALIASED_LINE_WIDTH_RANGE: 0x846e, ALIASED_POINT_SIZE_RANGE: 0x846d, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
  MAX_CUBE_MAP_TEXTURE_SIZE: 0x851c, MAX_FRAGMENT_UNIFORM_VECTORS: 0x8dfd, MAX_RENDERBUFFER_SIZE: 0x84e8,
  MAX_TEXTURE_IMAGE_UNITS: 0x8872, MAX_TEXTURE_SIZE: 0x0d33, MAX_VARYING_VECTORS: 0x8dfc, MAX_VERTEX_ATTRIBS: 0x8869,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c, MAX_VERTEX_UNIFORM_VECTORS: 0x8dfb, MAX_VIEWPORT_DIMS: 0x0d3a, STENCIL_BITS: 0x0d57,
  MAX_3D_TEXTURE_SIZE: 0x8073, MAX_ARRAY_TEXTURE_LAYERS: 0x88ff, MAX_COLOR_ATTACHMENTS: 0x8cdf, MAX_DRAW_BUFFERS: 0x8824,
  MAX_ELEMENT_INDEX: 0x8d6b, MAX_ELEMENTS_INDICES: 0x80e9, MAX_ELEMENTS_VERTICES: 0x80e8, MAX_FRAGMENT_INPUT_COMPONENTS: 0x9125,
  MAX_FRAGMENT_UNIFORM_BLOCKS: 0x8a2d, MAX_FRAGMENT_UNIFORM_COMPONENTS: 0x8b49, MAX_PROGRAM_TEXEL_OFFSET: 0x8905,
  MIN_PROGRAM_TEXEL_OFFSET: 0x8904, MAX_TEXTURE_LOD_BIAS: 0x84fd, MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS: 0x8c8a,
  MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS: 0x8c8b, MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS: 0x8c80, MAX_UNIFORM_BLOCK_SIZE: 0x8a30,
  MAX_UNIFORM_BUFFER_BINDINGS: 0x8a2f, MAX_VARYING_COMPONENTS: 0x8b4b, MAX_VERTEX_OUTPUT_COMPONENTS: 0x9122,
  MAX_VERTEX_UNIFORM_BLOCKS: 0x8a2b, MAX_VERTEX_UNIFORM_COMPONENTS: 0x8b4a, MAX_COMBINED_UNIFORM_BLOCKS: 0x8a2e,
  MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS: 0x8a31, MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS: 0x8a33,
} as const;
type Name = keyof typeof GL;
type Limits = Partial<Record<Name, number | [number, number]>>;

/** The WebGL a fingerprint presents: getParameter answers by enum, the extensions it hides, and
 *  whether every shader precision is IEEE single (float 127/127/23, int 31/30/0) as on every real
 *  desktop GPU here (SwiftShader reports half precision for lowp and mediump). */
export type WebglProfile = { params: Record<string, number | [number, number]>; hide: string[]; ieee: true };

/** Direct3D 11 feature level 11 (every Windows capture), WebGL 1 and 2. STENCIL_BITS is the default
 *  framebuffer's, which Direct3D gives 8 bits whether or not the page asked for a stencil. */
const D3D11: Limits = {
  MAX_TEXTURE_SIZE: 16384, MAX_CUBE_MAP_TEXTURE_SIZE: 16384, MAX_RENDERBUFFER_SIZE: 16384, MAX_VIEWPORT_DIMS: [32767, 32767],
  ALIASED_POINT_SIZE_RANGE: [1, 1024], ALIASED_LINE_WIDTH_RANGE: [1, 1], MAX_VERTEX_ATTRIBS: 16, MAX_VARYING_VECTORS: 30,
  MAX_FRAGMENT_UNIFORM_VECTORS: 1024, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 32, MAX_VERTEX_TEXTURE_IMAGE_UNITS: 16,
  MAX_TEXTURE_IMAGE_UNITS: 16, STENCIL_BITS: 8,
  MAX_3D_TEXTURE_SIZE: 2048, MAX_ARRAY_TEXTURE_LAYERS: 2048, MAX_COLOR_ATTACHMENTS: 8, MAX_DRAW_BUFFERS: 8,
  MAX_ELEMENT_INDEX: 4294967294, MAX_ELEMENTS_INDICES: 2147483647, MAX_ELEMENTS_VERTICES: 2147483647,
  MAX_FRAGMENT_INPUT_COMPONENTS: 120, MAX_FRAGMENT_UNIFORM_BLOCKS: 12, MAX_FRAGMENT_UNIFORM_COMPONENTS: 4096,
  MAX_PROGRAM_TEXEL_OFFSET: 7, MIN_PROGRAM_TEXEL_OFFSET: -8, MAX_TEXTURE_LOD_BIAS: 2,
  MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS: 120, MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS: 4,
  MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS: 4, MAX_UNIFORM_BLOCK_SIZE: 65536, MAX_UNIFORM_BUFFER_BINDINGS: 24,
  MAX_VARYING_COMPONENTS: 120, MAX_VERTEX_OUTPUT_COMPONENTS: 120, MAX_VERTEX_UNIFORM_BLOCKS: 12,
  MAX_COMBINED_UNIFORM_BLOCKS: 24, MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS: 200704,
  MAX_VERTEX_UNIFORM_VECTORS: 4096, MAX_VERTEX_UNIFORM_COMPONENTS: 16384, MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS: 212992,
};
/** NVIDIA's driver gives one vertex register fewer (ANGLE skipVSConstantRegisterZero): 28 of 28 captures. */
const D3D11_NVIDIA: Limits = { ...D3D11, MAX_VERTEX_UNIFORM_VECTORS: 4095, MAX_VERTEX_UNIFORM_COMPONENTS: 16380, MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS: 212988 };

/** The WebGL 2 limits that follow from WebGL 1 ones: 4 components a vector. The combined uniform
 *  components are ANGLE's sum (blocks x block size / 4 + components) over the renderer's own 14
 *  blocks of 64 KiB, which stay; so all of them agree with one another. */
const fromVectors = (uniform: number, varying: number): Limits => ({
  MAX_VERTEX_UNIFORM_COMPONENTS: uniform * 4, MAX_FRAGMENT_UNIFORM_COMPONENTS: uniform * 4,
  MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS: 14 * 16384 + uniform * 4, MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS: 14 * 16384 + uniform * 4,
  MAX_VARYING_COMPONENTS: varying * 4, MAX_VERTEX_OUTPUT_COMPONENTS: varying * 4, MAX_FRAGMENT_INPUT_COMPONENTS: varying * 4,
});
/** Mesa's OpenGL 4.6 on Linux, WebGL 1 (Intel iris and AMD radeonsi agree but for the point and line ranges). */
const MESA: Limits = {
  MAX_TEXTURE_SIZE: 16384, MAX_CUBE_MAP_TEXTURE_SIZE: 16384, MAX_RENDERBUFFER_SIZE: 16384, MAX_VIEWPORT_DIMS: [16384, 16384],
  MAX_VERTEX_ATTRIBS: 16, MAX_VARYING_VECTORS: 32, MAX_VERTEX_UNIFORM_VECTORS: 1024, MAX_FRAGMENT_UNIFORM_VECTORS: 1024,
  MAX_COMBINED_TEXTURE_IMAGE_UNITS: 64, MAX_VERTEX_TEXTURE_IMAGE_UNITS: 32, MAX_TEXTURE_IMAGE_UNITS: 32, STENCIL_BITS: 8,
  ...fromVectors(1024, 32),
};
const MESA_INTEL: Limits = { ...MESA, ALIASED_POINT_SIZE_RANGE: [1, 255], ALIASED_LINE_WIDTH_RANGE: [1, 7.375] };
const MESA_AMD: Limits = { ...MESA, ALIASED_POINT_SIZE_RANGE: [1, 2048], ALIASED_LINE_WIDTH_RANGE: [1, 2048] };
/** Metal on Apple silicon, WebGL 1. */
const METAL: Limits = {
  MAX_TEXTURE_SIZE: 16384, MAX_CUBE_MAP_TEXTURE_SIZE: 16384, MAX_RENDERBUFFER_SIZE: 16384, MAX_VIEWPORT_DIMS: [16384, 16384],
  ALIASED_POINT_SIZE_RANGE: [1, 511], ALIASED_LINE_WIDTH_RANGE: [1, 1], MAX_VERTEX_ATTRIBS: 16, MAX_VARYING_VECTORS: 30,
  MAX_VERTEX_UNIFORM_VECTORS: 1024, MAX_FRAGMENT_UNIFORM_VECTORS: 1024, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 32,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS: 16, MAX_TEXTURE_IMAGE_UNITS: 16, STENCIL_BITS: 8, ...fromVectors(1024, 30),
};

/** Compressed formats Chrome lists only where the GPU decodes them: never on Direct3D 11 (2 817 Intel,
 *  1 788 NVIDIA and 2 550 AMD Windows captures: 0 to 3 list them) nor on radeonsi (0 of 38); Mesa
 *  Intel and Metal list them (62 to 65 of 66 and 2 of 2). SwiftShader lists all three. */
const NO_ETC_ASTC = ['WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc', 'WEBGL_compressed_texture_etc1'];

/** The profile for an unmasked renderer of the fingerprint tables (fingerprint.ts GPUS), by its
 *  backend and vendor; null for a renderer it does not know, which then reports the guest's own. */
export function webglProfileFor(renderer: string): WebglProfile | null {
  const [limits, hide] = /Direct3D11/.test(renderer) ? [/^ANGLE \(NVIDIA,/.test(renderer) ? D3D11_NVIDIA : D3D11, NO_ETC_ASTC]
    : /^ANGLE \(Intel, Mesa Intel/.test(renderer) ? [MESA_INTEL, []]
      : /^ANGLE \(AMD, .*radeonsi/.test(renderer) ? [MESA_AMD, NO_ETC_ASTC]
        : /^ANGLE \(Apple, ANGLE Metal Renderer/.test(renderer) ? [METAL, []]
          : [null, []];
  if (!limits) return null;
  const params: WebglProfile['params'] = {};
  for (const [k, v] of Object.entries(limits)) params[GL[k as Name]] = v!;
  return { params, hide: [...hide], ieee: true };
}
