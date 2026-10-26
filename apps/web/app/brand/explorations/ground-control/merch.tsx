'use client';

// The Ground Control mini-drop: three garments with their flat prints and
// simple SVG mockups. Ecru cotton with ink prints is the hero colourway
// (paper, worn); washed black carries paper ink + one signal.

import { C, ComputeUnit, Patch, Wordmark } from './art';

const ECRU = '#e6e0d1';
const BLACK = '#1f1f1e';

function Shade({ id }: { id: string }) {
  return (
    <defs>
      <linearGradient id={id} x1="0" x2="1" y1="0" y2="1">
        <stop offset="0" stopColor="#fff" stopOpacity=".10" />
        <stop offset=".55" stopColor="#000" stopOpacity="0" />
        <stop offset="1" stopColor="#000" stopOpacity=".18" />
      </linearGradient>
    </defs>
  );
}

const TEE = 'M120 40 L163 26 Q200 56 237 26 L280 40 L372 92 L338 168 L300 148 L302 428 L98 428 L100 148 L62 168 L28 92 Z';
const HOODIE = 'M132 74 Q138 12 200 10 Q262 12 268 74 L304 86 L366 146 L384 404 L332 410 L318 190 L314 436 L86 436 L82 190 L68 410 L16 404 L34 146 L96 86 Z';

function Garment({ path, fill, print, box, label, hood }: { path: string; fill: string; print: React.ReactNode; box: [number, number, number, number]; label: string; hood?: boolean }) {
  const id = label.replace(/\W/g, '');
  return (
    <svg viewBox="0 0 400 450" style={{ width: '100%', display: 'block' }} role="img" aria-label={label}>
      <Shade id={id} />
      <path d={path} fill={fill} />
      {hood && <path d="M140 80 Q200 118 260 80" fill="none" stroke="#00000033" strokeWidth="3" />}
      <path d={path} fill={`url(#${id})`} />
      <path d={path} fill="none" stroke="#00000040" strokeWidth="1.5" />
      <path d="M163 26 Q200 56 237 26" fill="none" stroke="#0000002a" strokeWidth="5" />
      <foreignObject x={box[0]} y={box[1]} width={box[2]} height={box[3]}>
        <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', opacity: 0.94 }}>{print}</div>
      </foreignObject>
    </svg>
  );
}

function Cap() {
  return (
    <svg viewBox="0 0 400 300" style={{ width: '100%', display: 'block' }} role="img" aria-label="Program cap">
      <path d="M78 214 Q76 74 200 66 Q324 74 322 214 Z" fill={C.ink} />
      <path d="M200 66 L200 214 M140 78 Q120 140 126 214 M260 78 Q280 140 274 214" stroke="#ffffff1a" strokeWidth="2" fill="none" />
      <path d="M50 214 Q200 282 350 214 Q200 246 50 214 Z" fill="#161615" />
      <circle cx="200" cy="64" r="7" fill="#161615" />
      <foreignObject x="150" y="104" width="100" height="100"><div style={{ display: 'grid', placeItems: 'center' }}><Patch size={96} /></div></foreignObject>
    </svg>
  );
}

/** Flat print: the flight manual back print (washed black tee). */
export function ManualPrint() {
  return (
    <div style={{ width: '100%', aspectRatio: '1 / 1.25', padding: '8%', color: C.paper, display: 'flex', flexDirection: 'column', gap: '6%' }}>
      <div className="wide" style={{ fontSize: 'clamp(7px, 1.1vw, 13px)', letterSpacing: '0.34em', textAlign: 'center' }}>PLATINUM</div>
      <div style={{ flex: 1, display: 'grid', placeItems: 'center' }}><Patch size={170} /></div>
      <div style={{ display: 'grid', gap: 4 }}>
        {['01 CREATE   T+0.000', '02 RUNNING  T+0.400', '03 SNAPSHOT', '04 FORK ×100'].map((l, i) => (
          <div key={l} className="mono" style={{ fontSize: 'clamp(5px, 0.8vw, 10px)', display: 'flex', justifyContent: 'space-between', borderTop: `1px solid ${C.paper}44`, paddingTop: 3 }}>
            <span style={{ whiteSpace: 'pre' }}>{l}</span><span style={{ color: i === 1 ? C.signal : C.paper }}>{i < 2 ? 'GO' : '—'}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Flat print: the compute-unit elevation (ecru hoodie, ink). */
export function ElevationPrint() {
  return (
    <div style={{ width: '100%', display: 'grid', gap: 8, color: C.ink }}>
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span className="mono" style={{ fontSize: 'clamp(5px, .7vw, 9px)' }}>PCU-1 · FRONT ELEVATION</span>
        <span className="mono" style={{ fontSize: 'clamp(5px, .7vw, 9px)' }}>SHEET 01 / 01</span>
      </div>
      <ComputeUnit />
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: `1.5px solid ${C.ink}`, paddingTop: 6 }}>
        <Wordmark size={7} />
        <span className="mono" style={{ fontSize: 'clamp(5px, .7vw, 9px)' }}>ONE AGENT · ONE BOX</span>
      </div>
    </div>
  );
}

const DROP = [
  { name: 'Flight Manual Tee', price: '$48', note: 'Washed black, 260 gsm. Back: the patch over the launch sequence. Paper ink, one signal GO.', mock: <Garment path={TEE} fill={BLACK} box={[128, 110, 144, 186]} label="Flight Manual Tee, back" print={<ManualPrint />} />, flat: <div style={{ background: BLACK }}><ManualPrint /></div> },
  { name: 'Elevation Hoodie', price: '$110', note: 'Ecru loopback, 480 gsm. Back: the compute unit as a technical drawing, printed in ink.', mock: <Garment path={HOODIE} fill={ECRU} box={[100, 150, 200, 150]} label="Elevation Hoodie, back" hood print={<ElevationPrint />} />, flat: <div style={{ background: ECRU, padding: '10%' }}><ElevationPrint /></div> },
  { name: 'Program Cap', price: '$36', note: 'Black six-panel. Front: the embroidered sandbox-program patch.', mock: <Cap />, flat: <div style={{ background: C.paper, padding: '12%', display: 'grid', placeItems: 'center' }}><Patch size={220} /></div> },
];

export function MerchDrop() {
  return (
    <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))' }}>
      {DROP.map((d, i) => (
        <article key={d.name}>
          <div style={{ background: C.paper, padding: '6% 10%', aspectRatio: '1 / 1', display: 'grid', placeItems: 'center' }}><div style={{ width: '100%' }}>{d.mock}</div></div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', borderTop: `1px solid ${C.ink}52` }}>
            <div style={{ padding: 14, borderRight: `1px solid ${C.ink}52` }}>
              <div className="k k-mute" style={{ fontSize: 10, marginBottom: 8 }}>Flat print</div>
              {d.flat}
            </div>
            <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="k k-mute" style={{ fontSize: 10 }}>Drop 01 · No. {String(i + 1).padStart(2, '0')}</div>
              <div style={{ fontSize: 18, fontWeight: 500, letterSpacing: '-0.02em' }}>{d.name}</div>
              <div className="mono" style={{ fontSize: 13 }}>{d.price}</div>
              <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: C.ink2 }}>{d.note}</p>
            </div>
          </div>
        </article>
      ))}
    </div>
  );
}
