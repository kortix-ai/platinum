import * as THREE from 'three';
import type { JourneyScene, PointerInfo, SceneBuildCtx } from './types';

// SCENE 4 — a single hydrogen atom, like the famous photoionization image:
// the JET colormap applied to a noisy radial electron density. Blue field
// (= jet of the low baseline) → tiny red core → yellow-green disc → gap →
// cyan-green shell → faint outer shell. Heavy grain is added to the DENSITY
// before the colormap, so the speckle is coloured too (grainy blue field,
// grainy rings). The cloud churns and the shells breathe → alive/high-energy.
// One big centered atom (per request). Zooms in slightly with scroll.
export class AtomicScene implements JourneyScene {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.OrthographicCamera;
  grain = 0;

  private mat?: THREE.ShaderMaterial;
  private disposables: { dispose(): void }[] = [];
  private mx = 0; private my = 0;

  constructor() {
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.camera.position.z = 0.5;
  }

  build(ctx: SceneBuildCtx) {
    const geo = new THREE.PlaneGeometry(2, 2);
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uLocal: { value: 0 },
        uRes: { value: new THREE.Vector2(ctx.width, ctx.height) },
        uMouse: { value: new THREE.Vector2(0, 0) },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        varying vec2 vUv;
        uniform float uTime, uLocal;
        uniform vec2 uRes, uMouse;

        vec3 permute(vec3 x){ return mod(((x*34.0)+1.0)*x,289.0); }
        float snoise(vec2 v){
          const vec4 C = vec4(0.211324865405187,0.366025403784439,-0.577350269189626,0.024390243902439);
          vec2 i=floor(v+dot(v,C.yy)); vec2 x0=v-i+dot(i,C.xx);
          vec2 i1=(x0.x>x0.y)?vec2(1.0,0.0):vec2(0.0,1.0);
          vec4 x12=x0.xyxy+C.xxzz; x12.xy-=i1; i=mod(i,289.0);
          vec3 p=permute(permute(i.y+vec3(0.0,i1.y,1.0))+i.x+vec3(0.0,i1.x,1.0));
          vec3 m=max(0.5-vec3(dot(x0,x0),dot(x12.xy,x12.xy),dot(x12.zw,x12.zw)),0.0);
          m=m*m; m=m*m;
          vec3 x=2.0*fract(p*C.www)-1.0; vec3 h=abs(x)-0.5; vec3 ox=floor(x+0.5); vec3 a0=x-ox;
          m*=1.79284291400159-0.85373472095314*(a0*a0+h*h);
          vec3 g2; g2.x=a0.x*x0.x+h.x*x0.y; g2.yz=a0.yz*x12.xz+h.yz*x12.yw;
          return 130.0*dot(m,g2);
        }
        // platinum density ramp (our palette): deep near-black field → deep
        // violet → violet → pink → warm-white core. Replaces the jet colormap
        // so the atom reads in-brand instead of blue/red.
        vec3 ramp(float t){
          t = clamp(t, 0.0, 1.0);
          vec3 c0 = vec3(0.039, 0.039, 0.047);  // #0a0a0c deep field
          vec3 c1 = vec3(0.110, 0.078, 0.196);  // deep violet
          vec3 c2 = vec3(0.404, 0.275, 0.78);   // violet
          vec3 c3 = vec3(0.655, 0.545, 0.98);   // #a78bfa light violet
          vec3 c4 = vec3(0.94,  0.55,  0.87);   // pink
          vec3 c5 = vec3(1.0,   0.96,  0.93);   // warm white core
          vec3 c = mix(c0, c1, smoothstep(0.0,  0.22, t));
          c = mix(c, c2, smoothstep(0.22, 0.45, t));
          c = mix(c, c3, smoothstep(0.45, 0.66, t));
          c = mix(c, c4, smoothstep(0.66, 0.85, t));
          c = mix(c, c5, smoothstep(0.85, 1.0,  t));
          return c;
        }

        const float ATOM_START = 0.345;
        void main(){
          float aspect = uRes.x / max(1.0, uRes.y);
          vec2 uv = vUv - 0.5; uv.x *= aspect;
          uv += uMouse * 0.02;
          float t = uTime;

          // start at the size the lattice's focal atom has when the camera finishes its dive into it
          // (scene3-molecular.ts FOCUS_Z: radius ≈ 0.334 of the height, the cloud's edge sits at ~0.97·scl),
          // so the hand-off lands on the same disc; then keep sinking toward the core as you scroll.
          float scl = mix(ATOM_START, 0.66, uLocal);   // atom radius in uv
          vec2 p = uv / scl;
          float r = length(p);

          // churning cloud (scales with the atom) + screen-fixed sensor grain
          float churn = snoise(p * 3.0 + vec2(0.0, t * 0.5)) * 0.5 + 0.5;
          vec2 sp = (vUv - 0.5) * vec2(aspect, 1.0);
          float grain = snoise(sp * 260.0 + t * 3.0) * 0.6 + snoise(sp * 520.0 - t * 2.2) * 0.4;

          float br = 1.0 + 0.05 * sin(t * 1.6);
          float core  = exp(-r * r * 9.0);
          float ring1 = exp(-pow((r - 0.5 * br) / 0.12, 2.0)) * 0.32;
          float ring2 = exp(-pow((r - 0.82 * br) / 0.13, 2.0)) * 0.22;
          float density = 0.05 + core + ring1 + ring2;  // low baseline → dark field
          density *= 0.82 + 0.34 * churn;                // cloud churn (alive)
          density += grain * 0.16;                        // coloured grain
          density = clamp(density, 0.0, 1.0);

          gl_FragColor = vec4(ramp(density), 1.0);
        }
      `,
    });
    this.mat = mat;
    this.scene.add(new THREE.Mesh(geo, mat));
    this.disposables.push(geo, mat);
  }

  update(local: number, mouse: PointerInfo, t: number) {
    if (!this.mat) return;
    this.mat.uniforms.uTime.value = t;
    this.mat.uniforms.uLocal.value = local;
    this.mx += (mouse.x - this.mx) * 0.05;
    this.my += (mouse.y * 0.4 - this.my) * 0.05;
    this.mat.uniforms.uMouse.value.set(this.mx, this.my);
  }

  resize(width: number, height: number) {
    this.mat?.uniforms.uRes.value.set(width, height);
  }

  dispose() {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
