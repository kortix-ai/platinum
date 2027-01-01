'use client';

// Console showcase — the ACCESS artifact. A miniature dashboard that DRIVES
// ITSELF: a cursor opens the New-sandbox modal, clicks Create, the row lands
// running in 0.4 s, gets paused and resumed from the table, then deleted via
// the hover-revealed row action — the full lifecycle, told by the GUI (the
// CLI already has the README section). Cursor waypoints are measured off the
// live DOM so clicks land exactly on their targets at any pane width.
// Timings are published p50s (create 0.38 s, warm resume 0.22–0.34 s), not
// theater. prefers-reduced-motion gets a static, populated frame.

import { useEffect, useRef, useState } from 'react';

const NAV = ['Sandboxes', 'Templates', 'Volumes', 'Apps', 'Webhooks', 'API keys'];

const ROWS = [
  { id: 'sbx_7f2a', tpl: 'pt-base',  region: 'eu-west', state: 'running', cpu: 2, ram: 4,  age: '3m'  },
  { id: 'sbx_3e8b', tpl: 'py312',    region: 'eu-west', state: 'running', cpu: 4, ram: 8,  age: '12m' },
  { id: 'sbx_9c1d', tpl: 'agent-v3', region: 'eu-west', state: 'paused',  cpu: 2, ram: 4,  age: '1h'  },
  { id: 'sbx_5af7', tpl: 'py312',    region: 'eu-west', state: 'running', cpu: 8, ram: 16, age: '26m' },
];

const DYN = { id: 'sbx_9d4e', tpl: 'pt-base', region: 'eu-west', cpu: 2, ram: 4 };

// timeline (ms) — cursor travel is ~0.8 s, clicks land after arrival
const K = {
  toNew: 600, clickNew: 1550, modalOpen: 1700, toCreate: 1900, clickCreate: 2900,
  modalClose: 3050, rowCreating: 3100, rowRunning: 3500,
  toState1: 5600, clickPause: 6550, park2: 6900,
  toState2: 9300, clickResume: 10250, park3: 10600,
  toRowEnd: 12100, clickDelete: 13050, rowFade: 13200, rowGone: 13650,
  total: 14300,
};
const CLICKS = [K.clickNew, K.clickCreate, K.clickPause, K.clickResume, K.clickDelete];

type Target = 'park' | 'park2' | 'newBtn' | 'createBtn' | 'stateCell' | 'rowEnd';

function sceneAt(t: number) {
  const target: Target =
    t < K.toNew ? 'park'
    : t < K.toCreate ? 'newBtn'
    : t < K.modalClose ? 'createBtn'
    : t < K.toState1 ? 'park'
    : t < K.park2 ? 'stateCell'
    : t < K.toState2 ? 'park2'
    : t < K.park3 ? 'stateCell'
    : t < K.toRowEnd ? 'park'
    : t < K.rowGone ? 'rowEnd'
    : 'park';
  const row =
    t < K.rowCreating ? '' :
    t < K.rowRunning ? 'creating' :
    t < K.clickPause ? 'running' :
    t < K.clickResume ? 'paused' :
    t < K.rowFade ? 'running' :      // fade starts a beat AFTER the ✕ press
    t < K.rowGone ? 'removing' : '';
  return {
    target,
    row,
    modal: t >= K.modalOpen && t < K.modalClose,
    modalClosing: t >= K.modalClose - 130 && t < K.modalClose,
    btnFlash: t >= K.clickNew - 100 && t < K.modalOpen,
    press: CLICKS.some((c) => Math.abs(t - c) < 130),
    // mount the ✕ slightly before the cursor targets it so the measured
    // waypoint exists on the first tick of the approach
    showX: t >= K.toRowEnd - 150 && t < K.rowGone,
    xFlash: Math.abs(t - K.clickDelete) < 130,
  };
}

const STATIC_SCENE = { target: 'park' as Target, row: 'running', modal: false, modalClosing: false, btnFlash: false, press: false, showX: false, xFlash: false };

export default function ConsolePreview() {
  const [t, setT] = useState(-1);            // -1 = SSR / not started
  const [still, setStill] = useState(false); // reduced motion
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  const consoleRef = useRef<HTMLDivElement>(null);
  const newBtnRef = useRef<HTMLSpanElement>(null);
  const createBtnRef = useRef<HTMLSpanElement>(null);
  const stateCellRef = useRef<HTMLSpanElement>(null);
  const rowEndRef = useRef<HTMLSpanElement>(null);

  // The loop only ticks while the artifact is actually on screen AND the tab
  // is visible — offscreen it costs nothing, and every re-entry restarts the
  // story from the top so viewers always catch the create moment.
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setStill(true);
      return;
    }
    const el = consoleRef.current;
    const refFor: Record<string, React.RefObject<HTMLSpanElement | null>> =
      { newBtn: newBtnRef, createBtn: createBtnRef, stateCell: stateCellRef, rowEnd: rowEndRef };
    let iv: ReturnType<typeof setInterval> | null = null;
    const stop = () => { if (iv) { clearInterval(iv); iv = null; } };
    const run = () => {
      if (iv || document.hidden) return;
      const start = performance.now();
      iv = setInterval(() => {
        const now = (performance.now() - start) % K.total;
        setT(now);
        const c = consoleRef.current;
        if (!c) return;
        const cr = c.getBoundingClientRect();
        const { target } = sceneAt(now);
        if (target === 'park') setPos({ x: cr.width * 0.72, y: cr.height - 16 });
        else if (target === 'park2') setPos({ x: cr.width * 0.4, y: cr.height - 16 });
        else {
          const t2 = refFor[target].current;
          const r = t2?.getBoundingClientRect();
          // a hidden target (display:none column) measures 0×0 — park instead
          // of flying the cursor to the frame's top-left corner
          if (r && r.width > 1) setPos({ x: r.left - cr.left + r.width / 2 + 3, y: r.top - cr.top + r.height / 2 + 3 });
          else setPos({ x: cr.width * 0.72, y: cr.height - 16 });
        }
      }, 50);
    };
    let inView = false;
    const io = new IntersectionObserver((es) => {
      inView = es[0].isIntersecting;
      if (inView) run(); else stop();
    }, { threshold: 0.2 });
    if (el) io.observe(el);
    const onVis = () => { if (document.hidden) stop(); else if (inView) run(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { stop(); io.disconnect(); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  const scene = still ? STATIC_SCENE : t < 0 ? { ...STATIC_SCENE, row: '' } : sceneAt(t);
  const dynVisible = scene.row !== '' && scene.row !== 'removing';
  const shown = ROWS.length + (dynVisible ? 1 : 0);
  const cpu = ROWS.reduce((a, r) => a + r.cpu, 0) + (dynVisible ? DYN.cpu : 0);
  const ram = ROWS.reduce((a, r) => a + r.ram, 0) + (dynVisible ? DYN.ram : 0);

  return (
    <div className="pt-frame pt-console" ref={consoleRef}>
      {/* window bar — the url pill is a real link (ease of access) */}
      <div className="pt-console-bar">
        <span className="pt-console-title">PLATINUM · DASHBOARD</span>
        <a className="pt-console-url" href="/dashboard">pt.dev/dashboard</a>
      </div>

      <div className="pt-console-body">
        {/* nav rail */}
        <div className="pt-console-nav">
          {NAV.map((n, i) => (
            <span key={n} className="pt-console-navitem" data-active={i === 0}>
              {n}
            </span>
          ))}
        </div>

        {/* main */}
        <div className="pt-console-main">
          <div className="pt-console-head">
            <span className="pt-console-h">Sandboxes</span>
            <span className="pt-console-btn" data-flash={scene.btnFlash} ref={newBtnRef}>+ New</span>
          </div>

          <div className="pt-console-row pt-console-thead">
            <span>ID</span><span>Template</span><span className="c-region">Region</span>
            <span>State</span><span className="c-cpu">vCPU</span><span className="c-ram">RAM</span>
            <span className="c-age">Age</span>
          </div>

          {scene.row !== '' && (
            <div className={'pt-console-row is-dyn' + (scene.row === 'removing' ? ' is-removing' : '')}>
              <span className="c-id">{DYN.id}</span>
              <span className="c-tpl">{DYN.tpl}</span>
              <span className="c-region">{DYN.region}</span>
              <span className="c-state" data-state={scene.row === 'removing' ? 'running' : scene.row} ref={stateCellRef}>
                <i aria-hidden />{scene.row === 'removing' ? 'running' : scene.row}
              </span>
              <span className="c-cpu">{DYN.cpu}</span>
              <span className="c-ram">{DYN.ram} GB</span>
              <span className="c-age">
                {/* the cursor anchors to the ✕ GLYPH, not the stretched cell —
                    the age column is right-aligned, so the cell center is air */}
                {scene.showX
                  ? <span className="c-rm" data-flash={scene.xFlash} ref={rowEndRef}>✕</span>
                  : 'now'}
              </span>
            </div>
          )}
          {ROWS.map((r) => (
            <div key={r.id} className="pt-console-row">
              <span className="c-id">{r.id}</span>
              <span className="c-tpl">{r.tpl}</span>
              <span className="c-region">{r.region}</span>
              <span className="c-state" data-state={r.state}>
                <i aria-hidden />{r.state}
              </span>
              <span className="c-cpu">{r.cpu}</span>
              <span className="c-ram">{r.ram} GB</span>
              <span className="c-age">{r.age}</span>
            </div>
          ))}

          <div className="pt-console-foot">
            <span>{shown} sandboxes · eu-west</span>
            <span>{cpu} vCPU · {ram} GB</span>
          </div>
        </div>
      </div>

      {/* create modal — the showcase's centerpiece; values are real product
          concepts (templates/regions from docs), nothing invented */}
      {scene.modal && (
        <>
          <div className={'pt-console-backdrop' + (scene.modalClosing ? ' is-closing' : '')} />
          <div className={'pt-modal' + (scene.modalClosing ? ' is-closing' : '')}>
            <div className="pt-modal-head">New sandbox</div>
            <div className="pt-modal-row">
              <span className="pt-modal-label">Template</span>
              <span className="pt-modal-val">pt-base<span className="chev">▾</span></span>
            </div>
            <div className="pt-modal-row">
              <span className="pt-modal-label">Region</span>
              <span className="pt-modal-val">eu-west<span className="chev">▾</span></span>
            </div>
            <div className="pt-modal-row">
              <span className="pt-modal-label">Resources</span>
              <span className="pt-modal-val">2 vCPU · 4 GB</span>
            </div>
            <div className="pt-modal-foot">
              <span className="pt-modal-btn">Cancel</span>
              <span className="pt-modal-btn primary" ref={createBtnRef}>Create</span>
            </div>
          </div>
        </>
      )}

      {/* the driving cursor */}
      <div
        className="pt-cursor"
        data-live={!still && t >= 0}
        data-press={scene.press}
        style={pos ? { transform: `translate(${pos.x.toFixed(1)}px, ${pos.y.toFixed(1)}px)` } : undefined}
      >
        <svg width="15" height="15" viewBox="0 0 15 15">
          <path d="M2 1 L2 12 L5 9.6 L7 13.4 L9 12.4 L7 8.6 L10.6 8.2 Z" fill="#f4f4f7" stroke="#0a0a0c" strokeWidth="1" />
        </svg>
      </div>
    </div>
  );
}
