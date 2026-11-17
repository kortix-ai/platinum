import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import type { JourneyScene, PointerInfo } from './types';
import { makeStudioEnv } from './env';
import { makeCrossfadeMaterial, makeBrightMaterial, makeBlurMaterial, makePresentMaterial } from './post';

// Owns the renderer + scene render targets + the HDR bloom post pipeline.
// Maps master scroll p∈[0,1] onto N scene bands (with crossfade overlap),
// renders the active scene (+ neighbour during a crossfade) to targets, then:
//   crossfade → bright-pass → blur H → blur V → present(scene+bloom+grain).
export class SceneManager {
  private renderer: THREE.WebGLRenderer;
  private scenes: JourneyScene[] = [];
  private env: THREE.Texture;
  private width: number; private height: number; private dpr: number;

  private rtA: THREE.WebGLRenderTarget;
  private rtB: THREE.WebGLRenderTarget;
  private rtComp: THREE.WebGLRenderTarget;
  private bloomA: THREE.WebGLRenderTarget;
  private bloomB: THREE.WebGLRenderTarget;

  private xfade: THREE.ShaderMaterial;
  private bright: THREE.ShaderMaterial;
  private blur: THREE.ShaderMaterial;
  private present: THREE.ShaderMaterial;
  private quad: FullScreenQuad;

  private activeIdx = -1; private incomingIdx = -1;
  private built = new Set<number>();
  private readonly crossfade = 0.26;
  private _pending = { a: 0, b: 0, mix: 0 };

  constructor(renderer: THREE.WebGLRenderer, width: number, height: number) {
    this.renderer = renderer;
    this.width = width; this.height = height;
    this.dpr = renderer.getPixelRatio();
    this.env = makeStudioEnv(renderer);

    const hdr: THREE.RenderTargetOptions = { type: THREE.HalfFloatType, colorSpace: THREE.LinearSRGBColorSpace };
    const msaa: THREE.RenderTargetOptions = { ...hdr, samples: Math.min(4, (renderer.capabilities as { maxSamples?: number }).maxSamples ?? 4) };
    this.rtA = new THREE.WebGLRenderTarget(this.tw(), this.th(), msaa);
    this.rtB = new THREE.WebGLRenderTarget(this.tw(), this.th(), msaa);
    this.rtComp = new THREE.WebGLRenderTarget(this.tw(), this.th(), hdr);
    this.bloomA = new THREE.WebGLRenderTarget(this.bw(), this.bh(), hdr);
    this.bloomB = new THREE.WebGLRenderTarget(this.bw(), this.bh(), hdr);

    this.xfade = makeCrossfadeMaterial();
    this.bright = makeBrightMaterial();
    this.blur = makeBlurMaterial();
    this.present = makePresentMaterial();
    this.quad = new FullScreenQuad(this.xfade);
  }

  private tw() { return Math.max(1, Math.round(this.width * this.dpr)); }
  private th() { return Math.max(1, Math.round(this.height * this.dpr)); }
  private bw() { return Math.max(1, Math.round(this.width * this.dpr * 0.5)); }
  private bh() { return Math.max(1, Math.round(this.height * this.dpr * 0.5)); }

  register(scene: JourneyScene) { this.scenes.push(scene); }

  private ensureBuilt(i: number) {
    if (i < 0 || i >= this.scenes.length || this.built.has(i)) return;
    this.scenes[i].build({ renderer: this.renderer, env: this.env, width: this.width, height: this.height });
    this.scenes[i].resize(this.width, this.height);
    this.built.add(i);
  }

  private resolve(p: number) {
    const n = this.scenes.length;
    const seg = Math.min(p, 0.99999) * n;
    let i = Math.floor(seg); if (i >= n) i = n - 1;
    const f = seg - i;
    let a = i, b = i, mix = 0;
    const cz = this.crossfade;
    if (f > 1 - cz && i < n - 1) { a = i; b = i + 1; const t = (f - (1 - cz)) / cz; mix = t * t * (3 - 2 * t); }
    return { a, b, mix, seg };
  }

  update(p: number, mouse: PointerInfo, t: number, dt: number) {
    const { a, b, mix, seg } = this.resolve(p);
    this.ensureBuilt(a); if (b !== a) this.ensureBuilt(b);

    if (a !== this.activeIdx || b !== this.incomingIdx) {
      for (let i = 0; i < this.scenes.length; i++) this.scenes[i].setActive?.(i === a || i === b);
      this.activeIdx = a; this.incomingIdx = b;
    }

    // Each scene INSTANCE updates once per frame: the satellite is registered for two bands, and during their
    // crossfade both slots are the same object. (It used to skip its own second call by comparing t with the
    // last frame's t, which also skipped every frame once motion.ts stopped the clock under reduced motion:
    // the satellite then ignored the scroll through both its bands.)
    this.scenes[a].update(Math.min(Math.max(seg - a, 0), 1), mouse, t, dt);
    if (b !== a && this.scenes[b] !== this.scenes[a]) this.scenes[b].update(Math.min(Math.max(seg - b, 0), 1), mouse, t, dt);

    this.xfade.uniforms.uMix.value = mix;
    this._pending = { a, b, mix };
  }

  render() {
    const { a, b, mix } = this._pending;
    const r = this.renderer;

    // 1) scenes → targets
    r.setRenderTarget(this.rtA); r.clear(); r.render(this.scenes[a].scene, this.scenes[a].camera);
    if (mix > 0.0001 && b !== a) { r.setRenderTarget(this.rtB); r.clear(); r.render(this.scenes[b].scene, this.scenes[b].camera); }

    // 2) crossfade → rtComp
    this.xfade.uniforms.tA.value = this.rtA.texture;
    this.xfade.uniforms.tB.value = this.rtB.texture;
    this.quad.material = this.xfade;
    r.setRenderTarget(this.rtComp); r.clear(); this.quad.render(r);

    // 3) bright-pass → bloomA (half res)
    this.bright.uniforms.tDiffuse.value = this.rtComp.texture;
    this.quad.material = this.bright;
    r.setRenderTarget(this.bloomA); r.clear(); this.quad.render(r);

    // 4) blur H (bloomA → bloomB), blur V (bloomB → bloomA)
    this.blur.uniforms.uTexel.value.set(1 / this.bw(), 1 / this.bh());
    this.quad.material = this.blur;
    this.blur.uniforms.tDiffuse.value = this.bloomA.texture;
    this.blur.uniforms.uDir.value.set(1, 0);
    r.setRenderTarget(this.bloomB); r.clear(); this.quad.render(r);
    this.blur.uniforms.tDiffuse.value = this.bloomB.texture;
    this.blur.uniforms.uDir.value.set(0, 1);
    r.setRenderTarget(this.bloomA); r.clear(); this.quad.render(r);

    // 5) present → screen
    this.present.uniforms.tScene.value = this.rtComp.texture;
    this.present.uniforms.tBloom.value = this.bloomA.texture;
    this.quad.material = this.present;
    r.setRenderTarget(null); this.quad.render(r);
  }

  pointerDown(pt: PointerInfo) { if (this.activeIdx >= 0) this.scenes[this.activeIdx].onPointerDown?.(pt); }

  resize(width: number, height: number) {
    this.width = width; this.height = height; this.dpr = this.renderer.getPixelRatio();
    this.rtA.setSize(this.tw(), this.th());
    this.rtB.setSize(this.tw(), this.th());
    this.rtComp.setSize(this.tw(), this.th());
    this.bloomA.setSize(this.bw(), this.bh());
    this.bloomB.setSize(this.bw(), this.bh());
    for (const i of this.built) this.scenes[i].resize(width, height);
  }

  dispose() {
    for (const i of this.built) this.scenes[i].dispose();
    this.rtA.dispose(); this.rtB.dispose(); this.rtComp.dispose();
    this.bloomA.dispose(); this.bloomB.dispose();
    this.quad.dispose();
    this.xfade.dispose(); this.bright.dispose(); this.blur.dispose(); this.present.dispose();
    this.env.dispose();
  }
}
