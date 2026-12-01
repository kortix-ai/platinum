import * as THREE from 'three';
import type { JourneyScene, PointerInfo, SceneBuildCtx } from './types';
import { addScore } from '../journey-store';

// SCENE 5 — quark scale, a unified 2D PHYSICS SIM (orthographic, head-on).
// Every particle is a quark (q) or antiquark (q̄), drawn as a glossy molecule-
// style ball (dark base + colour-charge-tinted Fresnel rim + hotspot), labelled
// u / d. They bind by gluon springs into hadrons:
//   • baryon  = 3 quarks (proton uud / neutron udd)  — the field starts full of them
//   • meson   = 1 quark + 1 antiquark
// CLICK injects a q + q̄ pair from the vacuum (a meson) that flies apart under a
// flux tube. Real interactions emerge: a q and q̄ that meet ANNIHILATE (flash +
// score); a loose particle that drifts near a hadron with room COUPLES to it —
// so a spawned antiquark can annihilate a quark inside a proton, knock it apart,
// and the pieces recombine into new hadrons. A hard hit can break a bond.
const R = 0.4;
const REST = 0.95;
const K = 14;            // spring stiffness
const KR = 24;           // repulsion stiffness
const DAMP = 0.985;
const ANN_R = 0.5;       // annihilation distance
const BOND_R = 1.1;      // coupling distance
const BREAK_IMP = 30;    // impulse that snaps a bond
const POOL = 64;

// muted colour-charge rims (r/g/b) — a tint on the rim, not vibrant fill
const QCOL = [0xc56b78, 0x6fbf86, 0x6f93d6];
const ACOL = [0xd2a0e8, 0x8fb0e8]; // q (warm violet) / q̄ (cool violet) for click pairs

interface P {
  active: boolean;
  kind: 0 | 1;           // 0 = quark, 1 = antiquark
  pos: THREE.Vector2; vel: THREE.Vector2; imp: number;
  birth: number;
  bonds: Set<number>;
  mesh: THREE.Mesh; label: THREE.Sprite; glow: THREE.Sprite;
  rim: THREE.Color;
}

export class QuarkScene implements JourneyScene {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.OrthographicCamera;
  grain = 0.16;

  private rig = new THREE.Group();
  private disposables: { dispose(): void }[] = [];
  private ps: P[] = [];
  private springGroup = new THREE.Group();
  private springLines: THREE.Line[] = [];
  private flashes: { s: THREE.Sprite; t: number }[] = [];
  private vacuumMat?: THREE.ShaderMaterial;
  private raycaster = new THREE.Raycaster();
  private plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
  private quarkGeo?: THREE.SphereGeometry;
  private glowTex?: THREE.Texture;
  private labels: Record<string, THREE.Texture> = {};
  private camPos = new THREE.Vector3();
  private lastT = 0; private mx = 0; private my = 0;
  private aspect = 1; private half = 5.0;

  constructor() {
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
    this.camera.position.set(0, 0, 12);
    this.camera.lookAt(0, 0, 0);
  }
  private get bx() { return this.half * this.aspect * 0.9; }
  private get by() { return this.half * 0.9; }

  // dark base + Fresnel RIM tinted per particle + white hotspot (molecule look)
  private ballMat() {
    const m = new THREE.ShaderMaterial({
      uniforms: {
        uCam: { value: this.camPos },
        uBase: { value: new THREE.Color(0x14131c) },
        uRim: { value: new THREE.Color(0xb9a6ff) },
        uHi: { value: new THREE.Color(0xf2eeff) },
      },
      vertexShader: `varying vec3 vN; varying vec3 vW;
        void main(){ vec4 w=modelMatrix*vec4(position,1.0); vW=w.xyz;
        vN=normalize(mat3(modelMatrix)*normal); gl_Position=projectionMatrix*viewMatrix*w; }`,
      fragmentShader: `precision highp float; uniform vec3 uCam,uBase,uRim,uHi; varying vec3 vN; varying vec3 vW;
        void main(){ vec3 V=normalize(uCam-vW); float f=1.0-max(dot(normalize(vN),V),0.0);
        vec3 col=uBase+uRim*pow(f,2.3)*1.7+uHi*pow(f,7.0); gl_FragColor=vec4(col,1.0); }`,
    });
    this.disposables.push(m);
    return m;
  }
  private label(ch: string) {
    if (!this.labels[ch]) { this.labels[ch] = makeLetter(ch); this.disposables.push(this.labels[ch]); }
    return this.labels[ch];
  }

  build(ctx: SceneBuildCtx) {
    this.quarkGeo = new THREE.SphereGeometry(R, 36, 26);
    this.glowTex = makeGlow();
    this.disposables.push(this.quarkGeo, this.glowTex);

    // vacuum foam
    const N = 800;
    const off = new Float32Array(N * 3), seed = new Float32Array(N);
    for (let i = 0; i < N; i++) { off[i*3]=(Math.random()-0.5)*16; off[i*3+1]=(Math.random()-0.5)*10; off[i*3+2]=-2-Math.random()*2; seed[i]=Math.random(); }
    const fgeo = new THREE.BufferGeometry();
    fgeo.setAttribute('position', new THREE.BufferAttribute(off, 3));
    fgeo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    const vmat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 }, uColor: { value: new THREE.Color(0x6f5cc8) } },
      vertexShader: `attribute float aSeed; uniform float uTime; varying float vF;
        void main(){ vF=pow(0.5+0.5*sin(uTime*3.0+aSeed*43.0),10.0); vec4 mv=modelViewMatrix*vec4(position,1.0);
        gl_Position=projectionMatrix*mv; gl_PointSize=(40.0+90.0*vF)/max(0.1,-mv.z); }`,
      fragmentShader: `precision highp float; uniform vec3 uColor; varying float vF;
        void main(){ float a=smoothstep(0.5,0.0,length(gl_PointCoord-0.5)); gl_FragColor=vec4(uColor,a*vF*0.45); }`,
    });
    this.vacuumMat = vmat;
    this.rig.add(new THREE.Points(fgeo, vmat));
    this.disposables.push(fgeo, vmat);
    this.rig.add(this.springGroup);

    // pre-allocate particle pool (inactive)
    for (let i = 0; i < POOL; i++) this.ps.push(this.makeParticle());
    // flash pool
    for (let i = 0; i < 12; i++) {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glowTex!, color: 0xffffff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
      s.visible = false; this.rig.add(s); this.disposables.push(s.material as THREE.Material);
      this.flashes.push({ s, t: 0 });
    }

    // start with baryons (protons uud / neutrons udd) on a loose scatter
    const slots: [number, number][] = [[-2.6, 1.6], [0, 2.0], [2.6, 1.4], [-2.2, -1.6], [0.6, -1.8], [2.8, -1.0]];
    slots.forEach(([cx, cy], n) => {
      const flavors: ('u' | 'd')[] = n % 2 === 0 ? ['u', 'u', 'd'] : ['u', 'd', 'd'];
      const ids: number[] = [];
      const a0 = Math.random() * 6.28;
      for (let i = 0; i < 3; i++) {
        const a = a0 + (i / 3) * Math.PI * 2;
        const id = this.spawn(0, flavors[i], cx + Math.cos(a) * REST * 0.58, cy + Math.sin(a) * REST * 0.58, i);
        ids.push(id);
      }
      this.bond(ids[0], ids[1]); this.bond(ids[1], ids[2]); this.bond(ids[2], ids[0]);
    });

    this.scene.add(this.rig);
    void ctx;
  }

  private makeParticle(): P {
    const mesh = new THREE.Mesh(this.quarkGeo!, this.ballMat());
    const lmat = new THREE.SpriteMaterial({ map: this.label('u'), transparent: true, depthTest: false, depthWrite: false });
    const label = new THREE.Sprite(lmat); label.scale.setScalar(R * 1.2);
    const gmat = new THREE.SpriteMaterial({ map: this.glowTex!, transparent: true, opacity: 0.32, blending: THREE.AdditiveBlending, depthWrite: false });
    const glow = new THREE.Sprite(gmat); glow.scale.setScalar(R * 3.0);
    mesh.visible = label.visible = glow.visible = false;
    this.rig.add(glow, mesh, label);
    this.disposables.push(lmat, gmat);
    return { active: false, kind: 0, pos: new THREE.Vector2(), vel: new THREE.Vector2(), imp: 0, birth: 0, bonds: new Set(), mesh, label, glow, rim: new THREE.Color() };
  }

  private spawn(kind: 0 | 1, flavor: 'u' | 'd', x: number, y: number, colIdx: number): number {
    const id = this.ps.findIndex((p) => !p.active);
    if (id < 0) return -1;
    const p = this.ps[id];
    p.active = true; p.kind = kind; p.pos.set(x, y); p.vel.set(0, 0); p.imp = 0; p.birth = this.lastT; p.bonds.clear();
    p.rim.setHex(kind === 0 ? QCOL[colIdx % 3] : ACOL[1]);
    if (kind === 1) p.rim.setHex(ACOL[1]);
    (p.mesh.material as THREE.ShaderMaterial).uniforms.uRim.value.copy(p.rim);
    (p.glow.material as THREE.SpriteMaterial).color.copy(p.rim);
    // antiquark = flavour letter with an OVERBAR (ū, d̄); quark = plain u/d
    (p.label.material as THREE.SpriteMaterial).map = this.label(kind === 1 ? flavor.toUpperCase() + '#' : flavor);
    (p.label.material as THREE.SpriteMaterial).needsUpdate = true;
    p.mesh.visible = p.label.visible = p.glow.visible = true;
    return id;
  }
  private kill(id: number) {
    const p = this.ps[id];
    for (const j of p.bonds) this.ps[j].bonds.delete(id);
    p.bonds.clear();
    p.active = false; p.mesh.visible = p.label.visible = p.glow.visible = false;
  }
  private bond(i: number, j: number) { this.ps[i].bonds.add(j); this.ps[j].bonds.add(i); }

  // BFS the cluster containing id
  private cluster(id: number): number[] {
    const seen = new Set<number>([id]); const stack = [id];
    while (stack.length) { const c = stack.pop()!; for (const n of this.ps[c].bonds) if (!seen.has(n)) { seen.add(n); stack.push(n); } }
    return [...seen];
  }

  onPointerDown(p: PointerInfo) {
    this.raycaster.setFromCamera(new THREE.Vector2(p.x, p.y), this.camera);
    const hit = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(this.plane, hit)) return;
    hit.applyMatrix4(this.rig.matrixWorld.clone().invert());
    const flavor = Math.random() < 0.5 ? 'u' : 'd';
    const qi = this.spawn(0, flavor, hit.x, hit.y, (Math.random() * 3) | 0);
    const ai = this.spawn(1, flavor, hit.x, hit.y, 0);
    if (qi < 0 || ai < 0) return;
    this.bond(qi, ai); // born as a meson, flux tube pulls them
    const a = Math.random() * Math.PI * 2; const s = 3.4;
    this.ps[qi].vel.set(Math.cos(a) * s, Math.sin(a) * s);
    this.ps[ai].vel.set(-Math.cos(a) * s, -Math.sin(a) * s);
  }

  update(local: number, mouse: PointerInfo, t: number) {
    const dt = Math.min(0.04, this.lastT ? t - this.lastT : 0.016);
    this.lastT = t;
    if (this.vacuumMat) this.vacuumMat.uniforms.uTime.value = t;
    this.camPos.copy(this.camera.position);
    const ps = this.ps;

    for (const p of ps) p.imp = 0;

    // spring forces along bonds
    for (let i = 0; i < ps.length; i++) {
      if (!ps[i].active) continue;
      for (const j of ps[i].bonds) {
        if (j <= i || !ps[j].active) continue;
        const a = ps[i], b = ps[j];
        const dx = b.pos.x - a.pos.x, dy = b.pos.y - a.pos.y;
        const L = Math.hypot(dx, dy) || 1e-4;
        const f = K * (L - REST), nx = dx / L, ny = dy / L;
        a.vel.x += nx * f * dt; a.vel.y += ny * f * dt;
        b.vel.x -= nx * f * dt; b.vel.y -= ny * f * dt;
      }
    }
    // repulsion
    const minD = 2 * R + 0.04;
    for (let i = 0; i < ps.length; i++) {
      if (!ps[i].active) continue;
      for (let j = i + 1; j < ps.length; j++) {
        if (!ps[j].active) continue;
        const a = ps[i], b = ps[j];
        const dx = b.pos.x - a.pos.x, dy = b.pos.y - a.pos.y;
        const L = Math.hypot(dx, dy) || 1e-4;
        if (L < minD) {
          const push = (minD - L) * KR, nx = dx / L, ny = dy / L;
          a.vel.x -= nx * push * dt; a.vel.y -= ny * push * dt;
          b.vel.x += nx * push * dt; b.vel.y += ny * push * dt;
          a.imp += push; b.imp += push;
        }
      }
    }
    // integrate + jiggle + contain
    for (const p of ps) {
      if (!p.active) continue;
      p.vel.x += (Math.random() - 0.5) * 0.25 * dt; p.vel.y += (Math.random() - 0.5) * 0.25 * dt;
      p.vel.multiplyScalar(DAMP);
      p.pos.x += p.vel.x * dt; p.pos.y += p.vel.y * dt;
      if (p.pos.x < -this.bx) { p.pos.x = -this.bx; p.vel.x = Math.abs(p.vel.x) * 0.8; }
      if (p.pos.x > this.bx) { p.pos.x = this.bx; p.vel.x = -Math.abs(p.vel.x) * 0.8; }
      if (p.pos.y < -this.by) { p.pos.y = -this.by; p.vel.y = Math.abs(p.vel.y) * 0.8; }
      if (p.pos.y > this.by) { p.pos.y = this.by; p.vel.y = -Math.abs(p.vel.y) * 0.8; }
    }
    // break a bond on a hard hit (knock-off)
    for (let i = 0; i < ps.length; i++) {
      if (ps[i].active && ps[i].imp > BREAK_IMP && ps[i].bonds.size) {
        const j = [...ps[i].bonds][0];
        ps[i].bonds.delete(j); ps[j].bonds.delete(i);
      }
    }
    // ANNIHILATION: a quark + antiquark that meet (settled) vanish in a flash
    for (let i = 0; i < ps.length; i++) {
      if (!ps[i].active) continue;
      for (let j = i + 1; j < ps.length; j++) {
        if (!ps[j].active) continue;
        if (ps[i].kind === ps[j].kind) continue;
        if (t - ps[i].birth < 0.4 || t - ps[j].birth < 0.4) continue;
        if (ps[i].pos.distanceTo(ps[j].pos) < ANN_R) {
          this.flash((ps[i].pos.x + ps[j].pos.x) / 2, (ps[i].pos.y + ps[j].pos.y) / 2);
          this.kill(i); this.kill(j); addScore(1);
          break;
        }
      }
    }
    // COUPLING: a loose particle near a hadron with room joins it (forms new
    // hadrons after a knock-off). baryon ≤3 same-kind; meson = q+aq.
    for (let i = 0; i < ps.length; i++) {
      const a = ps[i];
      if (!a.active || a.bonds.size > 0) continue;
      for (let j = 0; j < ps.length; j++) {
        if (j === i || !ps[j].active) continue;
        if (a.pos.distanceTo(ps[j].pos) > BOND_R) continue;
        const cl = this.cluster(j);
        const sameKind = cl.every((k) => ps[k].kind === a.kind);
        if (sameKind && cl.length < 3) { for (const k of cl) this.bond(i, k); break; } // grow baryon
        if (cl.length === 1 && ps[j].kind !== a.kind) { this.bond(i, j); break; }       // form meson
      }
    }

    // push transforms
    for (const p of ps) {
      if (!p.active) continue;
      p.mesh.position.set(p.pos.x, p.pos.y, 0);
      p.label.position.set(p.pos.x, p.pos.y, R + 0.05);
      p.glow.position.set(p.pos.x, p.pos.y, -0.3);
    }
    // flashes
    for (const fl of this.flashes) {
      if (fl.t <= 0) continue;
      fl.t -= dt; const f = Math.max(0, fl.t / 0.35);
      (fl.s.material as THREE.SpriteMaterial).opacity = f; fl.s.scale.setScalar(0.5 + (1 - f) * 2.4);
      if (fl.t <= 0) fl.s.visible = false;
    }

    this.rebuildSprings(t);

    this.mx += (mouse.x - this.mx) * 0.05; this.my += (mouse.y - this.my) * 0.05;
    this.rig.position.set(this.mx * 0.2, this.my * 0.2, 0);
    this.rig.updateMatrixWorld();
    this.half = 5.0 - local * 1.1;
    this.applyFrustum();
  }

  private flash(x: number, y: number) {
    const fl = this.flashes.find((f) => f.t <= 0); if (!fl) return;
    fl.s.position.set(x, y, 0.2); fl.s.visible = true; fl.t = 0.35;
    (fl.s.material as THREE.SpriteMaterial).opacity = 1; fl.s.scale.setScalar(0.5);
  }

  private rebuildSprings(t: number) {
    let used = 0;
    for (let i = 0; i < this.ps.length; i++) {
      if (!this.ps[i].active) continue;
      for (const j of this.ps[i].bonds) {
        if (j <= i || !this.ps[j].active) continue;
        let line = this.springLines[used];
        if (!line) {
          const geo = new THREE.BufferGeometry();
          geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(SPRING_SEG * 3), 3));
          const mat = new THREE.LineBasicMaterial({ color: 0xcbb6ff, transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending });
          line = new THREE.Line(geo, mat); this.springGroup.add(line); this.springLines.push(line);
          this.disposables.push(geo, mat);
        }
        line.visible = true;
        this.writeSpring(line, this.ps[i].pos, this.ps[j].pos, t);
        used++;
      }
    }
    for (let k = used; k < this.springLines.length; k++) this.springLines[k].visible = false;
  }
  private writeSpring(line: THREE.Line, a: THREE.Vector2, b: THREE.Vector2, t: number) {
    const arr = (line.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1e-4;
    const px = -dy / L, py = dx / L, coils = 6, amp = 0.07;
    for (let s = 0; s < SPRING_SEG; s++) {
      const u = s / (SPRING_SEG - 1);
      const w = Math.sin(u * coils * Math.PI * 2 + t * 6) * amp * Math.sin(u * Math.PI);
      arr[s*3] = a.x + dx*u + px*w; arr[s*3+1] = a.y + dy*u + py*w; arr[s*3+2] = -0.05;
    }
    (line.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  private applyFrustum() {
    const h = this.half;
    this.camera.left = -h * this.aspect; this.camera.right = h * this.aspect;
    this.camera.top = h; this.camera.bottom = -h;
    this.camera.updateProjectionMatrix();
  }
  resize(width: number, height: number) { this.aspect = width / Math.max(1, height); this.applyFrustum(); }
  dispose() { for (const d of this.disposables) d.dispose(); this.disposables = []; this.ps = []; this.springLines = []; this.flashes = []; }
}

const SPRING_SEG = 44;

// ch is the flavour letter; a trailing '#' means antiquark → draw an overbar.
function makeLetter(ch: string): THREE.Texture {
  const s = 128;
  const isAnti = ch.endsWith('#');
  const letter = (isAnti ? ch.slice(0, -1) : ch).toLowerCase();
  const c = document.createElement('canvas'); c.width = c.height = s;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, s, s);
  ctx.fillStyle = '#ffffff';
  ctx.font = `600 ${Math.floor(s * 0.58)}px "JetBrains Mono", ui-monospace, monospace`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0,0,0,0.75)'; ctx.shadowBlur = 10;
  const cy = s / 2 + s * 0.06;
  ctx.fillText(letter, s / 2, cy);
  if (isAnti) {
    const w = ctx.measureText(letter).width;
    ctx.shadowBlur = 0;
    ctx.fillRect(s / 2 - w / 2, s * 0.2, w, s * 0.05); // overbar
  }
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  return tex;
}
function makeGlow(): THREE.Texture {
  const s = 128;
  const c = document.createElement('canvas'); c.width = c.height = s;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0, 'rgba(255,255,255,0.95)'); g.addColorStop(0.4, 'rgba(255,255,255,0.25)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
