// Element 78 feature figures: hairline instrument diagrams in Plex Mono.
// Each one states a real product mechanism; none of them claims a number
// the product does not publish.

const F = 'var(--mono)';
const L = '#d4d4da';
const D = '#74747c';

function Frame({ children }: { children: React.ReactNode }) {
  return <svg viewBox="0 0 400 200" style={{ width: '100%', height: '100%' }} fontFamily={F}>{children}</svg>;
}

/** 0 → 400 ms: create to running, on a ruler. */
export function BootFig() {
  return (
    <Frame>
      <line x1="20" x2="380" y1="120" y2="120" stroke={L} />
      {Array.from({ length: 21 }, (_, i) => <line key={i} x1={20 + i * 18} x2={20 + i * 18} y1="120" y2={i % 5 ? 126 : 132} stroke={L} strokeWidth=".8" />)}
      {[0, 100, 200, 300, 400].map((v, i) => <text key={v} x={20 + i * 90} y="148" fill={D} fontSize="10" textAnchor="middle">{v}</text>)}
      <text x="380" y="166" fill={D} fontSize="10" textAnchor="end">ms</text>
      <rect x="20" y="86" width="360" height="22" fill="none" stroke={L} strokeWidth=".8" />
      <rect x="20" y="86" width="360" height="22" fill="var(--ember)" opacity=".85" />
      <text x="28" y="101" fill="#0c0c0d" fontSize="10">create → running</text>
      <text x="20" y="62" fill={L} fontSize="11">microVM · own kernel · own disk</text>
    </Frame>
  );
}

/** running ⇄ paused, stop / start. */
export function LifeFig() {
  const box = (x: number, y: number, t: string, on?: boolean) => (
    <g key={t}><rect x={x} y={y} width="100" height="34" fill={on ? 'var(--chartreuse)' : 'none'} stroke={L} /><text x={x + 50} y={y + 21} fill={on ? '#0c0c0d' : L} fontSize="11" textAnchor="middle">{t}</text></g>
  );
  return (
    <Frame>
      {box(40, 40, 'running', true)}{box(260, 40, 'paused')}{box(150, 130, 'stopped')}
      <path d="M140 52 H260 M260 62 H140" stroke={L} fill="none" />
      <text x="200" y="46" fill={D} fontSize="9" textAnchor="middle">pause</text><text x="200" y="76" fill={D} fontSize="9" textAnchor="middle">resume</text>
      <path d="M90 74 L170 130 M310 74 L230 130" stroke={D} fill="none" strokeDasharray="3 3" />
      <text x="200" y="186" fill={D} fontSize="9" textAnchor="middle">billed per second while running</text>
    </Frame>
  );
}

/** one tile → many identical tiles. */
export function ForkFig() {
  return (
    <Frame>
      <rect x="30" y="70" width="60" height="60" fill="none" stroke={L} />
      <text x="40" y="90" fill={L} fontSize="9">snap</text><text x="40" y="120" fill={L} fontSize="18">Pt</text>
      {Array.from({ length: 6 }, (_, i) => {
        const y = 18 + i * 28;
        return (
          <g key={i}>
            <path d={`M90 100 C 150 100 150 ${y + 11} 210 ${y + 11}`} stroke={D} fill="none" />
            <rect x="210" y={y} width="22" height="22" fill={i === 2 ? 'var(--cobalt)' : 'none'} stroke={L} />
            <text x="244" y={y + 15} fill={D} fontSize="9">fork {String(i + 1).padStart(2, '0')}</text>
          </g>
        );
      })}
      <text x="300" y="186" fill={D} fontSize="9">… n, same state</text>
    </Frame>
  );
}

/** the boundary: allowlisted host passes, a bound secret only goes to its host. */
export function EgressFig() {
  return (
    <Frame>
      <rect x="20" y="60" width="90" height="80" fill="none" stroke={L} />
      <text x="65" y="105" fill={L} fontSize="11" textAnchor="middle">sandbox</text>
      <line x1="170" x2="170" y1="20" y2="180" stroke={L} strokeDasharray="4 3" />
      <text x="176" y="30" fill={D} fontSize="9">egress</text>
      <path d="M110 80 H300" stroke={L} /><rect x="300" y="68" width="84" height="24" fill="none" stroke={L} /><text x="342" y="84" fill={L} fontSize="9" textAnchor="middle">*.allowed.dev</text>
      <path d="M110 100 H300" stroke="var(--ember)" /><rect x="300" y="88" width="84" height="24" fill="var(--ember)" /><text x="342" y="104" fill="#0c0c0d" fontSize="9" textAnchor="middle">api.secret.host</text>
      <text x="200" y="96" fill="var(--ember)" fontSize="9">+ credential</text>
      <path d="M110 122 H160" stroke={D} /><text x="164" y="126" fill={D} fontSize="12">×</text><text x="186" y="126" fill={D} fontSize="9">not on the list</text>
    </Frame>
  );
}

/** a volume mounted into three sandboxes. */
export function VolFig() {
  return (
    <Frame>
      <rect x="150" y="20" width="100" height="40" fill="none" stroke={L} /><text x="200" y="44" fill={L} fontSize="11" textAnchor="middle">volume · data</text>
      {[60, 200, 340].map((x, i) => (
        <g key={x}>
          <path d={`M200 60 V90 H${x} V120`} stroke={D} fill="none" />
          <rect x={x - 45} y="120" width="90" height="34" fill={i === 1 ? 'var(--chartreuse)' : 'none'} stroke={L} />
          <text x={x} y="141" fill={i === 1 ? '#0c0c0d' : L} fontSize="10" textAnchor="middle">/data</text>
        </g>
      ))}
      <text x="200" y="186" fill={D} fontSize="9" textAnchor="middle">commit · pull · last writer wins, per file</text>
    </Frame>
  );
}
