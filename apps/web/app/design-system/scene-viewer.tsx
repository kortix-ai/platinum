'use client';

// /design-system's live 3D viewer. Off until the reader turns it on: the page ships no three.js and opens no
// WebGL context for a reader who only wants the logo. On, it is the landing pane at specimen size, layer for
// layer: the violet field (JourneyNoiseBg, fading over the atomic band from the journey store, as on the
// landing), one journey scene through app/_landing/journey/specimen.ts, the vignette, and the scale readout and
// line the landing shows at that point. The launch tower is the sign-in scene (app/dashboard/_launch/scene.ts).
// Reduce motion holds every scene still (motion.ts); a browser without WebGL keeps the render.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import JourneyNoiseBg from '../_landing/journey-noise-bg';
import WebGLOnly from '../_landing/webgl-only';
import { prefersReducedMotion } from '../_landing/motion';
import { LINES, lineAt, scaleAt, sceneProgress, type SceneKey } from '../_landing/journey/bands';

export type ViewerChoice = { key: SceneKey | 'launch'; name: string; start: number; still: string };

/** The scale readout as the landing's HUD draws it: real digits, the exponent raised by CSS. */
export function Scale({ p }: { p: number }) {
  const { mant, exp } = scaleAt(p);
  return (
    <span className="pt-hud-value">
      {exp === 0 ? '1.0' : <>{mant} × 10<sup className="pt-hud-exp">{String(exp).replace('-', '−')}</sup></>} <span className="pt-hud-unit">m</span>
    </span>
  );
}

function useBox(ref: React.RefObject<HTMLElement | null>, on: (w: number, h: number) => void) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => { const r = el.getBoundingClientRect(); if (r.width && r.height) on(r.width, r.height); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
}

/** What a saved frame is called: the scene and how deep into it, e.g. platinum-3d-quark-50.png. */
export const snapshotName = (scene: string, s: number) => `platinum-3d-${scene}-${Math.round(s * 100)}.png`;

function JourneyCanvas({ scene, s, saveRef, onReady }: {
  scene: SceneKey; s: number; saveRef: React.MutableRefObject<(() => Promise<Blob | null>) | null>; onReady: (ready: boolean) => void;
}) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const handle = useRef<import('../_landing/journey/specimen').Specimen | null>(null);
  const first = useRef(s);
  useEffect(() => {
    let dead = false;
    let io: IntersectionObserver | undefined;
    import('../_landing/journey/specimen').then(({ mountSpecimen }) => {
      const el = canvas.current;
      if (dead || !el) return;
      const r = el.getBoundingClientRect();
      handle.current = mountSpecimen(el, scene, { width: r.width || 1, height: r.height || 1, dpr: window.devicePixelRatio || 1, s: first.current, reduced: prefersReducedMotion() });
      saveRef.current = () => handle.current?.snapshot() ?? Promise.resolve(null);
      onReady(true);
      io = new IntersectionObserver(([e]) => handle.current?.setVisible(e.isIntersecting));
      io.observe(el);
    });
    return () => { dead = true; io?.disconnect(); handle.current?.dispose(); handle.current = null; saveRef.current = null; onReady(false); };
  }, [scene, saveRef, onReady]);
  useEffect(() => { handle.current?.setPoint(s); }, [s]);
  useBox(canvas, (w, h) => handle.current?.resize(w, h));
  return (
    <canvas
      ref={canvas}
      className="pt-ds-stage-canvas"
      // the landing's parallax follows a hovering mouse or pen; a finger only taps (the click burst)
      onPointerMove={(e) => { if (e.pointerType !== 'touch') handle.current?.setPointer(...ndc(e)); }}
      onPointerLeave={() => handle.current?.setPointer(0, 0)}
      onPointerDown={(e) => handle.current?.pointerDown(...ndc(e))}
    />
  );
}

/** A pointer event's position on its element, -1..1 with y up (the landing's convention). */
function ndc(e: React.PointerEvent<HTMLElement>): [number, number] {
  const r = e.currentTarget.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1)];
}

function LaunchCanvas({ throttle, fallback }: { throttle: number; fallback: ReactNode }) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const handle = useRef<{ resize(w: number, h: number, dpr: number): void; setPointer(x: number, y: number): void; setThrottle(v: number): void; setRunning(on: boolean): void; dispose(): void } | null>(null);
  const [failed, setFailed] = useState(false);
  const first = useRef(throttle);
  useEffect(() => {
    let dead = false;
    let io: IntersectionObserver | undefined;
    import('../dashboard/_launch/scene').then(({ mountLaunch }) => {
      const el = canvas.current;
      if (dead || !el) return;
      const h = mountLaunch(el, { reducedMotion: prefersReducedMotion() });
      if (!h) { setFailed(true); return; }   // no WebGL2 or float targets: the render stays
      handle.current = h;
      const r = el.getBoundingClientRect();
      h.resize(r.width || 1, r.height || 1, window.devicePixelRatio || 1);
      h.setThrottle(first.current);
      io = new IntersectionObserver(([e]) => h.setRunning(e.isIntersecting && document.visibilityState === 'visible'));
      io.observe(el);
    });
    return () => { dead = true; io?.disconnect(); handle.current?.dispose(); handle.current = null; };
  }, []);
  useEffect(() => { handle.current?.setThrottle(throttle); }, [throttle]);
  useBox(canvas, (w, h) => handle.current?.resize(w, h, window.devicePixelRatio || 1));
  return failed ? <>{fallback}</> : (
    <canvas ref={canvas} className="pt-ds-stage-canvas"
      onPointerMove={(e) => { if (e.pointerType !== 'touch' && !prefersReducedMotion()) handle.current?.setPointer(...ndc(e)); }}
      onPointerLeave={() => handle.current?.setPointer(0, 0)} />
  );
}

export default function SceneViewer({ choices }: { choices: ViewerChoice[] }) {
  const [on, setOn] = useState(false);
  const [key, setKey] = useState(choices[0].key);
  const choice = choices.find((c) => c.key === key)!;
  const [s, setS] = useState(choice.start);
  const pick = (k: string) => { const c = choices.find((x) => x.key === k)!; setKey(c.key); setS(c.start); };
  const launch = key === 'launch';
  const save = useRef<(() => Promise<Blob | null>) | null>(null);
  const [saved, setSaved] = useState('');
  const [canSave, setCanSave] = useState(false);   // a scene is mounted: without WebGL there is no frame to save
  const savePng = async () => {
    const blob = await save.current?.();
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = snapshotName(key, s);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    setSaved(a.download);
  };
  const p = launch ? 0 : sceneProgress(key as SceneKey, s);
  // eslint-disable-next-line @next/next/no-img-element
  const still = <img className="pt-ds-stage-still" src={choice.still} alt="" />;

  return (
    <div className="pt-ds-viewer">
      <div className={`pt-ds-stage${launch ? ' dark-only' : ''}`} aria-label={`${choice.name}${on ? ', live' : ', render'}`} role="img">
        {!on ? still : launch ? <LaunchCanvas throttle={s} fallback={still} /> : (
          <>
            <JourneyNoiseBg />
            <WebGLOnly fallback={still}><JourneyCanvas key={key} scene={key as SceneKey} s={s} saveRef={save} onReady={setCanSave} /></WebGLOnly>
            <div className="pt-vignette" style={{ position: 'absolute', inset: 0, zIndex: 2, pointerEvents: 'none' }} />
          </>
        )}
        {!launch && (
          <div className="pt-ds-stage-hud" aria-hidden>
            <span className="pt-label">Scale</span>
            <Scale p={p} />
          </div>
        )}
        {!launch && <div className="pt-ds-stage-line" aria-hidden>{LINES[lineAt(p)]}</div>}
      </div>
      <div className="pt-ds-viewer-bar">
        <label className="pt-ds-viewer-pick">
          <span className="pt-label">Scene</span>
          <select className="pt-ct-field" value={key} onChange={(e) => pick(e.target.value)}>
            {choices.map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
          </select>
        </label>
        {on && (
          <label className="pt-ds-viewer-range">
            <span className="pt-label">{launch ? 'Throttle' : 'Depth'}</span>
            {/* The track as economics.tsx draws it: the input's own background, filled to the value. */}
            <input type="range" className="pt-range" min={0} max={1} step={0.001} value={s} onChange={(e) => setS(Number(e.target.value))}
              aria-valuetext={launch ? `${Math.round(s * 100)}%` : LINES[lineAt(p)]}
              style={{ backgroundImage: `linear-gradient(90deg, var(--pt-300) ${s * 100}%, var(--pt-800) ${s * 100}%)`,
                backgroundRepeat: 'no-repeat', backgroundSize: '100% 2px', backgroundPosition: 'center' }} />
          </label>
        )}
        {on && !launch && canSave && (
          <button type="button" className="pt-btn-secondary" onClick={savePng} title="The frame as it stands, transparent around the scene">
            Save PNG
          </button>
        )}
        <button type="button" className={on ? 'pt-btn-secondary' : 'pt-btn-primary'} aria-pressed={on} onClick={() => setOn((v) => !v)}>
          {on ? 'Turn off 3D' : 'Turn on 3D'}
        </button>
      </div>
      <p className="pt-ds-viewer-note">
        {!on ? 'Off: the render. Turning it on loads three.js (146 KB) and opens one WebGL context.'
          : launch ? 'Live: the sign-in scene. Drag Throttle to run the engines up.'
          : `Live: the landing’s own scene code. Drag Depth to move through it; reduce motion holds it still otherwise. Save PNG keeps the frame, transparent around the scene${saved ? ` (saved ${saved})` : ''}.`}
      </p>
    </div>
  );
}
