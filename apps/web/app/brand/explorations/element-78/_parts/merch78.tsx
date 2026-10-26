'use client';

// Element 78 mini-drop: four products, each shown as the flat print and a
// simple garment mockup. Prints are composed in the DOM over the plates so
// they share fonts and accents with the rest of the board.

import { ingot, powder, spectrum, tray } from '../gen78';
import { CHART, COBALT, EMBER, Hallmark, Plate, Tile } from './ui78';

const TEE = 'M30 8 L44 2 Q60 10 76 2 L90 8 L118 26 L106 46 L94 40 L94 128 L26 128 L26 40 L14 46 L2 26 Z';
const HOODIE = 'M32 14 Q36 0 60 0 Q84 0 88 14 L116 30 L118 120 L104 122 L98 54 L96 130 L24 130 L22 54 L16 122 L2 120 L4 30 Z';

function Garment({ path, color = '#1a1a1c', children, printBox }: { path: string; color?: string; children: React.ReactNode; printBox: [number, number, number, number] }) {
  const [x, y, w, h] = printBox;
  return (
    <div style={{ position: 'relative', width: '100%', aspectRatio: '120 / 132' }}>
      <svg viewBox="0 0 120 132" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} aria-hidden>
        <defs>
          <linearGradient id="fold" x1="0" x2="1">
            <stop offset="0" stopColor="#000" stopOpacity=".35" /><stop offset=".5" stopColor="#fff" stopOpacity=".04" /><stop offset="1" stopColor="#000" stopOpacity=".35" />
          </linearGradient>
        </defs>
        <path d={path} fill={color} />
        <path d={path} fill="url(#fold)" />
        <path d={path} fill="none" stroke="#2c2c30" strokeWidth=".6" />
      </svg>
      <div style={{ position: 'absolute', left: `${(x / 120) * 100}%`, top: `${(y / 132) * 100}%`, width: `${(w / 120) * 100}%`, height: `${(h / 132) * 100}%`, mixBlendMode: 'screen', opacity: 0.94 }}>
        {children}
      </div>
    </div>
  );
}

function HallmarkPrint() {
  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', gap: '6%', background: '#0c0c0d' }}>
      <div style={{ position: 'relative', flex: 1 }}><Plate draw={powder} accent={EMBER} seed={12} h="100%" /></div>
      <div style={{ display: 'flex', justifyContent: 'center', color: '#fff' }}><Hallmark size={13} /></div>
    </div>
  );
}

function AssayPrint() {
  return (
    <div className="stock" style={{ width: '100%', height: '100%', padding: '7%', display: 'flex', flexDirection: 'column', gap: '5%' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between' }}><span className="lbl" style={{ fontSize: 7 }}>Assay</span><span className="lbl" style={{ fontSize: 7 }}>PT-78/000</span></div>
      <div style={{ display: 'flex', gap: '6%', alignItems: 'flex-end' }}>
        <Tile size={54} stock accent={COBALT} />
        <div className="mono" style={{ fontSize: 7, lineHeight: 1.5, letterSpacing: '0.04em' }}>SANDBOX GRADE<br />ISOLATION: MICROVM<br />BOOT: 400 MS</div>
      </div>
      <div style={{ position: 'relative', flex: 1 }}><Plate draw={spectrum} accent={COBALT} seed={4} h="100%" /></div>
    </div>
  );
}

function TrayPrint() {
  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', background: '#0c0c0d' }}>
      <div style={{ position: 'relative', flex: 1 }}><Plate draw={tray} accent={CHART} seed={33} h="100%" /></div>
      <div className="wide" style={{ textAlign: 'center', color: '#fff', fontSize: 11, letterSpacing: '0.1em', padding: '4% 0 2%' }}>ONE AGENT, ONE WELL</div>
    </div>
  );
}

function IngotPrint() {
  return (
    <div style={{ width: '100%', height: '100%', position: 'relative', background: '#0c0c0d' }}><Plate draw={ingot} accent={CHART} seed={5} h="100%" /></div>
  );
}

const DROP = [
  { name: 'Hallmark Tee', price: '$48', note: 'Washed black. Back: powder-ring print, ember (111) ring, hallmark set below. Front: hallmark at the chest.', print: <HallmarkPrint />, garment: TEE, box: [36, 22, 48, 62] as [number, number, number, number], ratio: '48 / 62' },
  { name: 'Assay Hoodie', price: '$110', note: 'Heavyweight black. Back: a full assay label printed in label-stock cream, cobalt spectrum band.', print: <AssayPrint />, garment: HOODIE, box: [34, 26, 52, 64] as [number, number, number, number], ratio: '52 / 64' },
  { name: 'Sample Tray Tee', price: '$48', note: 'Back: the fleet as a 5 × 8 well plate; chartreuse wells are running sandboxes.', print: <TrayPrint />, garment: TEE, box: [34, 24, 52, 52] as [number, number, number, number], ratio: '52 / 52' },
  { name: 'Ingot Tee', price: '$48', note: 'Back: the hallmarked bar, photographic-metal print with the four stamps.', print: <IngotPrint />, garment: TEE, box: [32, 30, 56, 34] as [number, number, number, number], ratio: '56 / 34' },
];

export default function Merch() {
  return (
    <div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 290px), 1fr))' }}>
        {DROP.map((d) => (
          <div key={d.name} style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ background: '#e6e3da', padding: '10% 12%' }}>
              <Garment path={d.garment} printBox={d.box}>{d.print}</Garment>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '84px 1fr', gap: 14, padding: 16, borderTop: '1px solid var(--hair)', alignItems: 'start' }}>
              <div style={{ aspectRatio: d.ratio, border: '1px solid var(--hair-2)', overflow: 'hidden' }}>{d.print}</div>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ fontSize: 15, color: '#fff' }}>{d.name}</span><span className="mono" style={{ fontSize: 12, color: 'var(--dim)' }}>{d.price}</span></div>
                <p style={{ margin: '6px 0 0', fontSize: 12.5, lineHeight: 1.5, color: 'var(--dim)' }}>{d.note}</p>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
