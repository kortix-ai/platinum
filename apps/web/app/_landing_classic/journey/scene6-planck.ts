import * as THREE from 'three';
import type { JourneyScene, PointerInfo, SceneBuildCtx } from './types';

// SCENE 6 — Planck scale. The 2D quantum-foam lattice coarsens until it is a
// single square, and THAT square seamlessly becomes the FRONT FACE of a plain
// 3D wireframe cube — the irreducible Planck cell — which then ROTATES to
// reveal its 3D nature. Grid before = 2D; the final quantum of space = 3D.
//
// Seamless trick: an ORTHOGRAPHIC camera + the cube scaled so its head-on
// front face exactly matches the foam's final square (same centre, same size).
// During the hand-off the cube is head-on (looks identical to the square) and
// the foam cross-fades out under it; only AFTER that does the cube rotate.
const WHITE = 0xf2f2f5;

// the foam coarsens to this many cells; the centre cell becomes the cube face.
const CELLS_FINAL = 4;
// half-size of one cell (and of the cube front face) in centred coords where
// the vertical screen spans 1.0 → HS = 0.5 / cells.
const HS = 0.5 / CELLS_FINAL;

export class PlanckScene implements JourneyScene {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.OrthographicCamera;
  grain = 0.14;

  private foamMat?: THREE.ShaderMaterial;
  private cube = new THREE.Group();
  private cubeMat?: THREE.LineBasicMaterial;
  private disposables: { dispose(): void }[] = [];
  private mx = 0; private my = 0;
  private aspect = 1;

  constructor() {
    // ortho, top=1 → a world half-height of `h` maps to NDC h. Cube front face
    // (unit cube × scale) half = 0.5·scale; we set scale = 4·HS so the face
    // half maps to HS in the same centred coords the foam square uses.
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 100);
    this.camera.position.set(0, 0, 5);
    this.camera.lookAt(0, 0, 0);
  }

  build(ctx: SceneBuildCtx) {
    // ── 2D quantum-foam backdrop (fullscreen, camera-independent) ────────
    const geo = new THREE.PlaneGeometry(2, 2);
    const foamMat = new THREE.ShaderMaterial({
      depthTest: false, depthWrite: false,
      uniforms: {
        uTime: { value: 0 }, uLocal: { value: 0 },
        uRes: { value: new THREE.Vector2(ctx.width, ctx.height) },
        uMouse: { value: new THREE.Vector2(0, 0) },
        uHot: { value: new THREE.Color(0xcdb6ff) }, uCold: { value: new THREE.Color(0x07060d) },
        uHS: { value: HS },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        varying vec2 vUv;
        uniform float uTime, uLocal, uHS;
        uniform vec2 uRes, uMouse;
        uniform vec3 uHot, uCold;
        vec3 permute(vec3 x){ return mod(((x*34.0)+1.0)*x,289.0); }
        float snoise(vec2 v){
          const vec4 C=vec4(0.211324865405187,0.366025403784439,-0.577350269189626,0.024390243902439);
          vec2 i=floor(v+dot(v,C.yy)); vec2 x0=v-i+dot(i,C.xx);
          vec2 i1=(x0.x>x0.y)?vec2(1.0,0.0):vec2(0.0,1.0);
          vec4 x12=x0.xyxy+C.xxzz; x12.xy-=i1; i=mod(i,289.0);
          vec3 p=permute(permute(i.y+vec3(0.0,i1.y,1.0))+i.x+vec3(0.0,i1.x,1.0));
          vec3 m=max(0.5-vec3(dot(x0,x0),dot(x12.xy,x12.xy),dot(x12.zw,x12.zw)),0.0);
          m=m*m; m=m*m;
          vec3 x=2.0*fract(p*C.www)-1.0; vec3 h=abs(x)-0.5; vec3 ox=floor(x+0.5); vec3 a0=x-ox;
          m*=1.79284291400159-0.85373472095314*(a0*a0+h*h);
          vec3 g; g.x=a0.x*x0.x+h.x*x0.y; g.yz=a0.yz*x12.xz+h.yz*x12.yw;
          return 130.0*dot(m,g);
        }
        float fbm(vec2 p){ float v=0.0,a=0.5; for(int i=0;i<5;i++){ v+=a*snoise(p); p*=2.0; a*=0.5; } return v; }
        void main(){
          float aspect = uRes.x / max(1.0, uRes.y);
          vec2 p = vUv - 0.5; p.x *= aspect;
          float prog = smoothstep(0.0, 0.6, uLocal);   // foam fully converged by ~0.6
          float settle = 1.0 - smoothstep(0.35, 0.62, uLocal);
          p += uMouse * 0.05 * settle;
          float ease = smoothstep(0.0, 1.0, prog);

          // pixelated foam coarsening about the centre. Grid is shifted by
          // half a cell (q+0.5) so a single cell is CENTRED on screen (no grid
          // line through the middle) — that centre cell becomes the cube face.
          float cells = mix(28.0, ${CELLS_FINAL}.0, ease);
          vec2 q = p * cells;
          vec2 cellId = floor(q + 0.5);
          vec2 cellC = cellId / cells;               // centred cell coord
          float n = fbm(cellC * 4.0 + uTime * 0.24);
          n += 0.5 * fbm(cellC * 11.0 - uTime * 0.16);
          n = clamp(n * 1.2, 0.0, 1.0);
          // QUANTUM FLICKER: each cell pops in and out on its own phase, so the
          // field bubbles/foams (virtual pairs) rather than sitting static.
          float ph = fract(sin(dot(cellId, vec2(12.9898, 78.233))) * 43758.5453);
          float flick = 0.55 + 0.45 * sin(uTime * 3.2 + ph * 6.2831);
          n *= 0.45 + 0.55 * flick;
          vec3 col = mix(uCold, uHot * 0.85, pow(n, 2.0));
          col += uHot * 0.4 * pow(n, 5.0) * flick;    // bright flicker peaks
          vec2 fg = abs(fract(q + 0.5) - 0.5);        // lines between cells
          float grid = smoothstep(0.5, 0.46, max(fg.x, fg.y));
          col = mix(col, vec3(0.78, 0.72, 1.0), grid * 0.18);

          // converge: the field collapses into a SINGLE centred square (the
          // cube's future front face) — a crisp white outline at half-size uHS.
          float conv = smoothstep(0.45, 0.62, uLocal);
          float sd = max(abs(p.x), abs(p.y)) - uHS;
          float sqLine = smoothstep(0.006, 0.0, abs(sd));
          float sqFill = smoothstep(0.0, -0.02, sd);
          vec3 sq = vec3(0.95, 0.93, 1.0) * sqLine + uHot * 0.18 * sqFill;
          col = mix(col, sq, conv);

          // hand off to the 3D cube layer: foam square fades as the cube takes
          // over (they're identical head-on → seamless).
          float fade = 1.0 - smoothstep(0.6, 0.72, uLocal);
          gl_FragColor = vec4(col * fade, 1.0);
        }
      `,
    });
    const foam = new THREE.Mesh(geo, foamMat);
    foam.renderOrder = -1;
    this.foamMat = foamMat;
    this.scene.add(foam);
    this.disposables.push(geo, foamMat);

    // ── the Planck cell: a plain white wireframe cube (front face matches
    //    the foam square exactly when head-on) ───────────────────────────
    const box = new THREE.BoxGeometry(1, 1, 1);
    const edges = new THREE.EdgesGeometry(box);
    this.cubeMat = new THREE.LineBasicMaterial({ color: WHITE, transparent: true, opacity: 0 });
    const lines = new THREE.LineSegments(edges, this.cubeMat);
    this.cube.add(lines);
    this.cube.scale.setScalar(4 * HS); // front-face half = 0.5·scale = 2·HS → NDC, matches foam square
    this.scene.add(this.cube);
    this.disposables.push(box, edges, this.cubeMat);
  }

  update(local: number, mouse: PointerInfo, t: number) {
    if (this.foamMat) {
      this.foamMat.uniforms.uTime.value = t;
      this.foamMat.uniforms.uLocal.value = local;
      this.mx += (mouse.x - this.mx) * 0.05; this.my += (mouse.y - this.my) * 0.05;
      this.foamMat.uniforms.uMouse.value.set(this.mx, this.my);
    }
    // cube cross-fades in head-on during the hand-off (rotation still 0 → it
    // reads as the same flat square), THEN rotates to reveal its 3D depth.
    const appear = smoothstep(0.6, 0.7, local);
    if (this.cubeMat) this.cubeMat.opacity = appear;
    const reveal = smoothstep(0.72, 0.95, local);  // 0 head-on → 1 fully turned
    this.cube.rotation.y = reveal * 0.9 + this.mx * 0.25 * reveal;
    this.cube.rotation.x = reveal * 0.5 + (-this.my * 0.2) * reveal + Math.sin(t * 0.4) * 0.04 * reveal;
  }

  resize(width: number, height: number) {
    this.aspect = width / Math.max(1, height);
    this.foamMat?.uniforms.uRes.value.set(width, height);
    this.camera.left = -this.aspect; this.camera.right = this.aspect;
    this.camera.top = 1; this.camera.bottom = -1;
    this.camera.updateProjectionMatrix();
  }

  dispose() {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}

function smoothstep(a: number, b: number, x: number) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
