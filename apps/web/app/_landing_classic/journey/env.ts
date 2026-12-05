import * as THREE from 'three';

// Procedural equirectangular studio environment for the metal/platinum
// scenes (satellite, ion grid, catalyst lattice). Lifted from the original
// hex-3d.tsx: bright sky top, dark floor, one faint purple stripe so metal
// picks up the brand tint as a highlight without ever reading "purple".
// PMREM'd once and shared across every scene that needs reflections.
export function makeStudioEnv(renderer: THREE.WebGLRenderer): THREE.Texture {
  const w = 512;
  const h = 256;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, '#f4f4f7');
  grad.addColorStop(0.32, '#cccdd2');
  grad.addColorStop(0.48, '#3a3a42');
  grad.addColorStop(0.62, '#171719');
  grad.addColorStop(1, '#070708');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  const band = ctx.createLinearGradient(0, h * 0.36, 0, h * 0.5);
  band.addColorStop(0, 'rgba(255,255,255,0.18)');
  band.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = band;
  ctx.fillRect(0, h * 0.34, w, h * 0.16);

  ctx.globalAlpha = 0.22;
  ctx.fillStyle = '#a78bfa';
  ctx.fillRect(w * 0.55, h * 0.42, w * 0.3, 3);
  ctx.globalAlpha = 1;

  // deterministic "tube lights" — no Math.random so SSR/hydration and repeat
  // builds stay stable; values chosen to match the old look.
  const tubes = [0.07, 0.05, 0.09, 0.06, 0.08, 0.05, 0.07];
  for (let i = 0; i < tubes.length; i++) {
    const x = (i / tubes.length) * w + 30;
    ctx.fillStyle = `rgba(255,255,255,${tubes[i]})`;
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
