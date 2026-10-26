'use client';

// Ground Control artwork, all SVG so it prints sharp on paper: the wordmark,
// the mission patch, technical drawings (the compute unit, the launch stack),
// the sandbox lifecycle as a flight profile, the fleet formation, the
// countdown, the launch checklist, and the flight-note covers.

import { useId } from 'react';
import { markPathAt } from '../../_kit/wordmark-geometry.mjs';

export const C = { paper: '#f3f1ec', paper2: '#e9e6df', card: '#fbfaf7', ink: '#131313', ink2: '#3b3b39', mute: '#8a8780', signal: '#ff4d17', mission: '#1d47ff', caution: '#ffc400' };

/** The face-centred square, as an SVG group at (x, y), side s. */
export function Mark({ x = 0, y = 0, s = 24, fill = C.ink }: { x?: number; y?: number; s?: number; fill?: string }) {
  return <path d={markPathAt(x, y, s)} fill={fill} fillRule="evenodd" />;
}

export function Wordmark({ size = 16, color = 'currentColor', mark = true }: { size?: number; color?: string; mark?: boolean }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: size * 0.8, color, lineHeight: 1, whiteSpace: 'nowrap' }}>
      {mark && (
        <svg width={size * 1.15} height={size * 1.15} viewBox="0 0 24 24" aria-hidden style={{ flexShrink: 0 }}>
          <path d={markPathAt(0, 0, 24)} fill="currentColor" fillRule="evenodd" />
        </svg>
      )}
      <span className="wide" style={{ fontSize: size, letterSpacing: '0.3em', marginRight: '-0.3em', fontWeight: 400 }}>PLATINUM</span>
    </span>
  );
}

/** Stacked program lockup: mark, wordmark, rule, programme line. */
export function ProgramLockup({ size = 14, color = C.ink, line = 'Sandbox program' }: { size?: number; color?: string; line?: string }) {
  return (
    <span style={{ display: 'inline-grid', gap: size * 0.7, color }}>
      <Wordmark size={size} />
      <span style={{ height: 1.5, background: color }} />
      <span className="mono" style={{ fontSize: size * 0.72, letterSpacing: '0.18em', textTransform: 'uppercase', display: 'flex', justifyContent: 'space-between', gap: 16 }}>
        <span>{line}</span><span>Est. 2026</span>
      </span>
    </span>
  );
}

// ── mission patch ───────────────────────────────────────────────────────────

export function Patch({ size = 320, accent = C.signal, top = 'PLATINUM · SANDBOX PROGRAM', bottom = 'EST. 2026 · T−00.400' }: { size?: number; accent?: string; top?: string; bottom?: string }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg width={size} height={size} viewBox="0 0 400 400" role="img" aria-label="Platinum sandbox program patch" style={{ display: 'block', maxWidth: '100%', height: 'auto' }}>
      <defs>
        <path id={`${id}t`} d="M 40 200 A 160 160 0 0 1 360 200" />
        <path id={`${id}b`} d="M 22 200 A 178 178 0 0 0 378 200" />
        <clipPath id={`${id}c`}><circle cx="200" cy="200" r="138" /></clipPath>
      </defs>
      <circle cx="200" cy="200" r="198" fill={C.ink} />
      <circle cx="200" cy="200" r="191" fill="none" stroke={C.paper} strokeWidth="1.5" />
      <circle cx="200" cy="200" r="146" fill="none" stroke={C.paper} strokeWidth="1.5" />
      <text fill={C.paper} fontSize="15.5" letterSpacing="3" className="svg-wide"><textPath href={`#${id}t`} startOffset="50%" textAnchor="middle">{top}</textPath></text>
      <text fill={C.paper} fontSize="15" letterSpacing="4"><textPath href={`#${id}b`} startOffset="50%" textAnchor="middle">{bottom}</textPath></text>
      {[-1, 1].map((k) => <rect key={k} x={200 + k * 172 - 4} y={196} width="8" height="8" fill={accent} />)}
      <g clipPath={`url(#${id}c)`}>
        <rect x="0" y="0" width="400" height="400" fill={accent} />
        {/* the planet's limb, the orbit, the climb */}
        <circle cx="200" cy="560" r="300" fill={C.ink} />
        {Array.from({ length: 7 }, (_, i) => <ellipse key={i} cx="200" cy="560" rx={300 - i * 2} ry="300" fill="none" />)}
        <path d="M 40 300 Q 200 120 360 250" fill="none" stroke={C.ink} strokeWidth="2.5" strokeDasharray="1 7" strokeLinecap="round" />
        <ellipse cx="200" cy="205" rx="150" ry="44" transform="rotate(-14 200 205)" fill="none" stroke={C.ink} strokeWidth="2" />
        <g transform="translate(212 178) rotate(38)">
          <path d="M0 -58 C 10 -44 12 -30 12 -14 L 12 30 L -12 30 L -12 -14 C -12 -30 -10 -44 0 -58 Z" fill={C.paper} stroke={C.ink} strokeWidth="3" />
          <path d="M -12 12 L -24 34 L -12 30 Z M 12 12 L 24 34 L 12 30 Z" fill={C.ink} />
          <rect x="-12" y="-4" width="24" height="5" fill={C.ink} />
          <path d="M -7 30 L 0 56 L 7 30" fill={C.paper} stroke={C.ink} strokeWidth="2.5" />
        </g>
        <Mark x={252} y={104} s={28} fill={C.paper} />
        {[[110, 110], [140, 76], [300, 160], [96, 170], [330, 120]].map(([x, y]) => <rect key={`${x}${y}`} x={x} y={y} width="4" height="4" fill={C.ink} />)}
        <text x="200" y="320" fill={C.paper} fontSize="26" textAnchor="middle" fontWeight="700" letterSpacing="2">PT·78</text>
      </g>
    </svg>
  );
}

// ── technical drawing: the compute unit (front elevation) ──────────────────

function Dim({ x1, y1, x2, y2, label, off = 0 }: { x1: number; y1: number; x2: number; y2: number; label: string; off?: number }) {
  const h = y1 === y2;
  return (
    <g stroke={C.ink2} strokeWidth="1" fill={C.ink2}>
      <line x1={x1} y1={y1} x2={x2} y2={y2} />
      {h ? <><line x1={x1} y1={y1 - 6} x2={x1} y2={y1 + 6} /><line x1={x2} y1={y2 - 6} x2={x2} y2={y2 + 6} /></>
        : <><line x1={x1 - 6} y1={y1} x2={x1 + 6} y2={y1} /><line x1={x2 - 6} y1={y2} x2={x2 + 6} y2={y2} /></>}
      <text x={h ? (x1 + x2) / 2 : x1 + 10 + off} y={h ? y1 - 8 : (y1 + y2) / 2 + 4} fontSize="12" textAnchor={h ? 'middle' : 'start'} stroke="none">{label}</text>
    </g>
  );
}

function Callout({ x, y, tx, ty, n, label, accent }: { x: number; y: number; tx: number; ty: number; n: string; label: string; accent?: string }) {
  return (
    <g>
      <circle cx={x} cy={y} r="4" fill={accent ?? C.ink} />
      <polyline points={`${x},${y} ${tx},${ty} ${tx + (tx > x ? 18 : -18)},${ty}`} fill="none" stroke={C.ink} strokeWidth="1" />
      <text x={tx + (tx > x ? 24 : -24)} y={ty + 4} fontSize="12" textAnchor={tx > x ? 'start' : 'end'} fill={C.ink}>
        <tspan fontWeight="700">{n}</tspan> {label}
      </text>
    </g>
  );
}

export function ComputeUnit({ accent = C.signal }: { accent?: string }) {
  const wing = (x0: number, dir: 1 | -1) =>
    Array.from({ length: 4 }, (_, i) => {
      const x = dir > 0 ? x0 + i * 68 : x0 - (i + 1) * 68;
      return (
        <g key={i}>
          <rect x={x + 2} y={190} width={64} height={100} fill={C.card} stroke={C.ink} strokeWidth="1.5" />
          {[1, 2, 3].map((r) => <line key={r} x1={x + 2} x2={x + 66} y1={190 + r * 25} y2={190 + r * 25} stroke={C.ink} strokeWidth=".6" />)}
          <line x1={x + 34} x2={x + 34} y1={190} y2={290} stroke={C.ink} strokeWidth=".6" />
        </g>
      );
    });
  return (
    <svg viewBox="0 0 900 470" style={{ width: '100%', display: 'block' }} role="img" aria-label="Compute unit, front elevation">
      <line x1="40" x2="860" y1="240" y2="240" stroke={C.mute} strokeWidth=".8" strokeDasharray="10 4 2 4" />
      <line x1="450" x2="450" y1="40" y2="430" stroke={C.mute} strokeWidth=".8" strokeDasharray="10 4 2 4" />
      {wing(520, 1)}{wing(380, -1)}
      <rect x="380" y="234" width="140" height="12" fill={C.ink} />
      {/* the bus is the mark: the face-centred square */}
      <Mark x={380} y={170} s={140} fill={C.ink} />
      <rect x="380" y="170" width="140" height="140" fill="none" stroke={C.ink} strokeWidth="2" />
      <rect x="430" y="140" width="40" height="30" fill={C.card} stroke={C.ink} strokeWidth="1.5" />
      <path d="M 400 140 Q 450 70 500 140 Z" fill={C.card} stroke={C.ink} strokeWidth="1.5" />
      <line x1="450" y1="120" x2="450" y2="60" stroke={C.ink} strokeWidth="1.5" />
      <rect x="446" y="54" width="8" height="8" fill={accent} />
      <line x1="400" y1="310" x2="370" y2="380" stroke={C.ink} strokeWidth="1.5" /><line x1="500" y1="310" x2="530" y2="380" stroke={C.ink} strokeWidth="1.5" />
      <Dim x1={108} y1={340} x2={792} y2={340} label="SPAN 57 U" />
      <Dim x1={820} y1={170} x2={820} y2={310} label="24 U" />
      <Callout x={450} y={240} tx={600} ty={110} n="01" label="BUS — one microVM, own kernel" accent={accent} />
      <Callout x={180} y={215} tx={150} ty={110} n="02" label="ARRAY — billed by the second" />
      <Callout x={450} y={60} tx={300} ty={48} n="03" label="DISH — egress, allow-listed" />
      <Callout x={530} y={380} tx={640} ty={420} n="04" label="PORT — signed preview URL" />
      <text x="40" y="440" fontSize="11" fill={C.mute}>PCU-1 · FRONT ELEVATION · NOT TO SCALE</text>
    </svg>
  );
}

// ── technical drawing: the launch stack (the software stack as stages) ─────

const STAGES = [
  ['PAYLOAD', 'your agent'], ['SDK', 'TypeScript · Python · CLI'], ['API', 'sandboxes · volumes · inference'],
  ['SCHEDULER', 'places the cell on a host'], ['MICROVM', 'Cloud Hypervisor, own kernel'], ['HOST', 'bare metal'],
];

export function LaunchStack({ accent = C.signal }: { accent?: string }) {
  const top = 70, h = 52;
  return (
    <svg viewBox="0 0 900 520" style={{ width: '100%', display: 'block' }} role="img" aria-label="The launch stack">
      {/* tower */}
      {Array.from({ length: 9 }, (_, i) => (
        <g key={i} stroke={C.ink} strokeWidth="1">
          <line x1="150" x2="200" y1={40 + i * 50} y2={40 + i * 50} />
          <line x1="150" x2="200" y1={40 + i * 50} y2={90 + i * 50} /><line x1="200" x2="150" y1={40 + i * 50} y2={90 + i * 50} />
        </g>
      ))}
      <rect x="150" y="40" width="50" height="450" fill="none" stroke={C.ink} strokeWidth="2" />
      <line x1="200" x2="300" y1="150" y2="150" stroke={C.ink} strokeWidth="3" /><line x1="200" x2="300" y1="300" y2="300" stroke={C.ink} strokeWidth="3" />
      {/* the stack */}
      <path d={`M 340 ${top} C 340 ${top - 30} 330 ${top - 40} 320 ${top - 58} C 310 ${top - 40} 300 ${top - 30} 300 ${top} Z`} fill={C.card} stroke={C.ink} strokeWidth="2" transform="translate(0 0)" />
      {STAGES.map(([k, v], i) => {
        const y = top + i * h, hot = k === 'MICROVM';
        return (
          <g key={k}>
            <rect x="300" y={y} width="40" height={h} fill={hot ? accent : C.card} stroke={C.ink} strokeWidth="2" />
            <line x1="340" x2="470" y1={y + h / 2} y2={y + h / 2} stroke={C.ink} strokeWidth="1" />
            <text x="480" y={y + h / 2 - 2} fontSize="15" fontWeight="700" fill={C.ink}>{String(i + 1).padStart(2, '0')}  {k}</text>
            <text x="480" y={y + h / 2 + 16} fontSize="12" fill={C.ink2}>{v}</text>
          </g>
        );
      })}
      <path d={`M 300 ${top + STAGES.length * h - 30} L 276 ${top + STAGES.length * h + 6} L 300 ${top + STAGES.length * h} Z M 340 ${top + STAGES.length * h - 30} L 364 ${top + STAGES.length * h + 6} L 340 ${top + STAGES.length * h} Z`} fill={C.ink} />
      <line x1="80" x2="860" y1="490" y2="490" stroke={C.ink} strokeWidth="2" />
      {Array.from({ length: 40 }, (_, i) => <line key={i} x1={80 + i * 20} x2={70 + i * 20} y1="490" y2="502" stroke={C.ink} strokeWidth="1" />)}
      <text x="80" y="30" fontSize="11" fill={C.mute}>STACK · SIDE ELEVATION · STAGES ARE LAYERS</text>
    </svg>
  );
}

// ── the sandbox lifecycle as a flight profile ──────────────────────────────

export function Trajectory({ accent = C.mission, compact }: { accent?: string; compact?: boolean }) {
  const X = (t: number) => 70 + t * 7.6, Y = (v: number) => 340 - v * 2.6;
  const ev: [number, number, string, string][] = [[0, 0, 'T+0.000', 'CREATE'], [8, 100, 'T+0.400', 'RUNNING'], [34, 100, 'T+14:02', 'PAUSE'], [48, 100, 'T+31:40', 'RESUME'], [66, 100, 'T+52:10', 'SNAPSHOT'], [74, 100, 'T+52:11', 'FORK ×3']];
  return (
    <svg viewBox="0 0 900 400" style={{ width: '100%', display: 'block' }} role="img" aria-label="Sandbox lifecycle as a flight profile">
      {Array.from({ length: 11 }, (_, i) => <line key={`v${i}`} x1={X(i * 10)} x2={X(i * 10)} y1={Y(0)} y2={Y(110)} stroke={C.ink} strokeOpacity=".1" />)}
      {Array.from({ length: 6 }, (_, i) => <line key={`h${i}`} x1={X(0)} x2={X(100)} y1={Y(i * 20)} y2={Y(i * 20)} stroke={C.ink} strokeOpacity=".1" />)}
      <line x1={X(0)} x2={X(100)} y1={Y(0)} y2={Y(0)} stroke={C.ink} strokeWidth="1.5" />
      <line x1={X(0)} x2={X(0)} y1={Y(0)} y2={Y(110)} stroke={C.ink} strokeWidth="1.5" />
      <text x={X(0) - 10} y={Y(100) + 4} fontSize="11" textAnchor="end" fill={C.ink2}>LIVE</text>
      <text x={X(0) - 10} y={Y(0) + 4} fontSize="11" textAnchor="end" fill={C.ink2}>GND</text>
      <path d={`M ${X(0)} ${Y(0)} C ${X(3)} ${Y(0)} ${X(5)} ${Y(100)} ${X(8)} ${Y(100)} L ${X(34)} ${Y(100)} L ${X(36)} ${Y(55)} L ${X(46)} ${Y(55)} L ${X(48)} ${Y(100)} L ${X(74)} ${Y(100)}`} fill="none" stroke={C.ink} strokeWidth="2.5" />
      {[0, 1, 2].map((k) => <path key={k} d={`M ${X(74)} ${Y(100)} C ${X(80)} ${Y(100)} ${X(84)} ${Y(100 - (k - 1) * 22)} ${X(100)} ${Y(100 - (k - 1) * 22)}`} fill="none" stroke={accent} strokeWidth="2.5" strokeDasharray={k === 1 ? undefined : '6 5'} />)}
      <text x={X(41)} y={Y(55) + 20} fontSize="11" textAnchor="middle" fill={C.ink2}>PAUSED</text>
      {ev.map(([t, v, ts, l], i) => (
        <g key={l}>
          <rect x={X(t) - 5} y={Y(v) - 5} width="10" height="10" fill={i === 1 ? accent : C.card} stroke={C.ink} strokeWidth="1.5" />
          {!compact && <line x1={X(t)} x2={X(t)} y1={Y(v) - 8} y2={Y(v) - 40 - (i % 2) * 26} stroke={C.ink} strokeWidth=".8" />}
          {!compact && <text x={X(t) + 4} y={Y(v) - 44 - (i % 2) * 26} fontSize="11" fill={C.ink}><tspan fontWeight="700">{l}</tspan><tspan x={X(t) + 4} dy="14" fill={C.ink2}>{ts}</tspan></text>}
        </g>
      ))}
      <text x={X(100)} y={Y(0) + 26} fontSize="11" textAnchor="end" fill={C.mute}>FLIGHT PROFILE · ONE SANDBOX · TIME →</text>
    </svg>
  );
}

// ── the fleet: one agent, one box, in formation ────────────────────────────

export function Formation({ accent = C.signal }: { accent?: string }) {
  const boxes: [number, number, boolean][] = [];
  const rings = [[150, 46, 18], [240, 76, 30], [330, 106, 44]];
  rings.forEach(([rx, ry, n], ri) => {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + ri * 0.4;
      boxes.push([Math.round((450 + Math.cos(a) * rx) * 100) / 100, Math.round((250 + Math.sin(a) * ry) * 100) / 100, (i * 7 + ri * 3) % 17 === 0]);
    }
  });
  return (
    <svg viewBox="0 0 900 470" style={{ width: '100%', display: 'block' }} role="img" aria-label="A fleet of sandboxes in formation">
      {rings.map(([rx, ry], i) => <ellipse key={i} cx="450" cy="250" rx={rx} ry={ry} fill="none" stroke={C.ink} strokeOpacity=".35" strokeDasharray="2 5" />)}
      <circle cx="450" cy="250" r="64" fill={C.card} stroke={C.ink} strokeWidth="2" />
      {[-40, -20, 0, 20, 40].map((y) => <line key={y} x1={450 - Math.sqrt(64 * 64 - y * y)} x2={450 + Math.sqrt(64 * 64 - y * y)} y1={250 + y} y2={250 + y} stroke={C.ink} strokeWidth=".7" />)}
      {boxes.filter((b) => b[1] < 250 || Math.abs(b[0] - 450) > 66).map(([x, y, on], i) => (
        <rect key={i} x={x - 6} y={y - 6} width="12" height="12" fill={on ? accent : C.card} stroke={C.ink} strokeWidth="1.5" />
      ))}
      <text x="450" y="420" fontSize="14" textAnchor="middle" fill={C.ink} fontWeight="700">ONE AGENT · ONE BOX</text>
      <text x="450" y="440" fontSize="11" textAnchor="middle" fill={C.ink2}>{boxes.length} SANDBOXES IN FORMATION · NONE TOUCHING</text>
    </svg>
  );
}

// ── countdown + checklist ───────────────────────────────────────────────────

export function Countdown({ accent = C.signal, value = '00:00:00.400', label = 'Cold start', on = C.ink }: { accent?: string; value?: string; label?: string; on?: string }) {
  return (
    <div style={{ display: 'grid', gap: 10, containerType: 'inline-size' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span className="k" style={{ color: 'inherit' }}>{label}</span>
        <span className="k" style={{ display: 'inline-flex', gap: 6, alignItems: 'center', color: 'inherit' }}><span style={{ width: 8, height: 8, background: accent }} />Go</span>
      </div>
      <div className="mono" style={{ fontSize: 'min(72px, 12.4cqw)', fontWeight: 700, letterSpacing: '-0.04em', lineHeight: 1, whiteSpace: 'nowrap' }}>
        T−{value}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(40, 1fr)', gap: 3 }}>
        {Array.from({ length: 40 }, (_, i) => <span key={i} style={{ height: 10, background: i < 36 ? on : accent }} />)}
      </div>
    </div>
  );
}

const CHECK = [
  ['npm install -g @platinum-dev/cli', 'Install'], ['pt init', 'Auth'], ['pt sandbox create -t pt-base', 'Launch'],
  ['pt sandbox snapshot <id>', 'Freeze'], ['pt sandbox fork <id>', 'Fork'],
];

export function Checklist({ accent = C.signal }: { accent?: string }) {
  return (
    <div style={{ display: 'grid' }}>
      <div className="k" style={{ display: 'grid', gridTemplateColumns: '34px 1fr 70px', padding: '0 0 10px', borderBottom: `2px solid ${C.ink}` }}>
        <span>#</span><span>Launch checklist</span><span style={{ textAlign: 'right' }}>Status</span>
      </div>
      {CHECK.map(([cmd, l], i) => (
        <div key={cmd} style={{ display: 'grid', gridTemplateColumns: '34px 1fr 70px', alignItems: 'center', padding: '12px 0', borderBottom: `1px solid ${C.ink}33` }}>
          <span className="mono" style={{ fontSize: 12, color: C.mute }}>{String(i + 1).padStart(2, '0')}</span>
          <span style={{ display: 'flex', gap: 12, alignItems: 'center', minWidth: 0 }}>
            <span style={{ width: 14, height: 14, border: `1.5px solid ${C.ink}`, background: i < 3 ? C.ink : 'transparent', flexShrink: 0 }} />
            <span className="mono" style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{cmd}</span>
          </span>
          <span className="mono" style={{ fontSize: 11, textAlign: 'right', color: i < 3 ? C.ink : C.mute, fontWeight: 700 }}>
            {i < 3 ? 'GO' : 'HOLD'}{i === 2 && <span style={{ display: 'inline-block', width: 8, height: 8, background: accent, marginLeft: 6 }} />}
          </span>
          <span />
          <span className="k k-mute" style={{ fontSize: 10, marginTop: 4 }}>{l}</span>
        </div>
      ))}
    </div>
  );
}

// ── flight-note covers ──────────────────────────────────────────────────────

export type CoverKind = 'inference' | 'volumes' | 'secret' | 'fork' | 'cold' | 'fence' | 'swarm' | 'billing' | 'terminal' | 'memory' | 'allowlist';

export function Motif({ kind, accent }: { kind: CoverKind; accent: string }) {
  switch (kind) {
    case 'inference':
      return (
        <g>
          {Array.from({ length: 22 }, (_, i) => { const v = 30 + ((i * 37) % 70) + i * 2.4; return <rect key={i} x={330 + i * 13} y={250 - v} width="8" height={v} fill={i === 17 ? accent : C.ink} />; })}
          <line x1="320" x2="620" y1="250" y2="250" stroke={C.ink} strokeWidth="1.5" />
          <text x="620" y="268" fontSize="10" textAnchor="end" fill={C.ink2}>REQUESTS · EVERY ONE RECORDED</text>
        </g>
      );
    case 'volumes':
      return (
        <g fill="none" stroke={C.ink} strokeWidth="2">
          <path d="M 340 90 C 440 90 440 170 540 170" /><path d="M 340 250 C 440 250 440 170 540 170" stroke={accent} />
          <line x1="540" x2="620" y1="170" y2="170" />
          {[[340, 90], [340, 250], [540, 170]].map(([x, y], i) => <rect key={i} x={x - 9} y={y - 9} width="18" height="18" fill={i === 1 ? accent : C.card} />)}
          <text x="350" y="76" fontSize="10" fill={C.ink2} stroke="none">A · notes.md</text>
          <text x="350" y="282" fontSize="10" fill={C.ink2} stroke="none">B · notes.md</text>
          <text x="580" y="198" fontSize="10" textAnchor="middle" fill={C.ink2} stroke="none">LAST WRITER WINS</text>
        </g>
      );
    case 'secret':
      return (
        <g>
          <rect x="350" y="70" width="170" height="170" fill="none" stroke={C.ink} strokeWidth="2" strokeDasharray="6 5" />
          <path d={markPathAt(395, 115, 80)} fill={C.ink} fillRule="evenodd" />
          <line x1="520" x2="610" y1="155" y2="155" stroke={accent} strokeWidth="2.5" />
          <rect x="604" y="149" width="12" height="12" fill={accent} />
          <text x="350" y="262" fontSize="10" fill={C.ink2}>SECRET BOUND · ONE SANDBOX · ONE HOST</text>
        </g>
      );
    case 'fork':
      return (
        <g fill="none" strokeWidth="2.2">
          <path d="M 330 160 L 450 160" stroke={C.ink} />
          {[-80, -40, 0, 40, 80].map((d) => <path key={d} d={`M 450 160 C 500 160 520 ${160 + d} 620 ${160 + d}`} stroke={d === 0 ? C.ink : accent} strokeDasharray={d === 0 ? undefined : '5 5'} />)}
          <rect x="441" y="151" width="18" height="18" fill={C.ink} stroke="none" />
        </g>
      );
    case 'cold':
      return (
        <g>
          <text x="620" y="190" fontSize="92" fontWeight="700" textAnchor="end" fill={C.ink} letterSpacing="-4">0.400</text>
          <rect x="330" y="214" width="290" height="10" fill={C.ink} />
          <rect x="590" y="214" width="30" height="10" fill={accent} />
          <text x="620" y="246" fontSize="10" textAnchor="end" fill={C.ink2}>SECONDS · CREATE → RUNNING</text>
        </g>
      );
    case 'swarm':
      return (
        <g>
          <ellipse cx="475" cy="160" rx="140" ry="60" fill="none" stroke={C.ink} strokeDasharray="2 5" />
          <ellipse cx="475" cy="160" rx="90" ry="36" fill="none" stroke={C.ink} strokeDasharray="2 5" />
          <circle cx="475" cy="160" r="26" fill={C.card} stroke={C.ink} strokeWidth="2" />
          {Array.from({ length: 30 }, (_, i) => { const a = (i / 30) * Math.PI * 2, r = i % 2 ? [140, 60] : [90, 36]; const x = Math.round((475 + Math.cos(a) * r[0]) * 100) / 100, y = Math.round((160 + Math.sin(a) * r[1]) * 100) / 100; return (y > 160 || Math.abs(x - 475) > 28) ? <rect key={i} x={x - 5} y={y - 5} width="10" height="10" fill={i % 9 === 0 ? accent : C.card} stroke={C.ink} strokeWidth="1.2" /> : null; })}
        </g>
      );
    case 'billing':
      return (
        <g>
          {Array.from({ length: 61 }, (_, i) => <line key={i} x1={330 + i * 4.8} x2={330 + i * 4.8} y1={i % 10 === 0 ? 110 : 140} y2="180" stroke={i === 44 ? accent : C.ink} strokeWidth={i === 44 ? 3 : 1} />)}
          <text x="330" y="100" fontSize="10" fill={C.ink2}>0 s</text>
          <text x="618" y="100" fontSize="10" textAnchor="end" fill={C.ink2}>60 s</text>
          <text x="541" y="214" fontSize="28" fontWeight="700" textAnchor="middle" fill={C.ink}>1 s</text>
          <text x="330" y="250" fontSize="10" fill={C.ink2}>BILLED PER SECOND · EVEN A STREAM CUT SHORT</text>
        </g>
      );
    case 'terminal':
      return (
        <g>
          <rect x="330" y="70" width="290" height="170" fill={C.ink} />
          {[0, 1, 2].map((i) => <rect key={i} x={342 + i * 14} y="80" width="8" height="8" fill={i === 0 ? accent : '#555'} />)}
          <text x="344" y="122" fontSize="13" fill={C.paper}><tspan fill={accent}>$</tspan> pt sandbox ssh sbx-7f2</text>
          <text x="344" y="146" fontSize="13" fill={C.paper}>root@sbx-7f2:~# ls</text>
          <rect x="344" y="158" width="9" height="15" fill={accent} />
          <text x="344" y="226" fontSize="10" fill="#9a978f">FIRST KEYSTROKE · DELIVERED</text>
        </g>
      );
    case 'memory':
      return (
        <g>
          {[0, 1, 2, 3, 4, 5].map((i) => { const used = [70, 120, 95, 150, 60, 110][i]; return <g key={i}><rect x={340 + i * 46} y={250 - 170} width="30" height="170" fill={C.card} stroke={C.ink} strokeWidth="1.5" /><rect x={340 + i * 46} y={250 - used} width="30" height={used} fill={i === 3 ? accent : C.ink} /></g>; })}
          <line x1="330" x2="620" y1={250 - 136} y2={250 - 136} stroke={C.ink} strokeDasharray="6 4" />
          <text x="620" y={250 - 178} fontSize="10" textAnchor="end" fill={C.ink2}>- - - PROMISE LIMIT · PER POOL</text>
        </g>
      );
    case 'allowlist':
      return (
        <g>
          {[['api.openai.com', true], ['github.com', true], ['*.npmjs.org', true], ['169.254.169.254', false], ['example.org', false]].map(([h, ok], i) => (
            <g key={String(h)}>
              <rect x="350" y={72 + i * 34} width="16" height="16" fill={ok ? C.ink : C.card} stroke={C.ink} strokeWidth="1.5" />
              {!ok && <path d={`M 352 ${74 + i * 34} l 12 12 m 0 -12 l -12 12`} stroke={accent} strokeWidth="2.4" />}
              <text x="378" y={85 + i * 34} fontSize="13" fill={ok ? C.ink : C.mute}>{String(h)}</text>
            </g>
          ))}
        </g>
      );
    case 'fence':
      return (
        <g>
          {Array.from({ length: 4 }, (_, i) => (
            <g key={i}>
              <rect x={330 + i * 74} y="110" width="60" height="100" fill={C.card} stroke={C.ink} strokeWidth="2" />
              {i === 2 && Array.from({ length: 9 }, (_, k) => <line key={k} x1={330 + i * 74 + k * 8 - 10} y1="210" x2={330 + i * 74 + k * 8 + 30} y2="110" stroke={accent} strokeWidth="5" />)}
            </g>
          ))}
          <rect x={330 + 2 * 74} y="110" width="60" height="100" fill="none" stroke={C.ink} strokeWidth="2" />
          <text x="330" y="236" fontSize="10" fill={C.ink2}>HOST 3 · OLD MOUNT FENCED · NO RETRY LOOP</text>
        </g>
      );
  }
}

export function Cover({ kind, title, n, accent = C.signal, tag }: { kind: CoverKind; title: [string, string?]; n: number; accent?: string; tag: string }) {
  return (
    <svg viewBox="0 0 640 360" style={{ width: '100%', display: 'block', background: C.card }} role="img" aria-label={title.join(' ')}>
      {Array.from({ length: 16 }, (_, i) => <line key={`v${i}`} x1={i * 40} x2={i * 40} y1="0" y2="360" stroke={C.ink} strokeOpacity=".06" />)}
      {Array.from({ length: 9 }, (_, i) => <line key={`h${i}`} x1="0" x2="640" y1={i * 40} y2={i * 40} stroke={C.ink} strokeOpacity=".06" />)}
      <rect x="0" y="0" width="640" height="34" fill={C.ink} />
      <path d={markPathAt(18, 10, 14)} fill={C.paper} fillRule="evenodd" />
      <text x="42" y="22" fontSize="11" letterSpacing="3.4" fill={C.paper} className="svg-wide">PLATINUM</text>
      <text x="622" y="22" fontSize="10" letterSpacing="1.4" textAnchor="end" fill={C.paper}>FLIGHT NOTE {String(n).padStart(3, '0')} · {tag.toUpperCase()}</text>
      <rect x="0" y="34" width="10" height="326" fill={accent} />
      <Motif kind={kind} accent={accent} />
      <text x="34" y={title[1] ? 284 : 320} fontSize="31" fontWeight="500" letterSpacing="-1.2" fill={C.ink} className="svg-grotesk">{title[0]}</text>
      {title[1] && <text x="34" y="320" fontSize="31" fontWeight="500" letterSpacing="-1.2" fill={C.ink} className="svg-grotesk">{title[1]}</text>}
    </svg>
  );
}

/** A cover motif on its own, cropped to the drawing: for FIG plates. */
export function MotifSvg({ kind, accent = C.signal }: { kind: CoverKind; accent?: string }) {
  return (
    <svg viewBox="300 40 350 260" style={{ width: '100%', maxWidth: 520, maxHeight: 340, margin: '0 auto', display: 'block' }} role="img" aria-label={kind}>
      <Motif kind={kind} accent={accent} />
    </svg>
  );
}
