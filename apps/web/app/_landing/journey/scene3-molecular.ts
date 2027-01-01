import * as THREE from 'three';
import type { JourneyScene, PointerInfo, SceneBuildCtx } from './types';

// SCENE 3 — molecular scale: an open platinum catalyst crystal. Atoms are
// dark spheres with a violet Fresnel rim (edges glow + bloom — modern, not
// chrome-ball), wired by faint bonds, with bright HDR ion streaks flowing
// through the interstitial channels ("ions pass platinum").
//
// The atoms are never still: a crystal's atoms vibrate about their lattice sites (thermal motion). Each one jitters
// on its own phases and frequencies, harder the further you scroll through the band (scroll-driven); atoms under the
// pointer run hotter, and a click sends a heat pulse through the whole lattice that cools off in ~1.5 s. All in the
// vertex shader; under reduced motion the clock is frozen and clicks are off (journey-canvas.tsx, motion.ts).
//
// The hand-off to the atom scene is a shared element transition, not a loose crossfade: the camera dives straight
// into the centre atom (the lattice site at the origin), which holds still while its neighbours shake and stream
// past, and glows from the lattice's violet rim into the atom scene's warm-white core. It reaches FOCUS_Z by the time
// the crossfade runs, where its on-screen size is the size scene4-atomic.ts starts its electron cloud at (ATOM_START
// there), so the cloud lands on the same spot at the same size.
/** Lattice index of the centre atom, (0, 0, 0): corners are laid out i, j, k from −1, so (1·9 + 1·3 + 1). */
const FOCAL = 13;
/** Camera distance at the end of the dive. The atom (radius 0.28, fov 40°) then spans 0.28 / (0.728 · 1.15) ≈ 0.33
 *  of the pane height in radius, which is where scene4-atomic.ts ATOM_START puts its cloud's edge. */
export const FOCUS_Z = 1.15;

export class MolecularScene implements JourneyScene {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  grain = 0.07;

  private rig = new THREE.Group();
  private disposables: { dispose(): void }[] = [];
  private ionMat?: THREE.ShaderMaterial;
  private atomMat?: THREE.ShaderMaterial;
  private rx = 0; private ry = 0;
  private heat = 0;      // the click pulse, 1 → 0
  private hover = 0;     // pointer presence, eased, so heat follows the cursor in and out

  constructor() {
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
    this.camera.position.set(0, 0.4, 7.0);
    this.camera.lookAt(0, 0, 0);
  }

  build(_ctx: SceneBuildCtx) {
    const a = 2.0;
    const corners: THREE.Vector3[] = [];
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++)
      corners.push(new THREE.Vector3(i * a, j * a, k * a));
    const faces: THREE.Vector3[] = [];
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      faces.push(new THREE.Vector3((i + 0.5) * a, (j + 0.5) * a, 0));
      faces.push(new THREE.Vector3((i + 0.5) * a, 0, (j + 0.5) * a));
      faces.push(new THREE.Vector3(0, (i + 0.5) * a, (j + 0.5) * a));
    }
    const all = corners.concat(faces);

    // Fresnel-rim atoms (dark core, glowing violet edge)
    const atomGeo = new THREE.SphereGeometry(0.28, 28, 20);
    const atomMat = new THREE.ShaderMaterial({
      uniforms: {
        uCam: { value: new THREE.Vector3() }, uBase: { value: new THREE.Color(0x14131c) }, uRim: { value: new THREE.Color(0xb9a6ff) }, uHi: { value: new THREE.Color(0xf2eeff) },
        uTime: { value: 0 }, uHeat: { value: 0 }, uPointer: { value: new THREE.Vector3(0, 0, 0) },
        uShake: { value: 0 }, uFocus: { value: 0 },
      },
      vertexShader: /* glsl */ `
        attribute vec3 aPhase;          // per-atom phases, so no two atoms move together
        attribute float aFocal;         // 1 on the centre atom the camera dives into
        uniform float uTime, uHeat, uShake, uFocus;
        uniform vec3 uPointer;          // xy: pointer in NDC, z: how present the pointer is (0..1)
        varying vec3 vN; varying vec3 vW; varying float vFocal;
        void main(){
          mat4 im = instanceMatrix;
          vFocal = aFocal;
          // where this atom's site lands on screen, to heat the ones under the pointer
          vec4 siteW = modelMatrix * im * vec4(0.0, 0.0, 0.0, 1.0);
          vec4 site = projectionMatrix * viewMatrix * siteW;
          float near = uPointer.z * (1.0 - smoothstep(0.0, 0.45, distance(site.xy / site.w, uPointer.xy)));
          // thermal vibration: a slow wander plus a fast tremor on three axes; amplitude in lattice units (a = 2.0).
          // uShake is the scroll: the deeper into the band, the hotter the crystal. The focal atom calms as the
          // camera locks onto it, so the hand-off lands on a still target.
          float amp = (0.018 + 0.16 * uShake + 0.07 * near + 0.11 * uHeat) * (1.0 - aFocal * uFocus);
          vec3 p = aPhase;
          vec3 jitter = vec3(
            sin(uTime * (2.3 + p.x) + p.y * 6.28) + 0.45 * sin(uTime * (17.0 + 3.0 * p.z) + p.x * 6.28),
            sin(uTime * (2.9 + p.y) + p.z * 6.28) + 0.45 * sin(uTime * (19.0 + 3.0 * p.x) + p.y * 6.28),
            sin(uTime * (2.6 + p.z) + p.x * 6.28) + 0.45 * sin(uTime * (21.0 + 3.0 * p.y) + p.z * 6.28)
          ) * amp;
          // an atom between the camera and the focal one shrinks away as the camera passes it
          float depth = -(viewMatrix * siteW).z;
          float keep = mix(1.0, smoothstep(0.25, 0.95, depth), 1.0 - aFocal);
          vec4 w = modelMatrix * im * vec4(position * keep + jitter, 1.0);
          vW = w.xyz; vN = normalize(mat3(modelMatrix * im) * normal);
          gl_Position = projectionMatrix * viewMatrix * w;
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float; uniform vec3 uCam, uBase, uRim, uHi; uniform float uFocus, uTime;
        varying vec3 vN; varying vec3 vW; varying float vFocal;
        // scene4-atomic.ts's density ramp, so the focal atom lights up as the very image the next scene shows
        vec3 ramp(float t){
          t = clamp(t, 0.0, 1.0);
          vec3 c = mix(vec3(0.039, 0.039, 0.047), vec3(0.110, 0.078, 0.196), smoothstep(0.0, 0.22, t));
          c = mix(c, vec3(0.404, 0.275, 0.78), smoothstep(0.22, 0.45, t));
          c = mix(c, vec3(0.655, 0.545, 0.98), smoothstep(0.45, 0.66, t));
          c = mix(c, vec3(0.94, 0.55, 0.87), smoothstep(0.66, 0.85, t));
          c = mix(c, vec3(1.0, 0.96, 0.93), smoothstep(0.85, 1.0, t));
          return c;
        }
        void main(){
          vec3 V = normalize(uCam - vW);
          float cosA = max(dot(vN, V), 0.0);
          float f = 1.0 - cosA;
          vec3 col = uBase + uRim * pow(f, 2.3) * 1.8 + uHi * pow(f, 7.0);
          // the focal atom: its silhouette radius is the cloud's edge (0.97·scl in scene4), so a point at screen
          // radius sin(angle) on the sphere is at r = 0.97·sin in the cloud's units: same core, same two shells
          float r = 0.97 * sqrt(max(0.0, 1.0 - cosA * cosA));
          float br = 1.0 + 0.05 * sin(uTime * 1.6);
          float density = 0.05 + exp(-r * r * 9.0)
            + exp(-pow((r - 0.5 * br) / 0.12, 2.0)) * 0.32
            + exp(-pow((r - 0.82 * br) / 0.13, 2.0)) * 0.22;
          col = mix(col, ramp(density), vFocal * uFocus);
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
    this.atomMat = atomMat;
    const inst = new THREE.InstancedMesh(atomGeo, atomMat, all.length);
    const m = new THREE.Matrix4();
    for (let i = 0; i < all.length; i++) { m.makeTranslation(all[i].x, all[i].y, all[i].z); inst.setMatrixAt(i, m); }
    inst.instanceMatrix.needsUpdate = true;
    const phase = new Float32Array(all.length * 3);
    for (let i = 0; i < phase.length; i++) phase[i] = Math.random();
    atomGeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phase, 3));
    const focal = new Float32Array(all.length);
    focal[FOCAL] = 1;
    atomGeo.setAttribute('aFocal', new THREE.InstancedBufferAttribute(focal, 1));
    inst.frustumCulled = false;   // the shader moves the atoms off their sites
    this.rig.add(inst);
    this.disposables.push(atomGeo, atomMat);

    // bonds
    const linePts: number[] = [];
    const maxBond = a * 0.78;
    for (const c of corners) for (const f of faces) if (c.distanceTo(f) < maxBond) linePts.push(c.x, c.y, c.z, f.x, f.y, f.z);
    const lgeo = new THREE.BufferGeometry();
    lgeo.setAttribute('position', new THREE.Float32BufferAttribute(linePts, 3));
    const lmat = new THREE.LineBasicMaterial({ color: 0x6258a0, transparent: true, opacity: 0.45 });
    this.rig.add(new THREE.LineSegments(lgeo, lmat));
    this.disposables.push(lgeo, lmat);

    this.rig.add(this.makeIons());
    this.scene.add(this.rig);
  }

  private makeIons() {
    const N = 1100;
    const seed = new Float32Array(N), ox = new Float32Array(N), oz = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      seed[i] = Math.random();
      ox[i] = (Math.round((Math.random() - 0.5) * 4) + 0.5) + (Math.random() - 0.5) * 0.3;
      oz[i] = (Math.round((Math.random() - 0.5) * 4) + 0.5) + (Math.random() - 0.5) * 0.3;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * 3), 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    geo.setAttribute('aOx', new THREE.BufferAttribute(ox, 1));
    geo.setAttribute('aOz', new THREE.BufferAttribute(oz, 1));
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 }, uColor: { value: new THREE.Color(0xcabfff) } },
      vertexShader: /* glsl */ `
        attribute float aSeed, aOx, aOz; uniform float uTime; varying float vL;
        void main(){
          float life = fract(aSeed + uTime*0.26); vL = life;
          // flow TOP → DOWN (−Y), matching the atom scene's vertical motion
          float y = 4.6 - life*9.2;
          vec3 pos = vec3(aOx + sin(y*1.1 + aSeed*6.28)*0.1, y, aOz);
          vec4 mv = modelViewMatrix * vec4(pos,1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = 15.0 / max(0.1, -mv.z);
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float; uniform vec3 uColor; varying float vL;
        void main(){
          float a = smoothstep(0.5,0.0,length(gl_PointCoord-0.5));
          gl_FragColor = vec4(uColor * 2.2, a * sin(vL*3.14159) * 0.95);  // HDR → blooms
        }
      `,
    });
    this.ionMat = mat;
    const pts = new THREE.Points(geo, mat);
    // the shader places the ions; the position buffer only sizes the draw, so its bounding sphere means nothing
    pts.frustumCulled = false;
    this.disposables.push(geo, mat);
    return pts;
  }

  update(local: number, mouse: PointerInfo, t: number, dt = 1 / 60) {
    if (this.ionMat) this.ionMat.uniforms.uTime.value = t;
    if (this.atomMat) {
      const u = this.atomMat.uniforms;
      u.uCam.value.copy(this.camera.position);
      u.uTime.value = t;
      // the click pulse cools exponentially (~1.5 s to near zero); the pointer's presence eases in and out
      this.heat *= Math.exp(-dt * 2.6);
      // mouse is window-wide NDC of the pane: it counts only while the cursor is over the pane itself
      const present = Math.abs(mouse.x) <= 1 && Math.abs(mouse.y) <= 1 && (mouse.x !== 0 || mouse.y !== 0) ? 1 : 0;
      this.hover += (present - this.hover) * Math.min(1, dt * 4);
      u.uHeat.value = this.heat;
      u.uPointer.value.set(mouse.x, mouse.y, this.hover);
      // scroll-driven: the crystal heats from a hum to a hard shake across the band
      u.uShake.value = smoothstep(0.05, 0.85, local);
      u.uFocus.value = smoothstep(0.45, 0.85, local);
    }
    this.ry += ((mouse.x * 0.35) - this.ry) * 0.05;
    this.rx += ((-mouse.y * 0.13) - this.rx) * 0.05;
    this.rig.rotation.y = this.ry + 0.6 + t * 0.06;
    this.rig.rotation.x = this.rx + 0.18;
    // the dive: ease in, then ease out onto the focal atom by 0.9, held through the crossfade's tail. The camera's
    // height shrinks with its distance and it always looks at the origin, so the focal atom stays dead centre.
    const dive = smootherstep(0.15, 0.9, local);
    const z = 7.0 + (FOCUS_Z - 7.0) * dive;
    this.camera.position.set(0, 0.4 * (z / 7.0), z);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateProjectionMatrix();
  }

  // a click heats the lattice: every atom shakes hard, then it cools
  onPointerDown(_p: PointerInfo) { this.heat = 1; }

  resize(width: number, height: number) {
    this.camera.aspect = width / Math.max(1, height);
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

function smootherstep(a: number, b: number, x: number) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * t * (t * (t * 6 - 15) + 10);
}
