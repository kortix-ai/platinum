import * as THREE from 'three';
import type { JourneyScene, PointerInfo, SceneBuildCtx } from './types';

// SCENE 3 — molecular scale: an open platinum catalyst crystal. Atoms are
// dark spheres with a violet Fresnel rim (edges glow + bloom — modern, not
// chrome-ball), wired by faint bonds, with bright HDR ion streaks flowing
// through the interstitial channels ("ions pass platinum").
export class MolecularScene implements JourneyScene {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  grain = 0.07;

  private rig = new THREE.Group();
  private disposables: { dispose(): void }[] = [];
  private ionMat?: THREE.ShaderMaterial;
  private atomMat?: THREE.ShaderMaterial;
  private rx = 0; private ry = 0;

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
      uniforms: { uCam: { value: new THREE.Vector3() }, uBase: { value: new THREE.Color(0x14131c) }, uRim: { value: new THREE.Color(0xb9a6ff) }, uHi: { value: new THREE.Color(0xf2eeff) } },
      vertexShader: /* glsl */ `
        varying vec3 vN; varying vec3 vW;
        void main(){
          mat4 im = instanceMatrix;
          vec4 w = modelMatrix * im * vec4(position,1.0);
          vW = w.xyz; vN = normalize(mat3(modelMatrix * im) * normal);
          gl_Position = projectionMatrix * viewMatrix * w;
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float; uniform vec3 uCam, uBase, uRim, uHi; varying vec3 vN; varying vec3 vW;
        void main(){
          vec3 V = normalize(uCam - vW);
          float f = 1.0 - max(dot(vN, V), 0.0);
          vec3 col = uBase + uRim * pow(f, 2.3) * 1.8 + uHi * pow(f, 7.0);
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
    this.atomMat = atomMat;
    const inst = new THREE.InstancedMesh(atomGeo, atomMat, all.length);
    const m = new THREE.Matrix4();
    for (let i = 0; i < all.length; i++) { m.makeTranslation(all[i].x, all[i].y, all[i].z); inst.setMatrixAt(i, m); }
    inst.instanceMatrix.needsUpdate = true;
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
    this.disposables.push(geo, mat);
    return pts;
  }

  update(local: number, mouse: PointerInfo, t: number) {
    if (this.ionMat) this.ionMat.uniforms.uTime.value = t;
    if (this.atomMat) this.atomMat.uniforms.uCam.value.copy(this.camera.position);
    this.ry += ((mouse.x * 0.35) - this.ry) * 0.05;
    this.rx += ((-mouse.y * 0.13) - this.rx) * 0.05;
    this.rig.rotation.y = this.ry + 0.6 + t * 0.06;
    this.rig.rotation.x = this.rx + 0.18;
    this.camera.position.z = 7.0 - local * 2.8;
    this.camera.updateProjectionMatrix();
  }

  resize(width: number, height: number) {
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
  }

  dispose() {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
