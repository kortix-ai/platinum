'use client';

// Left pane of the sign-in screen: the launch scene plus the same chrome the
// landing's journey pane carries (wordmark top-left, SCALE readout top-right,
// quiet link + one-line quote on the bottom baseline).
//
// The WebGL module (scene.ts and friends, ~25 KB) is imported only once the
// pane actually has a size — it is display:none below 1024px, so phones never
// download it or open a GL context. The loop runs only while the pane is on
// screen and the tab is visible.

import { useEffect, useRef } from 'react';
import PtLogo from '@/components/pt-logo';
import type { LaunchHandle } from './scene';
import './launch.css';

export default function LaunchPane({ throttle = 0 }: { throttle?: number }) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const handleRef = useRef<LaunchHandle | null>(null);
  const throttleRef = useRef(throttle);
  throttleRef.current = throttle;

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    let dead = false;
    let loading = false;
    let teardown = () => {};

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
          if (!h) return; // no WebGL2: the dark pane + chrome still stand on their own
          handleRef.current = h;
          h.setThrottle(throttleRef.current);

          const fit = () => {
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

          teardown = () => {
            ro.disconnect();
            io.disconnect();
            document.removeEventListener('visibilitychange', sync);
            window.removeEventListener('pointermove', onMove);
            h.dispose();
            handleRef.current = null;
          };
        })
        .catch(() => { loading = false; });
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
      teardown();
    };
  }, []);

  useEffect(() => {
    handleRef.current?.setThrottle(throttle);
  }, [throttle]);

  return (
    <aside className="pt-launch">
      <div ref={stageRef} className="pt-launch-stage" aria-hidden>
        <canvas ref={canvasRef} />
      </div>
      <div className="pt-launch-vignette" aria-hidden />

      <header className="pt-launch-head">
        <a href="/" aria-label="Platinum home" className="pt-launch-mark">
          <PtLogo />
        </a>
        <div className="pt-launch-hud" aria-hidden>
          <div className="pt-launch-label">Scale</div>
          <div className="pt-launch-value">
            1.2 × 10<sup>2</sup> <span className="pt-launch-unit">m</span>
          </div>
        </div>
      </header>

      <footer className="pt-launch-foot">
        <a href="/docs" className="pt-launch-cta">
          Read the docs <span aria-hidden style={{ marginLeft: 5 }}>→</span>
        </a>
        <div className="pt-launch-quote" aria-hidden>Ignition in 400 ms.</div>
      </footer>
    </aside>
  );
}
