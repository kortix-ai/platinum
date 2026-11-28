import * as THREE from 'three';
import type { JourneyScene, PointerInfo, SceneBuildCtx } from './types';
import { getProgress } from '../journey-store';

// SCENE 1+2 (merged) — the ion-propelled satellite AND its thruster, as ONE
// continuous object. Isometric CAD wireframe (platinum edges over dark fills):
// multi-module bus, trussed solar wings, high-gain dish, antennae, and a rear
// gridded ion engine. You scroll IN: the spin freezes, the rig rotates so the
// engine throat turns to face you, the camera dollies into it — and the SAME
// engine TURNS ON (accelerator grid lights violet, chamber glows, plume fires).
//
// It's registered for BOTH of the first two scene bands (same instance), and
// driven by GLOBAL scroll progress, so there is no scene swap between
// "satellite" and "engine" — the band-0→1 crossfade blends identical frames.
const WHITE = 0xf2f2f5;
const LINE = 0xd8d8de;
const DIM = 0x8d8d96;
const ACCENT = 0xa78bfa;
const FILL = 0x0d0d12;

// the merged scene owns the first 2 of 6 bands
const SPAN = 2 / 6;

export class SatelliteScene implements JourneyScene {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.OrthographicCamera;
  grain = 0.05;

  private rig = new THREE.Group();   // mouse parallax + aim rotation
  private spin = new THREE.Group();  // idle yaw (freezes as we zoom in)
  private sat = new THREE.Group();
  private engine = new THREE.Group();
  private throatGlow?: THREE.Sprite;
  private chamberGlow?: THREE.Mesh;
  private gridLines: THREE.Line[] = [];
  private arrays: THREE.Group[] = [];          // the two solar arrays, tilting on their booms (sun tracking)
  private navLights: THREE.MeshBasicMaterial[] = [];   // wing-tip strobes
  private plumeMat?: THREE.ShaderMaterial;
  private disposables: { dispose(): void }[] = [];
  private rx = 0; private ry = 0;
  private aspect = 1;
  private baseFrust = 6.0;
  private frust = 6.0;
  private ignition = 0;
  private builtOnce = false;
  private disposed = false;
  // freeze anchoring: capture the spin angle the moment the freeze begins so
  // we ease to the NEAREST framing angle (shortest path, no multi-turn unwind)
  private freezeAnchor: number | null = null;
  private freezeTarget = 0;
  private readonly FRAME_ANGLE = -0.5;   // desired yaw that frames the engine

  // engine fires along -Z; throat (grid face) at z = -1.5
  private readonly throatLocal = new THREE.Vector3(0, 0, -1.5);
  private _throatW = new THREE.Vector3();
  private _look = new THREE.Vector3();
  private _origin = new THREE.Vector3(0, 0, 0);

  constructor() {
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 100);
    this.camera.position.set(5.0, 3.6, 5.0);
    this.camera.lookAt(0, 0, 0);
  }

  // ── primitive builders ───────────────────────────────────────────────
  private lmat(color: number, opacity: number) {
    const m = new THREE.LineBasicMaterial({ color, transparent: true, opacity });
    this.disposables.push(m);
    return m;
  }
  private edges(geo: THREE.BufferGeometry, color: number, opacity = 1) {
    const e = new THREE.EdgesGeometry(geo, 1);
    this.disposables.push(geo, e);
    return new THREE.LineSegments(e, this.lmat(color, opacity));
  }
  private fillMesh(geo: THREE.BufferGeometry) {
    const m = new THREE.MeshBasicMaterial({ color: FILL });
    this.disposables.push(geo, m);
    return new THREE.Mesh(geo, m);
  }
  private solidBox(w: number, h: number, d: number, color = LINE, op = 0.9) {
    const g = new THREE.Group();
    const geo = new THREE.BoxGeometry(w, h, d);
    g.add(this.fillMesh(geo));
    g.add(this.edges(new THREE.BoxGeometry(w, h, d), color, op));
    return g;
  }
  // ring in the XY plane at depth z (normal +Z)
  private ring(radius: number, z: number, color: number, op: number, seg = 48) {
    const pts: number[] = [];
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      pts.push(Math.cos(a) * radius, Math.sin(a) * radius, z);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.disposables.push(g);
    return new THREE.Line(g, this.lmat(color, op));
  }
  private strip(pts: number[], color: number, op: number) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.disposables.push(g);
    return new THREE.Line(g, this.lmat(color, op));
  }
  // a flat cell grid (cols × rows rectangles) in the XY plane: the solar cells, no diagonals
  private cellGrid(w: number, h: number, cols: number, rows: number, color: number, op: number) {
    const pts: number[] = [];
    for (let i = 1; i < cols; i++) { const x = -w / 2 + (w * i) / cols; pts.push(x, -h / 2, 0, x, h / 2, 0); }
    for (let j = 1; j < rows; j++) { const y = -h / 2 + (h * j) / rows; pts.push(-w / 2, y, 0, w / 2, y, 0); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.disposables.push(g);
    return new THREE.LineSegments(g, this.lmat(color, op));
  }
  // a solid wireframe CYLINDER spanning two points (real connector strut)
  private tube(a: THREE.Vector3, b: THREE.Vector3, r: number, color: number, op: number) {
    const dir = new THREE.Vector3().subVectors(b, a);
    const len = dir.length();
    const geo = new THREE.CylinderGeometry(r, r, len, 8, 1, true);
    const grp = new THREE.Group();
    grp.add(this.fillMesh(geo));
    grp.add(this.edges(new THREE.CylinderGeometry(r, r, len, 8, 1, true), color, op));
    grp.position.copy(a).add(b).multiplyScalar(0.5);
    grp.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
    return grp;
  }

  build(_ctx: SceneBuildCtx) {
    if (this.builtOnce) return; // idempotent (registered for two bands)
    this.builtOnce = true;

    this.sat.add(this.makeBus());
    this.sat.add(this.makeWing(1));
    this.sat.add(this.makeWing(-1));
    this.sat.add(this.makeDishAssembly());
    this.sat.add(this.makeAntennae());
    this.makeEngine();           // fills this.engine
    this.sat.add(this.engine);

    const floor = new THREE.LineSegments(
      new THREE.WireframeGeometry(new THREE.PlaneGeometry(14, 14, 28, 28)),
      this.lmat(0x202026, 0.4),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -2.0;
    this.disposables.push(floor.geometry);
    this.scene.add(floor);

    this.spin.add(this.sat);
    this.rig.add(this.spin);
    this.scene.add(this.rig);
  }

  private makeBus() {
    const g = new THREE.Group();
    g.add(this.solidBox(1.25, 1.25, 1.55, WHITE, 0.95));
    for (const z of [-0.45, 0.1, 0.5]) {
      const s = this.edges(new THREE.BoxGeometry(1.27, 1.27, 0.001), DIM, 0.5);
      s.position.z = z;
      g.add(s);
    }
    const top = this.solidBox(0.55, 0.18, 0.7, LINE, 0.8);
    top.position.set(-0.1, 0.71, 0.1);
    g.add(top);
    // star tracker: a mounting block and two baffled cameras looking off-axis, as on a real bus
    const trackerBase = this.solidBox(0.26, 0.08, 0.2, LINE, 0.85);
    trackerBase.position.set(0.35, 0.665, -0.4);
    g.add(trackerBase);
    for (const dx of [-0.065, 0.065]) {
      const cam = new THREE.Group();
      const bodyGeo = new THREE.CylinderGeometry(0.045, 0.045, 0.14, 12, 1, false);
      cam.add(this.fillMesh(bodyGeo));
      cam.add(this.edges(new THREE.CylinderGeometry(0.045, 0.045, 0.14, 12, 1, false), LINE, 0.85));
      const baffle = this.edges(new THREE.CylinderGeometry(0.075, 0.05, 0.1, 12, 1, true), DIM, 0.7);
      baffle.position.y = 0.12;
      cam.add(baffle);
      cam.position.set(0.35 + dx, 0.775, -0.4);
      cam.rotation.z = dx > 0 ? -0.35 : 0.35;
      g.add(cam);
    }
    const louvre = this.edges(new THREE.PlaneGeometry(1.0, 1.0, 6, 1), DIM, 0.4);
    louvre.position.set(0.63, 0, 0);
    louvre.rotation.y = Math.PI / 2;
    g.add(louvre);

    // labels on the front (+Z) face. planeW kept < bus face width (1.25) so
    // nothing spills over the edges; makeLabel auto-fits the text to the canvas.
    const ident = this.makeLabel('PLATINUM', 0.7, 0.16);
    ident.position.set(0, 0.2, 0.781);
    g.add(ident);
    const label = this.makeLabel('COMPUTE UNIT', 1.0, 0.18);
    label.position.set(0, -0.08, 0.781);
    g.add(label);
    return g;
  }

  // canvas-texture text plane (mono, platinum). planeW/planeH are WORLD units;
  // the text is auto-fit inside the canvas with padding so it never clips.
  private makeLabel(text: string, planeW: number, planeH: number) {
    const W = 1024, H = Math.round((1024 * planeH) / planeW);
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d')!;
    const pad = W * 0.06;
    let font = Math.floor(H * 0.62);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.letterSpacing = `${Math.floor(H * 0.07)}px`;
    // shrink font until the text (with tracking) fits inside the padded width
    for (; font > 6; font--) {
      ctx.font = `600 ${font}px ui-monospace, monospace`;
      if (ctx.measureText(text).width <= W - pad * 2) break;
    }
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#e8e8ec';
    ctx.fillText(text, W / 2, H / 2 + H * 0.04);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.92, depthWrite: false });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(planeW, planeH), mat);
    this.disposables.push(tex, mat, mesh.geometry);
    return mesh;
  }

  private makeWing(dir: number) {
    const g = new THREE.Group();
    const segN = 5, segW = 0.74, segH = 1.12, gap = 0.05;
    const yokeLen = 0.5;
    const rootX = 0.625 + yokeLen;
    // the yoke (fixed) ends in a drive block; the array beyond it turns on the boom axis
    const yoke = this.solidBox(yokeLen, 0.08, 0.08, LINE, 0.8);
    yoke.position.set(dir * (0.625 + yokeLen / 2), 0, 0);
    g.add(yoke);
    const drive = this.solidBox(0.12, 0.16, 0.16, LINE, 0.85);
    drive.position.set(dir * (rootX - 0.02), 0, 0);
    g.add(drive);

    const array = new THREE.Group();
    array.position.set(dir * rootX, 0, 0);
    const wingLen = segN * (segW + gap);
    const spar = this.solidBox(wingLen, 0.05, 0.05, LINE, 0.75);
    spar.position.set(dir * (wingLen / 2), 0, 0);
    array.add(spar);
    for (let i = 0; i < segN; i++) {
      const cx = dir * ((segW + gap) * (i + 0.5));
      const panel = new THREE.Group();
      const fill = this.fillMesh(new THREE.PlaneGeometry(segW, segH));
      fill.position.z = -0.004;
      panel.add(fill);
      // cells: 4 × 8 rectangles, and a second, inset frame (the substrate edge)
      panel.add(this.cellGrid(segW * 0.92, segH * 0.94, 4, 8, LINE, 0.32));
      panel.add(this.edges(new THREE.PlaneGeometry(segW * 0.92, segH * 0.94), DIM, 0.55));
      panel.add(this.edges(new THREE.PlaneGeometry(segW, segH), WHITE, 0.75));
      panel.position.set(cx, 0, 0);
      array.add(panel);
      // a hinge block on the spar between this panel and the next
      if (i < segN - 1) {
        const hinge = this.solidBox(0.05, 0.12, 0.09, LINE, 0.8);
        hinge.position.set(dir * ((segW + gap) * (i + 1)), 0, 0);
        array.add(hinge);
      }
    }
    // a strobe at the wing tip: a small bright square that blinks (update())
    const tipGeo = new THREE.BoxGeometry(0.05, 0.05, 0.05);
    const tipMat = new THREE.MeshBasicMaterial({ color: WHITE, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false });
    const tip = new THREE.Mesh(tipGeo, tipMat);
    tip.position.set(dir * (wingLen + 0.04), segH / 2 + 0.04, 0);
    array.add(tip);
    this.navLights.push(tipMat);
    this.disposables.push(tipGeo, tipMat);
    g.add(array);
    this.arrays.push(array);
    return g;
  }

  private makeDishAssembly() {
    const g = new THREE.Group();
    const R = 0.62, depth = 0.26, rings = 4, ribs = 12;
    const dish = new THREE.Group();
    for (let r = 1; r <= rings; r++) {
      const rad = (R * r) / rings;
      const z = depth * (rad / R) * (rad / R);
      dish.add(this.ring(rad, z, LINE, 0.55 + 0.4 * (r / rings)));
    }
    for (let i = 0; i < ribs; i++) {
      const a = (i / ribs) * Math.PI * 2;
      const pts: number[] = [];
      for (let s = 0; s <= 6; s++) {
        const rad = (R * s) / 6;
        pts.push(Math.cos(a) * rad, Math.sin(a) * rad, depth * (rad / R) * (rad / R));
      }
      dish.add(this.strip(pts, LINE, 0.4));
    }
    const focus = 0.42;
    // the feed horn at the focus: a cone opening toward the dish
    const hornGeo = new THREE.CylinderGeometry(0.03, 0.08, 0.16, 14, 1, false);
    const feed = new THREE.Group();
    feed.add(this.fillMesh(hornGeo));
    feed.add(this.edges(new THREE.CylinderGeometry(0.03, 0.08, 0.16, 14, 1, false), LINE, 0.85));
    feed.rotation.x = -Math.PI / 2;
    feed.position.z = focus;
    dish.add(feed);
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI * 2;
      dish.add(this.strip([Math.cos(a) * R, Math.sin(a) * R, depth, 0, 0, focus], DIM, 0.5));
    }
    // base collar on the bus top + mast + gimbal block under the dish so the
    // whole assembly reads as one connected structure.
    const collar = this.solidBox(0.2, 0.1, 0.2, LINE, 0.8);
    collar.position.set(-0.1, 0.66, 0.55);
    g.add(collar);
    const mast = this.solidBox(0.07, 0.6, 0.07, LINE, 0.75);
    mast.position.set(-0.1, 0.96, 0.55);
    g.add(mast);
    const gimbal = this.solidBox(0.16, 0.12, 0.16, LINE, 0.8);
    gimbal.position.set(-0.1, 1.2, 0.57);
    g.add(gimbal);
    dish.position.set(-0.1, 1.3, 0.6);
    dish.rotation.x = -Math.PI / 3.2;
    g.add(dish);
    return g;
  }

  private makeAntennae() {
    const g = new THREE.Group();
    // fasteners: a small square block at each corner of the front (+Z, label) face
    const fz = 0.78;
    for (const [x, y] of [[0.5, 0.5], [-0.5, 0.5], [0.5, -0.5], [-0.5, -0.5]] as const) {
      const bolt = this.solidBox(0.08, 0.08, 0.04, LINE, 0.8);
      bolt.position.set(x, y, fz);
      g.add(bolt);
    }
    // two whip antennas on the BOTTOM face (y = −0.625), splayed down and out: a root block, the whip, and a
    // small tip node, so nothing crosses the label and nothing ends in a bare line
    const whipLen = 1.0, lean = 0.55;
    for (const dir of [1, -1] as const) {
      const root = new THREE.Vector3(0.42 * dir, -0.625, -0.45);
      const end = new THREE.Vector3(root.x + dir * Math.sin(lean) * whipLen, root.y - Math.cos(lean) * whipLen, root.z - 0.25);
      const block = this.solidBox(0.1, 0.06, 0.1, LINE, 0.8);
      block.position.copy(root).add(new THREE.Vector3(0, -0.03, 0));
      g.add(block);
      g.add(this.tube(root, end, 0.008, DIM, 0.7));
      const node = this.solidBox(0.045, 0.045, 0.045, LINE, 0.85);
      node.position.copy(end);
      g.add(node);
    }
    return g;
  }

  // rear gridded ion engine — the same wireframe object, ignitable. Throat
  // (grid face) at z = -1.5, fires toward -Z.
  private makeEngine() {
    const g = this.engine;

    // gimbal mount + housing (truncated cone)
    const mount = this.solidBox(0.5, 0.5, 0.18, DIM, 0.7);
    mount.position.z = -0.9;
    g.add(mount);
    const housing = this.edges(new THREE.CylinderGeometry(0.34, 0.24, 0.5, 28, 1, true), WHITE, 0.95);
    housing.rotation.x = Math.PI / 2;
    housing.position.z = -1.22;
    g.add(housing);

    // (no accelerator-grid disc here — the concentric rings + spokes read as a
    // stray circle behind the plume, so the exhaust is just the open nozzle.)

    // four RCS nozzles, each joined to the MAIN BODY by a real cylinder strut
    // (from the bus back face at z=-0.775 out to the nozzle) so they're clearly
    // bolted on, not floating.
    for (const [x, y] of [[0.42, 0.42], [-0.42, 0.42], [0.42, -0.42], [-0.42, -0.42]] as const) {
      const rcs = this.edges(new THREE.CylinderGeometry(0.05, 0.08, 0.14, 12, 1, true), DIM, 0.6);
      rcs.rotation.x = Math.PI / 2;
      rcs.position.set(x, y, -0.98);
      g.add(rcs);
      // straight axial cylinder post: bus back face (z=-0.775) → nozzle base
      // (z=-0.9), at the SAME x,y, so it reads as a clean mounting post.
      g.add(this.tube(
        new THREE.Vector3(x, y, -0.775),
        new THREE.Vector3(x, y, -0.92),
        0.055, DIM, 0.7,
      ));
    }

    // chamber discharge glow
    const dGeo = new THREE.SphereGeometry(0.34, 20, 14);
    const dMat = new THREE.MeshBasicMaterial({ color: 0x7c4dff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false });
    this.chamberGlow = new THREE.Mesh(dGeo, dMat);
    this.chamberGlow.position.z = -1.05;
    g.add(this.chamberGlow);
    this.disposables.push(dGeo, dMat);

    // plume (GPU particles, fires -Z). No throat glow sprite — that read as a
    // stray circle; the particles themselves carry the glow.
    g.add(this.makePlume());
    // a tiny invisible anchor at the throat so the camera still has a world
    // point to track/centre on as it dives in.
    this.throatGlow = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, opacity: 0, depthWrite: false }));
    this.throatGlow.position.copy(this.throatLocal);
    this.throatGlow.visible = false;
    g.add(this.throatGlow);
    this.disposables.push(this.throatGlow.material as THREE.Material);
  }

  private makePlume() {
    const N = 7000;
    const seed = new Float32Array(N), ang = new Float32Array(N), rad = new Float32Array(N), spd = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      seed[i] = i / N; ang[i] = Math.random() * Math.PI * 2;
      rad[i] = Math.sqrt(Math.random()); spd[i] = 0.7 + Math.random() * 0.6;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * 3), 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    geo.setAttribute('aAng', new THREE.BufferAttribute(ang, 1));
    geo.setAttribute('aRad', new THREE.BufferAttribute(rad, 1));
    geo.setAttribute('aSpd', new THREE.BufferAttribute(spd, 1));
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 }, uLen: { value: 3.4 }, uR0: { value: 0.26 },
        uZ0: { value: -1.34 }, uSize: { value: 60 },
        uHot: { value: new THREE.Color(0xf2ecff) }, uCool: { value: new THREE.Color(0x7d4dff) },
        uIgnite: { value: 0 },
      },
      vertexShader: /* glsl */ `
        attribute float aSeed, aAng, aRad, aSpd;
        uniform float uTime, uLen, uR0, uZ0, uSize, uIgnite;
        varying float vLife;
        void main(){
          float life = fract(aSeed + uTime*(0.18 + aSpd*0.22));
          vLife = life;
          float flare = uR0 * (0.35 + life*1.75);
          float r = aRad * flare;
          float z = uZ0 - life * uLen * uIgnite;   // streams toward -Z
          vec3 pos = vec3(cos(aAng)*r, sin(aAng)*r, z);
          vec4 mv = modelViewMatrix * vec4(pos,1.0);
          gl_Position = projectionMatrix * mv;
          // perspective-correct sizing (shrinks with distance → natural plume)
          gl_PointSize = uSize * (1.0 - life*0.5) / max(0.1, -mv.z);
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform vec3 uHot, uCool; uniform float uIgnite;
        varying float vLife;
        void main(){
          float a = smoothstep(0.5, 0.0, length(gl_PointCoord-0.5));
          vec3 c = mix(uHot, uCool, smoothstep(0.0, 0.55, vLife));
          float fade = (1.0 - smoothstep(0.55, 1.0, vLife)) * (0.3 + vLife*0.7);
          gl_FragColor = vec4(c, a * fade * uIgnite);
        }
      `,
    });
    this.plumeMat = mat;
    const pts = new THREE.Points(geo, mat);
    // The vertex shader places every particle; the position buffer is all zeros, so three.js's bounding sphere is
    // a point at the engine's origin. Once the camera dives into the throat that origin leaves the frustum and the
    // whole plume was culled: the jet "switched off" exactly as the nozzle filled the frame. Never cull it.
    pts.frustumCulled = false;
    this.disposables.push(geo, mat);
    return pts;
  }

  update(_local: number, mouse: PointerInfo, t: number) {
    // Registered for two bands: SceneManager updates this one instance once per frame, crossfade or not.
    // drive off GLOBAL progress so the arc spans both bands with no swap
    const g = getProgress();
    const phase = Math.min(1, Math.max(0, g / SPAN));   // 0..1 across bands 1+2

    // idle spin → freeze as we zoom in
    const freeze = smooth(phase, 0.12, 0.5);
    const idleY = t * 0.1;
    if (freeze <= 0) {
      // free idle: keep spinning; re-arm the anchor for the next freeze
      this.freezeAnchor = null;
      this.spin.rotation.y = idleY;
    } else {
      // on the first frozen frame, capture the current angle and pick the
      // framing target that is the NEAREST congruent angle → shortest rotation.
      if (this.freezeAnchor === null) {
        this.freezeAnchor = idleY;
        let delta = (this.FRAME_ANGLE - idleY) % (Math.PI * 2);
        if (delta > Math.PI) delta -= Math.PI * 2;
        if (delta < -Math.PI) delta += Math.PI * 2;
        this.freezeTarget = idleY + delta;   // ≤ half a turn away
      }
      this.spin.rotation.y = this.freezeAnchor * (1 - freeze) + this.freezeTarget * freeze;
    }
    this.spin.rotation.x = Math.sin(t * 0.35) * 0.04 * (1 - freeze) + 0.08 * freeze;

    // the arrays track the sun: a slow tilt on their booms, settling flat as the camera locks on
    for (const a of this.arrays) a.rotation.x = Math.sin(t * 0.32) * 0.32 * (1 - freeze);
    // wing-tip strobes: a short flash every 1.8 s, the two tips half a beat apart
    this.navLights.forEach((m, i) => {
      const ph = (t / 1.8 + i * 0.5) % 1;
      m.opacity = ph < 0.06 ? 0.95 : 0;
    });

    // rotate the rig so the engine throat turns to face the camera as we dive
    // in (the "aim the thruster at you" move) + damped mouse parallax. The
    // engine fires toward -Z; we rotate ~ -120° about Y so its -Z axis swings
    // toward the iso camera, making the throat face us and the plume fire
    // toward the viewer.
    this.ry += ((mouse.x * 0.28) - this.ry) * 0.06;
    this.rx += ((-mouse.y * 0.1) - this.rx) * 0.06;
    const aim = smooth(phase, 0.18, 0.62);
    this.rig.rotation.y = this.ry * (1 - aim) + (-2.2) * aim;
    this.rig.rotation.x = this.rx * (1 - aim) + (0.5) * aim;

    // dolly the ortho frustum IN, recentering on the throat's REAL world
    // position (rig rotation moves it, so track it live — not the local coord).
    // For the ortho cam, centering = put the camera at (target + iso offset)
    // and look at the target, so the throat stays dead-centre as we zoom.
    // At the end we keep punching IN (extra shrink) so it reads as flying
    // THROUGH the lit exhaust into the molecules — not stopping to inspect it.
    const z = smooth(phase, 0.1, 0.95);
    const punch = smooth(phase, 0.72, 1.0);
    // gentler final punch so the plume stays dense + framed right up to the
    // hand-off (an over-aggressive zoom flung the particles off-screen, which
    // read as the jet "turning off" early).
    this.frust = this.baseFrust * (1 - z * 0.9) * (1 - punch * 0.5);
    this.applyFrustum();
    this.throatGlow?.getWorldPosition(this._throatW);
    this._look.lerpVectors(this._origin, this._throatW, smooth(phase, 0.2, 1.0));
    this.camera.position.set(this._look.x + 5.0, this._look.y + 3.6, this._look.z + 5.0);
    this.camera.lookAt(this._look);

    // IGNITION: fires the instant the camera LOCKS onto the exhaust (~0.55) and HOLDS at full through the whole
    // engine view. It goes out only in the last 3 % (0.97 → 1.0), when the scene manager's crossfade has already
    // brought the molecules ~86 % in, so the exhaust and the "ion circles" barely overlap. It used to fade from 0.9,
    // where the crossfade had hardly begun: the fully zoomed nozzle sat empty and the jet read as switched off.
    const ign = smooth(phase, 0.52, 0.66) * (1.0 - smooth(phase, 0.97, 1.0));
    this.ignition += (ign - this.ignition) * 0.18;
    // grid circle is HIDDEN when cold (no stray circle at the exhaust) and
    // fades in violet only as the engine ignites.
    const lit = this.ignition;
    const gridB = lit * (0.7 + 0.15 * Math.sin(t * 6.0));
    for (const l of this.gridLines) {
      const m = l.material as THREE.LineBasicMaterial;
      m.opacity = gridB;
      m.color.setRGB(0.655, 0.545, 0.98); // violet
    }
    if (this.chamberGlow) (this.chamberGlow.material as THREE.MeshBasicMaterial).opacity = this.ignition * 0.05;
    // the plume follows ignition: full from lock-on until the last 3 % of the band, under the crossfade
    if (this.plumeMat) { this.plumeMat.uniforms.uTime.value = t; this.plumeMat.uniforms.uIgnite.value = this.ignition; }
  }

  private applyFrustum() {
    const f = this.frust;
    this.camera.left = -f * this.aspect;
    this.camera.right = f * this.aspect;
    this.camera.top = f;
    this.camera.bottom = -f;
    this.camera.updateProjectionMatrix();
  }

  resize(width: number, height: number) {
    this.aspect = width / Math.max(1, height);
    this.applyFrustum();
  }

  dispose() {
    if (this.disposed) return; // idempotent
    this.disposed = true;
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    this.gridLines = [];
  }
}

function smooth(x: number, a: number, b: number) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function makeGlow(): THREE.Texture {
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.25, 'rgba(200,180,255,0.7)');
  g.addColorStop(1, 'rgba(120,90,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
