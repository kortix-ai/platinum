// USE CASES — what people actually run on Platinum. Four honest cases only
// (no computer-use / RL theater we don't ship). Horizontal specimen cards:
// voxel illustration left, title + one terse measured line right — a
// deliberately different silhouette from the square FEATURES grid. Static,
// pure CSS hover, same tonal system as the voxel art.

import { UseCaseArt, type UseCaseArtKind } from './feature-art';

const CASES: { t: string; d: string; a: UseCaseArtKind }[] = [
  { t: 'Coding agents',  a: 'agent',   d: 'Your agent gets a real computer. Disposable, isolated, fast.' },
  { t: 'Code execution', a: 'exec',    d: 'Run untrusted code. Stream the output. Throw the box away.' },
  { t: 'Evals at scale', a: 'evals',   d: 'Fork one snapshot into identical parallel runs.' },
  { t: 'Live previews',  a: 'preview', d: 'Expose a port. Share the URL.' },
];

export default function UseCases() {
  return (
    <div className="pt-ugrid grid sm:grid-cols-2">
      {CASES.map((c) => (
        <div key={c.t} className="pt-ucard pt-frame-r pt-frame-b">
          <div className="pt-ucard-art pt-fcard-art">
            <UseCaseArt kind={c.a} />
          </div>
          <div className="pt-ucard-body">
            <div className="pt-ucard-title">{c.t}</div>
            <div className="pt-ucard-desc">{c.d}</div>
          </div>
        </div>
      ))}
    </div>
  );
}
