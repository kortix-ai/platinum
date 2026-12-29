// One still of the home page's 3D blocks: a piece on its own (the product rows, the Vision cards) or a product picture
// at its `still` moment. Drawn by the page's own engine. build-landing-art.mjs opens this at ?id= and reads the canvas
// once window.__ready is set; nothing in the app imports it.
import { mountStage, type Build } from '../../app/_landing_classic/art/engine';
import * as M from '../../app/_landing_classic/art/models';
import { SCENES } from '../../app/_landing_classic/art/scenes';
import { BEATS, STAGES, type ArtId } from '../../app/_landing_classic/art/timeline';
import type { FigureId } from '../../app/_landing_classic/art/figure';

/** Each figure: its canvas in picture units (smaller = closer) and what stands on it. */
const FIGURES: Record<FigureId, { size: [number, number]; build: Build }> = {
  sandboxes: { size: [160, 160], build: (s) => { s.piece(M.computer(), [78, 122]); s.piece(M.code(0), [78, 122]); return () => {}; } },
  volumes: { size: [150, 150], build: (s) => { for (let n = 0; n < 3; n++) s.piece(M.disk(), [75, 110], 0.8).position.y = n * 6; return () => {}; } },
  browsers: {
    size: [116, 116],
    build: (s) => { s.piece(M.agent(), [58, 78]); const e = s.piece(M.eyes(), [58, 78]); e.position.y = 5.1; e.position.z += 4.7; return () => {}; },
  },
  runners: { size: [150, 150], build: (s) => { s.piece(M.crate(), [75, 96]); s.piece(M.bar(), [75, 96]); return () => {}; } },
  'ai-gateway': { size: [196, 196], build: (s) => { s.piece(M.posts(), [98, 158]); s.piece(M.beam(), [98, 158]).position.y = 19; return () => {}; } },
  // Vision: your machines or ours, one kernel each, one door for every client
  machines: { size: [250, 150], build: (s) => { s.piece(M.machines(), [120, 108]); return () => {}; } },
  isolated: { size: [265, 159], build: (s) => { s.piece(M.computer(), [126, 122]); s.piece(M.code(0), [126, 122]); return () => {}; } },
  surfaces: { size: [310, 186], build: (s) => { s.piece(M.posts(), [150, 152]); s.piece(M.beam(), [150, 152]).position.y = 19; return () => {}; } },
};

const [kind, id] = new URLSearchParams(location.search).get('id')!.split('/');
const canvas = document.querySelector('canvas')!;
const show = (width: number, height: number) => { canvas.style.width = `${width}px`; canvas.style.height = `${height}px`; };
if (kind === 'figure') {
  const f = FIGURES[id as FigureId], row = f.size[0] === f.size[1];
  show(row ? 44 : 300, row ? 44 : 180);
  mountStage(canvas, f.size, f.build).draw(0, 0);
} else {
  const a = id as ArtId, { size, origin } = STAGES[a];
  show(...size);
  mountStage(canvas, size, SCENES[a], origin).draw(BEATS[a].still, 0);
}
// the engine draws again when a model's logo has loaded
addEventListener('load', () => setTimeout(() => { (window as unknown as { __ready: boolean }).__ready = true; }, 1000));
