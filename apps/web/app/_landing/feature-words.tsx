// Feature grid — the FEATURES section as a hairline specimen grid:
// index, solid voxel illustration (dashboard empty-state language), word,
// one terse line. Sixth cell is the periodic-table hallmark. Pure CSS
// hover, no client state, no motion.

import FeatureArt, { HallmarkArt, type FeatureArtKind } from './feature-art';

const CARDS: { w: string; d: string; a: FeatureArtKind }[] = [
  { w: 'Isolate', a: 'isolate', d: 'Every sandbox is a microVM. Own kernel, own disk, own network.' },
  { w: 'Pause',   a: 'pause',   d: 'Suspend to disk mid-process. Resume in seconds, fastest while its state is still on its host.' },
  { w: 'Fork',    a: 'fork',    d: 'Snapshot a running sandbox. Fork copies on demand.' },
  { w: 'Boot',    a: 'migrate', d: 'Running in 0.6 s (p50, production). From create call to running code.' },
  { w: 'Scale',   a: 'scale',   d: 'Thousands of concurrent sandboxes. Capacity-aware placement.' },
];

export default function FeatureWords() {
  return (
    <div className="pt-fgrid grid grid-cols-2 md:grid-cols-3">
      {CARDS.map((c, i) => (
        <div key={c.w} className="pt-fcard pt-frame-r pt-frame-b">
          <div className="pt-fcard-idx">{String(i + 1).padStart(2, '0')}</div>
          <div className="pt-fcard-art">
            <FeatureArt kind={c.a} />
          </div>
          <div className="pt-fcard-word">{c.w}</div>
          <div className="pt-fcard-desc">{c.d}</div>
        </div>
      ))}
      {/* hallmark — platinum, element 78, stamped on an ingot */}
      <div className="pt-fcard pt-fcard-hallmark pt-frame-r pt-frame-b" aria-hidden>
        <div className="pt-fcard-art">
          <HallmarkArt />
        </div>
      </div>
    </div>
  );
}
