// Hairline FIG. diagrams for the homepage concept. Pure SVG, platinum on ink,
// one accent through `var(--accent)`. Every label is a real `pt` command.

const S = { stroke: 'currentColor', fill: 'none', strokeWidth: 1, vectorEffect: 'non-scaling-stroke' } as const;
const T = { fill: 'currentColor', fontFamily: 'var(--mono)', fontSize: 10, letterSpacing: '0.06em' } as const;
const A = 'var(--accent)';

/** FIG. 1 — a boot histogram on a 0–1000 ms axis, the 400 ms line in accent. */
export function BootFig() {
  const bars = [2, 5, 11, 22, 34, 28, 17, 9, 5, 3, 2, 1];
  return (
    <svg viewBox="0 0 420 220" style={{ width: '100%', height: '100%', color: 'var(--dim)' }}>
      <text x="20" y="22" {...T}>COLD START, SCHEMATIC</text>
      <text x="400" y="22" {...T} textAnchor="end" style={{ ...T, fill: A }}>P50 · 400 MS</text>
      <line x1="20" y1="180" x2="400" y2="180" {...S} />
      {Array.from({ length: 11 }, (_, i) => (
        <g key={i}>
          <line x1={20 + i * 38} y1="180" x2={20 + i * 38} y2={i % 5 === 0 ? 188 : 184} {...S} />
          {i % 5 === 0 && <text x={20 + i * 38} y="202" {...T} textAnchor="middle">{i * 100}</text>}
        </g>
      ))}
      {bars.map((b, i) => (
        <rect key={i} x={98 + i * 14} y={180 - b * 3.6} width="10" height={b * 3.6}
          fill={i === 4 ? A : 'currentColor'} opacity={i === 4 ? 1 : 0.55} />
      ))}
      <line x1="172" y1="40" x2="172" y2="180" stroke={A} strokeDasharray="2 3" />
      <text x="400" y="202" {...T} textAnchor="end">MS</text>
    </svg>
  );
}

/** FIG. 2 — the lifecycle diamond: create → exec → pause → resume. */
export function LifecycleFig() {
  const n = [
    { x: 210, y: 46, k: 'CREATE', c: 'pt sandbox create' },
    { x: 330, y: 120, k: 'EXEC', c: 'pt sandbox exec' },
    { x: 210, y: 194, k: 'PAUSE', c: 'pt sandbox pause' },
    { x: 90, y: 120, k: 'RESUME', c: 'pt sandbox resume' },
  ];
  return (
    <svg viewBox="0 0 420 240" style={{ width: '100%', height: '100%', color: 'var(--dim)' }}>
      <circle cx="210" cy="120" r="96" {...S} opacity="0.25" />
      <path d="M210 46 L330 120 L210 194 L90 120 Z" {...S} style={{ color: 'var(--fg)' }} />
      <path d="M202 112 L218 128 M218 112 L202 128" {...S} />
      {n.map((p) => (
        <g key={p.k}>
          <rect x={p.x - 5} y={p.y - 5} width="10" height="10" fill="var(--ink)" stroke="currentColor" style={{ color: p.k === 'EXEC' ? A : 'var(--fg)' }} />
          <text x={p.x} y={p.y + (p.y < 120 ? -26 : p.y > 120 ? 24 : -14)} {...T} textAnchor="middle" style={{ ...T, fill: 'var(--fg)' }}>{p.k}</text>
          <text x={p.x} y={p.y + (p.y < 120 ? -13 : p.y > 120 ? 37 : 22)} {...T} textAnchor="middle" style={{ ...T, fill: p.k === 'EXEC' ? A : 'var(--mute)' }}>
            <tspan style={{ fill: 'var(--phosphor)' }}>$ </tspan>{p.c}
          </text>
        </g>
      ))}
    </svg>
  );
}

/** FIG. 3 — one snapshot forked into identical runs. */
export function ForkFig() {
  const leaves = Array.from({ length: 9 }, (_, i) => 40 + i * 42.5);
  return (
    <svg viewBox="0 0 420 220" style={{ width: '100%', height: '100%', color: 'var(--dim)' }}>
      <rect x="170" y="24" width="80" height="26" {...S} style={{ color: 'var(--fg)' }} />
      <text x="210" y="41" {...T} textAnchor="middle" style={{ ...T, fill: 'var(--fg)' }}>SNAPSHOT</text>
      <line x1="210" y1="50" x2="210" y2="86" {...S} />
      <line x1={leaves[0]} y1="86" x2={leaves[8]} y2="86" {...S} />
      {leaves.map((x, i) => (
        <g key={i}>
          <line x1={x} y1="86" x2={x} y2="130" {...S} />
          <rect x={x - 12} y="130" width="24" height="24" fill={i === 6 ? A : 'none'} stroke={i === 6 ? A : 'currentColor'} />
          <line x1={x} y1="154" x2={x} y2={160 + ((i * 37) % 30)} {...S} opacity="0.5" />
        </g>
      ))}
      <text x="20" y="200" {...T}><tspan style={{ fill: 'var(--phosphor)' }}>$ </tspan>pt sandbox fork &lt;id&gt;</text>
      <text x="400" y="200" {...T} textAnchor="end">× N, REPRODUCIBLE STATE</text>
    </svg>
  );
}

/** FIG. 4 — egress: the sandbox, the boundary, the allowlist, the secret's host. */
export function EgressFig() {
  return (
    <svg viewBox="0 0 420 220" style={{ width: '100%', height: '100%', color: 'var(--dim)' }}>
      <rect x="24" y="70" width="104" height="80" {...S} style={{ color: 'var(--fg)' }} />
      <rect x="68" y="102" width="16" height="16" fill="var(--fg)" />
      <rect x="74" y="108" width="4" height="4" fill="var(--ink)" />
      <text x="76" y="166" {...T} textAnchor="middle">SANDBOX</text>
      <line x1="196" y1="30" x2="196" y2="190" {...S} strokeDasharray="3 3" style={{ color: 'var(--fg)' }} />
      <text x="196" y="22" {...T} textAnchor="middle" style={{ ...T, fill: 'var(--fg)' }}>EGRESS</text>
      <line x1="128" y1="96" x2="196" y2="96" {...S} />
      <line x1="128" y1="124" x2="196" y2="124" {...S} />
      <line x1="196" y1="64" x2="300" y2="64" stroke={A} />
      <line x1="196" y1="110" x2="300" y2="110" {...S} />
      <line x1="196" y1="156" x2="232" y2="156" {...S} />
      <path d="M236 150 L248 162 M248 150 L236 162" {...S} />
      <rect x="300" y="52" width="96" height="24" stroke={A} fill="none" />
      <text x="348" y="68" {...T} textAnchor="middle" style={{ ...T, fill: A }}>api.secret.host</text>
      <rect x="300" y="98" width="96" height="24" {...S} />
      <text x="348" y="114" {...T} textAnchor="middle">*.allowed.dev</text>
      <text x="256" y="160" {...T}>DENIED</text>
      <text x="208" y="56" {...T} style={{ ...T, fill: A }}>+ CREDENTIAL</text>
      <text x="24" y="206" {...T}><tspan style={{ fill: 'var(--phosphor)' }}>$ </tspan>pt sandbox egress &lt;id&gt; --mode allow</text>
    </svg>
  );
}

/** Volumes: one volume, many mounts, commit / pull. */
export function VolumeFig() {
  const xs = [70, 210, 350];
  return (
    <svg viewBox="0 0 420 200" style={{ width: '100%', height: '100%', color: 'var(--dim)' }}>
      <rect x="150" y="20" width="120" height="34" {...S} style={{ color: 'var(--fg)' }} />
      <text x="210" y="41" {...T} textAnchor="middle" style={{ ...T, fill: 'var(--fg)' }}>VOLUME · data</text>
      {xs.map((x, i) => (
        <g key={x}>
          <path d={`M210 54 L210 80 L${x} 80 L${x} 120`} {...S} />
          <rect x={x - 40} y="120" width="80" height="40" {...S} style={{ color: i === 1 ? 'var(--accent)' : 'currentColor' }} />
          <text x={x} y="144" {...T} textAnchor="middle">{['/data', '/mnt/a', '/srv'][i]}</text>
        </g>
      ))}
      <text x="20" y="190" {...T}>COMMIT ↑   PULL ↓   LAST WRITER WINS, PER FILE</text>
    </svg>
  );
}
