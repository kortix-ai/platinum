'use client';

// The recording-style demo: demo-script.ts played in a terminal frame. One
// clock drives it (rAF, ~30 fps of state); the screen is a pure function of
// (chapter, t), so the chapter tabs jump, and it loops. It plays only while
// on screen and the tab is visible. Reduced motion shows each chapter's last
// frame and never advances on its own. The frame's height is fixed in CSS;
// lines anchor to its bottom like a real terminal, so nothing shifts.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CHAPTERS, chapterMs, render, type Line, type Screen } from './demo-script';

const TONE: Record<string, string | undefined> = { d: 'ptxp-t-dim', f: 'ptxp-t-faint', a: 'ptxp-t-accent', s: 'ptxp-t-strong', p: 'ptxp-t-prompt' };

function LineView({ line, cursor }: { line: Line; cursor: boolean }) {
  return (
    <div className="ptxp-term-line">
      {line.length === 0 ? ' ' : line.map(([t, text], i) => (
        <span key={i} className={TONE[t]}>{text}</span>
      ))}
      {cursor && <span className="ptxp-term-cursor" aria-hidden />}
    </div>
  );
}

function Toast({ on }: { on: boolean }) {
  return (
    <div className="ptxp-toast" data-on={on} aria-hidden={!on}>
      <div className="ptxp-toast-k">ptxp</div>
      <div className="ptxp-toast-t">localhost:3000 is on main</div>
      <div className="ptxp-toast-d">forwarded from your box · click to open</div>
    </div>
  );
}

function Browser({ on }: { on: boolean }) {
  return (
    <div className="ptxp-browser" data-on={on} aria-hidden={!on}>
      <div className="ptxp-browser-bar">
        <span className="ptxp-browser-dots" aria-hidden><i /><i /><i /></span>
        <span className="ptxp-browser-url"><span className="ptxp-t-dim">http://</span>localhost:3000</span>
      </div>
      <div className="ptxp-browser-body">
        <div className="ptxp-browser-nav"><b /><span /><span /><span /></div>
        <div className="ptxp-browser-h" />
        <div className="ptxp-browser-p" />
        <div className="ptxp-browser-p short" />
        <div className="ptxp-browser-grid"><span /><span /><span /></div>
        <div className="ptxp-browser-hmr"><i /> HMR connected</div>
      </div>
    </div>
  );
}

// what lands on the home volume while "move home" runs
const HOME_ROWS = ['.claude/', '.claude.json', '.codex/', '.config/gh/', '.gitconfig', '.aws/', '.zsh_history'];

function HomeVol({ on, done }: { on: boolean; done: boolean }) {
  return (
    <div className="ptxp-homevol" data-on={on} data-done={done} aria-hidden={!on}>
      <div className="ptxp-fleet-home">home · volume</div>
      {HOME_ROWS.map((r, i) => (
        <div key={r} className="ptxp-homevol-row" style={{ transitionDelay: on && !done ? `${150 + i * 160}ms` : '0ms' }}>
          <span className="ptxp-fleet-px" aria-hidden />
          <span>~/{r}</span>
        </div>
      ))}
    </div>
  );
}

function Fleet({ on, ready }: { on: boolean; ready: Set<string> }) {
  // six cells: main plus each fork as its spinner resolves
  const lit = (n: string) => n === 'main' || ready.has(n);
  return (
    <div className="ptxp-fleet" data-on={on} aria-hidden={!on}>
      <div className="ptxp-fleet-home">home</div>
      <div className="ptxp-fleet-cells">
        {['main', 'main-1', 'main-2', 'main-3', 'main-4', 'main-5'].map((n, i) => (
          <div key={n} className="ptxp-fleet-cell" data-lit={on && lit(n)}>
            <span className="ptxp-fleet-px" aria-hidden />
            <span>{n}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function TerminalDemo() {
  const [chapter, setChapter] = useState(0);
  const [t, setT] = useState(0);
  const [reduced, setReduced] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const clock = useRef({ chapter: 0, t0: 0, playing: false });
  const lastT = useRef(0);

  useEffect(() => {
    const red = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setReduced(red);
    if (red) { setT(chapterMs(0)); return; }
    const root = rootRef.current;
    if (!root) return;
    let raf = 0;
    let last = 0;
    let visible = false;
    const tick = (now: number) => {
      raf = 0;
      if (!visible || document.hidden) { clock.current.playing = false; return; }
      const c = clock.current;
      if (!c.playing) { c.playing = true; c.t0 = now - lastT.current; }
      let el = now - c.t0;
      if (el >= chapterMs(c.chapter)) {
        c.chapter = (c.chapter + 1) % CHAPTERS.length;
        c.t0 = now;
        el = 0;
        lastT.current = 0;
        setChapter(c.chapter);
        setT(0);
      }
      if (now - last > 33) { last = now; lastT.current = el; setT(el); }
      raf = requestAnimationFrame(tick);
    };
    const play = () => { if (!raf) raf = requestAnimationFrame(tick); };
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) play(); }, { threshold: 0.25 });
    io.observe(root);
    const onVis = () => { if (!document.hidden) play(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { cancelAnimationFrame(raf); io.disconnect(); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  // keep the last line in view, as a terminal does once it fills
  useLayoutEffect(() => {
    const b = bodyRef.current;
    if (!b) return;
    b.scrollTop = b.scrollHeight;
    b.dataset.scrolled = String(b.scrollTop > 0);
  });

  const jump = (i: number) => {
    clock.current.chapter = i;
    clock.current.playing = false;
    lastT.current = 0;
    setChapter(i);
    setT(reduced ? chapterMs(i) : 0);
  };

  const screen: Screen = render(chapter, t);
  const title = CHAPTERS[chapter].title;
  const progress = Math.min(1, t / chapterMs(chapter));
  const homeDone = screen.lines.some((l) => l.map(([, x]) => x).join('').includes('✓ move home'));
  // forks whose ✓ line is on screen
  const ready = new Set<string>();
  for (const l of screen.lines) {
    if (!l.some(([, x]) => x === '✓')) continue;
    const m = l.map(([, x]) => x).join('').match(/✓ (main-\d)\b/);
    if (m) ready.add(m[1]);
  }

  return (
    <div ref={rootRef} className="ptxp-demo">
      <div className="ptxp-demo-tabs" role="tablist" aria-label="Demo chapters">
        {CHAPTERS.map((c, i) => (
          <button
            key={c.id}
            type="button"
            role="tab"
            aria-selected={i === chapter}
            data-active={i === chapter}
            className="ptxp-demo-tab"
            onClick={() => jump(i)}
          >
            <span className="ptxp-demo-tab-n">{String(i + 1).padStart(2, '0')}</span>
            <span>{c.label}</span>
            <span className="ptxp-demo-tab-bar" aria-hidden>
              <i style={{ transform: `scaleX(${i < chapter ? 1 : i === chapter ? progress : 0})` }} />
            </span>
          </button>
        ))}
      </div>
      <div className="ptxp-term pt-frame" role="img" aria-label={`Terminal: ${CHAPTERS[chapter].label}`}>
        <div className="ptxp-term-bar">
          <span className="ptxp-browser-dots" aria-hidden><i /><i /><i /></span>
          <span className="ptxp-term-title">{title}</span>
          <span className="ptxp-term-size" aria-hidden>{chapter === 0 ? 'local' : 'on your box'}</span>
        </div>
        <div className="ptxp-term-stage">
          <div ref={bodyRef} className="ptxp-term-body">
            <div className="ptxp-term-lines">
              {screen.lines.map((l, i) => (
                <LineView key={i} line={l} cursor={screen.cursor && i === screen.lines.length - 1} />
              ))}
              {screen.idle && <LineView line={screen.idle} cursor />}
            </div>
          </div>
          <HomeVol on={screen.flags.has('home')} done={homeDone} />
          <Toast on={screen.flags.has('toast')} />
          <Browser on={screen.flags.has('browser')} />
          <Fleet on={screen.flags.has('fleet')} ready={ready} />
        </div>
      </div>
    </div>
  );
}
