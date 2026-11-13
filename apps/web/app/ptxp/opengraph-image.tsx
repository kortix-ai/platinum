import { ImageResponse } from 'next/og';
import { INKS, Layer, field, inkOf, pixels, scaleMark, type Band } from './_public/field';

// The /ptxp share card (1200×630): the CLI's brand field, still, with the
// mark at scale 3; glyphs drawn as square pixels (next/og's default font
// has no box drawing), then the line and the command. Self-contained.

export const alt = 'PTXP, the Platinum Experience: your whole dev machine, in the cloud';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

const BG = '#0a0a0c';
const CELL = 6; // px per column; a row is two cells tall

export default function OgImage() {
  const W = 200;
  const band: Band = { h: 32, indent: 13, top: 12, mark: scaleMark(3) };
  const frame = 40;
  const fr = field(frame, W, band, true);
  const dots: { x: number; y: number; c: string; s: number }[] = [];
  const px: { x: number; y: number; c: string }[] = [];
  for (let y = 0; y < band.h; y++) {
    for (let x = 0; x < W; x++) {
      const ink = inkOf(fr, x, y, frame, band, INKS.dark, false);
      if (!ink) continue;
      const k = y * W + x;
      if (fr.layer[k] === Layer.Mark) {
        const [a, b] = pixels(fr.ch[k]);
        if (a) px.push({ x, y: y * 2, c: ink });
        if (b) px.push({ x, y: y * 2 + 1, c: ink });
        continue;
      }
      const ch = fr.ch[k];
      dots.push({ x, y, c: ink, s: ch === '•' ? 3 : ch === '─' || ch === '━' ? 0 : 2 });
    }
  }

  return new ImageResponse(
    (
      <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', background: BG, color: '#f4f4f7', fontFamily: 'monospace' }}>
        <div style={{ display: 'flex', position: 'relative', width: 1200, height: band.h * CELL * 2 }}>
          {dots.map((d, i) => (
            <div
              key={`d${i}`}
              style={{
                position: 'absolute',
                left: d.x * CELL + (d.s ? (CELL - d.s) / 2 : 0),
                top: d.y * CELL * 2 + (CELL * 2 - (d.s || 1)) / 2,
                width: d.s || CELL,
                height: d.s || 1,
                background: d.c,
              }}
            />
          ))}
          {px.map((p, i) => (
            <div
              key={`p${i}`}
              style={{
                position: 'absolute',
                left: p.x * CELL,
                top: p.y * CELL,
                width: CELL,
                height: CELL,
                background: p.c,
              }}
            />
          ))}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', padding: '0 78px 66px', marginTop: 'auto' }}>
          <div style={{ display: 'flex', fontSize: 50, letterSpacing: '-1.5px', lineHeight: 1.1 }}>Your whole dev machine, in the cloud.</div>
          <div style={{ display: 'flex', marginTop: 18, fontSize: 24, color: '#9a9aa1', letterSpacing: '1px' }}>
            {'curl -fsSL https://www.platinum.dev/ptxp/install.sh | sh'}
          </div>
        </div>
      </div>
    ),
    size,
  );
}
