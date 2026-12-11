'use client';

// Left pane of the sign-in screen: the launch scene plus the same chrome the
// landing's journey pane carries (wordmark top-left, SCALE readout top-right,
// quiet link + one-line quote on the bottom baseline).
//
// The WebGL module (scene.ts and friends) is imported only once the pane
// actually has a size — it is display:none below 1024px, so phones never
// download it or open a GL context. The loop runs only while the pane is on
// screen and the tab is visible.
//
// `launch` flies the sign-in → dashboard transition (timeline.ts): the stage
// widens to the viewport behind the pane's expanding clip, the HUD turns into
// an altitude readout, and the scene dissolves into grain at the end. Any key
// or click skips to the dissolve; a hidden tab or a missing scene ends it at
// once, so the dashboard is never held hostage by the animation.

import { useEffect, useRef } from 'react';
import PtLogo from '@/components/pt-logo';
import type { LaunchHandle } from './scene';
import './launch.css';

interface Props {
  throttle?: number;
  launch?: boolean; // fly the sign-in → dashboard transition now
  cold?: boolean; // nothing on screen before the flight (OAuth return)
  onReady?: (ok: boolean) => void; // the scene mounted (true) or cannot (false)
  onDissolve?: () => void; // the frame has started breaking into grain
  onLaunchEnd?: () => void;
}

export default function LaunchPane({ throttle = 0, launch = false, cold = false, onReady, onDissolve, onLaunchEnd }: Props) {
  const asideRef = useRef<HTMLElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelRef = useRef<HTMLDivElement | null>(null);
  const valueRef = useRef<HTMLDivElement | null>(null);
  const quoteRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<LaunchHandle | null>(null);
  const props = useRef({ throttle, launch, cold, onReady, onDissolve, onLaunchEnd });
  props.current = { throttle, launch, cold, onReady, onDissolve, onLaunchEnd };
  const flight = useRef<{ started: boolean; ended: boolean; cleanup: () => void }>({ started: false, ended: false, cleanup: () => {} });

  // End the flight exactly once, whatever ended it (the scene, a hidden tab,
  // a failsafe, a missing scene).
  const endFlight = () => {
    const f = flight.current;
    if (f.ended) return;
    f.ended = true;
    f.cleanup();
    props.current.onLaunchEnd?.();
  };

  const startFlight = () => {
    const f = flight.current;
    const h = handleRef.current, stage = stageRef.current, aside = asideRef.current;
    if (f.started || f.ended || !props.current.launch) return;
    if (!h || !stage || !aside) return; // the scene is still loading; ready() retries
    f.started = true;

    // keep the stack where it is on screen while the stage widens to the
    // viewport; the scene then pans it to centre in step with the pane
    const r = aside.getBoundingClientRect();
    const anchorX0 = props.current.cold ? 0.5 : (r.left + 0.56 * r.width) / window.innerWidth;
    stage.classList.add('is-flying');
    h.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1);

    if (labelRef.current) labelRef.current.textContent = 'Altitude';
    if (quoteRef.current) quoteRef.current.textContent = 'Liftoff.';
    let shown = -1, dissolving = false;
    const skip = () => h.skip();
    const onHidden = () => { if (document.visibilityState !== 'visible') endFlight(); };
    window.addEventListener('keydown', skip);
    window.addEventListener('pointerdown', skip);
    document.addEventListener('visibilitychange', onHidden);
    const failsafe = window.setTimeout(endFlight, 7000);
    f.cleanup = () => {
      window.removeEventListener('keydown', skip);
      window.removeEventListener('pointerdown', skip);
      document.removeEventListener('visibilitychange', onHidden);
      window.clearTimeout(failsafe);
    };

    h.launch({
      anchorX0,
      cold: props.current.cold,
      onTelemetry: (alt, dis) => {
        const m = Math.round(alt);
        if (m !== shown && valueRef.current) {
          shown = m;
          valueRef.current.textContent = `${m} m`;
        }
        if (dis && !dissolving) {
          dissolving = true;
          props.current.onDissolve?.();
        }
      },
      onDone: endFlight,
    });
  };

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    let dead = false;
    let loading = false;
    let teardown = () => {};

    const ready = (ok: boolean) => {
      props.current.onReady?.(ok);
      if (ok) startFlight();
      else if (props.current.launch) endFlight();
    };

    const start = () => {
      if (loading || dead) return;
      loading = true;
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      import('./scene')
        .then(({ mountLaunch }) => {
          if (dead) return;
          const h = mountLaunch(canvas, {
            reducedMotion: reduced,
            onFirstFrame: () => stage.classList.add('is-live'),
          });
          if (!h) { ready(false); return; } // no WebGL2: the dark pane + chrome still stand on their own
          handleRef.current = h;
          h.setThrottle(props.current.throttle);

          const fit = () => {
            // while flying the stage is viewport-sized (see startFlight)
            if (stage.classList.contains('is-flying')) {
              h.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1);
              return;
            }
            const r = stage.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) h.resize(r.width, r.height, window.devicePixelRatio || 1);
          };
          fit();
          const ro = new ResizeObserver(fit);
          ro.observe(stage);

          let onScreen = true;
          const sync = () => h.setRunning(onScreen && document.visibilityState === 'visible');
          const io = new IntersectionObserver(([e]) => { onScreen = e.isIntersecting; sync(); });
          io.observe(stage);
          document.addEventListener('visibilitychange', sync);

          const onMove = (e: PointerEvent) => {
            h.setPointer((e.clientX / window.innerWidth) * 2 - 1, 1 - (e.clientY / window.innerHeight) * 2);
          };
          window.addEventListener('pointermove', onMove, { passive: true });
          sync();
          ready(true);

          teardown = () => {
            ro.disconnect();
            io.disconnect();
            document.removeEventListener('visibilitychange', sync);
            window.removeEventListener('pointermove', onMove);
            h.dispose();
            handleRef.current = null;
          };
        })
        .catch(() => { loading = false; ready(false); });
    };

    // Wait for a real box: below the breakpoint the pane is display:none and
    // nothing loads until (unless) the window grows into the split layout.
    const gate = new ResizeObserver(() => {
      if (stage.clientWidth > 0 && stage.clientHeight > 0) {
        gate.disconnect();
        start();
      }
    });
    gate.observe(stage);

    return () => {
      dead = true;
      gate.disconnect();
      flight.current.cleanup();
      teardown();
    };
  }, []);

  useEffect(() => {
    handleRef.current?.setThrottle(throttle);
  }, [throttle]);

  useEffect(() => {
    if (!launch) return;
    startFlight();
    // the scene never came up (phone-width pane, still loading after a beat):
    // hand over to the dashboard rather than holding it behind a dark screen
    const t = window.setTimeout(() => { if (!flight.current.started) endFlight(); }, 1500);
    return () => window.clearTimeout(t);
  }, [launch]);

  return (
    <aside ref={asideRef} className="pt-launch">
      <div ref={stageRef} className="pt-launch-stage" aria-hidden>
        <canvas ref={canvasRef} />
      </div>
      <div className="pt-launch-vignette" aria-hidden />

      <header className="pt-launch-head">
        <a href="/" aria-label="Platinum home" className="pt-launch-mark">
          <PtLogo />
        </a>
        <div className="pt-launch-hud" aria-hidden>
          <div ref={labelRef} className="pt-launch-label">Scale</div>
          <div ref={valueRef} className="pt-launch-value">
            1.2 × 10<sup>2</sup> <span className="pt-launch-unit">m</span>
          </div>
        </div>
      </header>

      <footer className="pt-launch-foot">
        <a href="/docs" className="pt-launch-cta">
          Read the docs <span aria-hidden style={{ marginLeft: 5 }}>→</span>
        </a>
        <div ref={quoteRef} className="pt-launch-quote" aria-hidden>Ignition in under a second.</div>
      </footer>
    </aside>
  );
}
