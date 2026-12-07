'use client';

// Real WebGL hero — a chamfered extruded hex in solid platinum.
//
// Lighting + material pulled from a few rules:
//   - PBR metal needs an environment map; without one it reads as black.
//     Procedural studio map generated below has a bright top (sky), a dark
//     bottom (floor), and a single low-opacity purple stripe so the hex
//     picks up the brand colour as a tinted highlight without ever
//     becoming "purple".
//   - Three lights: a key from upper-right, a cool fill from lower-left,
//     and a purple rim from behind-left. Rim is the one place purple gets
//     to be loud — it only shows up along the silhouette edge.
//   - ACES filmic tonemapping for the cinematic falloff on highlights.
//
// Loaded only on the client via next/dynamic({ ssr: false }) so the ~600 KB
// three.js payload doesn't enter the initial bundle or break SSR (Three
// references `self` at module load).

import { useEffect, useRef } from 'react';
import * as THREE from 'three';

export default function Hex3D() {
  const mountRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    let w = mount.clientWidth;
    let h = mount.clientHeight;

    // ── renderer
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(w, h);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(renderer.domElement);

    // ── scene + camera
    const scene  = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(28, w / h, 0.1, 100);
    camera.position.set(0, 0, 9);

    // ── environment map (studio with one purple stripe accent)
    const envMap = makeStudioEnv(renderer);
    scene.environment = envMap;

    // ── hex geometry: point-top, bevelled, centred
    const r = 1.5;
    const hexShape = new THREE.Shape();
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + Math.PI / 2; // point-top
      const x = Math.cos(a) * r;
      const y = Math.sin(a) * r;
      if (i === 0) hexShape.moveTo(x, y); else hexShape.lineTo(x, y);
    }
    hexShape.closePath();

    const geom = new THREE.ExtrudeGeometry(hexShape, {
      depth: 0.42,
      bevelEnabled: true,
      bevelThickness: 0.11,
      bevelSize: 0.09,
      bevelSegments: 5,
      curveSegments: 8,
    });
    geom.center();
    geom.computeVertexNormals();

    // ── platinum material — high metalness, low roughness, hint of clearcoat
    const mat = new THREE.MeshPhysicalMaterial({
      color: 0xc4c4cc,
      metalness: 1.0,
      roughness: 0.18,
      clearcoat: 0.35,
      clearcoatRoughness: 0.12,
      envMapIntensity: 1.3,
    });

    const hex = new THREE.Mesh(geom, mat);
    scene.add(hex);

    // ── lights
    const key  = new THREE.DirectionalLight(0xffffff, 1.0);
    key.position.set(3, 4.5, 6);
    scene.add(key);

    const fill = new THREE.DirectionalLight(0xb0b0c8, 0.32);
    fill.position.set(-4, -2, 3);
    scene.add(fill);

    // the one purple moment — only along the silhouette
    const rim = new THREE.DirectionalLight(0xa78bfa, 0.85);
    rim.position.set(-3, 2.5, -5);
    scene.add(rim);

    scene.add(new THREE.AmbientLight(0xffffff, 0.06));

    // ── mouse parallax (desktop only)
    let targetRx = 0;
    let targetRy = 0;
    let rx = 0;
    let ry = 0;
    const hasHover = !window.matchMedia('(hover: none)').matches;
    const onMove = (e: MouseEvent) => {
      const rect = mount.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      targetRy = ((e.clientX - cx) / rect.width)  *  0.45;
      targetRx = ((e.clientY - cy) / rect.height) * -0.30;
    };
    if (hasHover) window.addEventListener('mousemove', onMove);

    // ── resize
    const onResize = () => {
      w = mount.clientWidth;
      h = mount.clientHeight;
      if (w === 0 || h === 0) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(mount);

    // ── animation loop
    let raf = 0;
    const start = performance.now();
    const tick = () => {
      const t = (performance.now() - start) / 1000;

      // base motion — slow Y spin, gentle X wobble
      const baseY = t * 0.16;
      const baseX = Math.sin(t * 0.45) * 0.10;

      // additive mouse parallax (lerp)
      rx += (targetRx - rx) * 0.06;
      ry += (targetRy - ry) * 0.06;

      hex.rotation.y = baseY + ry;
      hex.rotation.x = baseX + rx;

      renderer.render(scene, camera);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    // ── cleanup
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      if (hasHover) window.removeEventListener('mousemove', onMove);
      renderer.dispose();
      geom.dispose();
      mat.dispose();
      envMap.dispose();
      if (renderer.domElement.parentNode === mount) {
        mount.removeChild(renderer.domElement);
      }
    };
  }, []);

  return (
    <div
      ref={mountRef}
      style={{
        position: 'relative',
        width: '100%',
        flex: '1 1 auto',
        minHeight: 0,
      }}
    />
  );
}

// Procedurally generate an equirectangular environment map for the metal
// reflections. Drawn into a canvas, PMREMed into a roughness-aware envmap.
function makeStudioEnv(renderer: THREE.WebGLRenderer): THREE.Texture {
  const w = 512;
  const h = 256;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  // sky → horizon → floor falloff
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0,    '#f4f4f7');
  grad.addColorStop(0.32, '#cccdd2');
  grad.addColorStop(0.48, '#3a3a42');
  grad.addColorStop(0.62, '#171719');
  grad.addColorStop(1,    '#070708');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // soft horizon "softbox" — the main highlight band
  const band = ctx.createLinearGradient(0, h * 0.36, 0, h * 0.50);
  band.addColorStop(0, 'rgba(255,255,255,0.18)');
  band.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = band;
  ctx.fillRect(0, h * 0.34, w, h * 0.16);

  // the one purple stripe — picked up as a faint tint on the metal
  ctx.globalAlpha = 0.22;
  ctx.fillStyle = '#a78bfa';
  ctx.fillRect(w * 0.55, h * 0.42, w * 0.30, 3);
  ctx.globalAlpha = 1;

  // a handful of vertical "tube lights" — adds richness to reflections
  for (let i = 0; i < 7; i++) {
    const x = (i / 7) * w + 30;
    ctx.fillStyle = `rgba(255,255,255,${0.05 + Math.random() * 0.05})`;
    ctx.fillRect(x, h * 0.06, 2, h * 0.36);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envMap = pmrem.fromEquirectangular(tex).texture;
  pmrem.dispose();
  tex.dispose();

  return envMap;
}
