'use client';

// Phosphor's marks and moving parts: the cell-built PLATINUM wordmark, the
// cursor mark (the face-centred square as a lit character cell), a
// split-flap board, a typing terminal and a UTC clock.

import { useEffect, useRef, useState } from 'react';

// 5×7 bitmaps, one row per string; the A carries the atom in its counter.
const GLYPHS: Record<string, string[]> = {
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  A: ['01110', '10001', '10001', '10101', '10001', '10001', '10001'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
};

/** PLATINUM built from lit cells on a 5×7 grid; `cell` is one cell in px. */
export function CellWord({ cell = 6, color = 'currentColor', word = 'PLATINUM', gap = 0.18 }: { cell?: number; color?: string; word?: string; gap?: number }) {
  const cols = word.length * 6 - 1;
  const rects: [number, number][] = [];
  [...word].forEach((ch, i) => GLYPHS[ch]?.forEach((row, y) => [...row].forEach((b, x) => { if (b === '1') rects.push([i * 6 + x, y]); })));
  return (
    <svg width={cols * cell} height={7 * cell} viewBox={`0 0 ${cols} 7`} aria-label={word} role="img" style={{ display: 'block', maxWidth: '100%', height: 'auto', overflow: 'visible' }}>
      {rects.map(([x, y]) => <rect key={`${x}-${y}`} x={x + gap / 2} y={y + gap / 2} width={1 - gap} height={1 - gap} fill={color} />)}
    </svg>
  );
}

/** The mark: a lit cell with its centre atom knocked out. Blinks as a cursor if asked. */
export function CursorMark({ size = 24, color = 'currentColor', blink = false }: { size?: number; color?: string; blink?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden className={blink ? 'blink' : undefined} style={{ display: 'block', flexShrink: 0 }}>
      <path d="M0 0H24V24H0Z M10 10V14H14V10Z" fill={color} fillRule="evenodd" />
    </svg>
  );
}

const FLAP = ' ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-/:';

/** A split-flap row that rolls to each target in turn. */
export function SplitFlap({ targets, width, interval = 5200, size = 22 }: { targets: string[]; width: number; interval?: number; size?: number }) {
  const pad = (s: string) => s.toUpperCase().padEnd(width).slice(0, width);
  const [shown, setShown] = useState(pad(targets[0]));
  const [k, setK] = useState(0);
  const shownRef = useRef(pad(targets[0]));
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const id = setInterval(() => setK((v) => (v + 1) % targets.length), interval);
    return () => clearInterval(id);
  }, [targets.length, interval]);
  useEffect(() => {
    const target = pad(targets[k]);
    const left = [...target].map((_, i) => 4 + ((i * 7) % 9));
    let cur = shownRef.current;
    const id = setInterval(() => {
      let done = true;
      cur = [...cur].map((c, i) => {
        if (left[i] <= 0) return target[i];
        left[i]--; done = false;
        return FLAP[(FLAP.indexOf(c) + 1 + FLAP.length) % FLAP.length];
      }).join('');
      shownRef.current = cur;
      setShown(cur);
      if (done) clearInterval(id);
    }, 55);
    return () => clearInterval(id);
     
  }, [k]);
  return (
    <span className="flap" style={{ fontSize: size }} aria-label={targets[k]}>
      {[...shown].map((c, i) => <span key={i}>{c === ' ' ? ' ' : c}</span>)}
    </span>
  );
}

const SCRIPT = [
  { p: true, s: 'npm install -g @platinum-dev/cli' },
  { p: true, s: 'pt sandbox create -t pt-base' },
  { p: false, s: 'microVM  cloud-hypervisor · own kernel' },
  { p: false, s: 'egress   allowlist · secrets bound' },
  { p: false, s: 'status   running · billed per second' },
  { p: true, s: 'pt sandbox fork <id>' },
];

/** A terminal that types the CLI line by line. */
export function Typed({ color }: { color: string }) {
  const [n, setN] = useState(0);
  useEffect(() => {
    const total = SCRIPT.reduce((m, l) => m + l.s.length + 6, 0);
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { setN(total); return; }
    const id = setInterval(() => setN((v) => (v >= total + 40 ? 0 : v + 1)), 38);
    return () => clearInterval(id);
  }, []);
  let budget = n;
  return (
    <div style={{ fontSize: 13, lineHeight: 1.75 }}>
      {SCRIPT.map((l, i) => {
        if (budget <= 0) return null;
        const show = l.s.slice(0, Math.max(0, budget));
        budget -= l.s.length + 6;
        const typing = budget < 0;
        return (
          <div key={i} style={{ color: l.p ? 'var(--text)' : 'var(--dim)', whiteSpace: 'pre', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {l.p && <span style={{ color }}>$ </span>}{show}{typing && <span className="blink" style={{ background: color, display: 'inline-block', width: '0.6em', height: '1.05em', verticalAlign: '-0.18em', marginLeft: 1 }} />}
          </div>
        );
      })}
    </div>
  );
}

export function Clock() {
  const [now, setNow] = useState<string>('--:--:--');
  useEffect(() => {
    const tick = () => setNow(new Date().toISOString().slice(11, 19));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);
  return <>{now}</>;
}
