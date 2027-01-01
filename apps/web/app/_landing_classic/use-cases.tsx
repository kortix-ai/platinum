// USE CASES — what people actually run on Platinum. Honest cases only
// (no computer-use / RL theater we don't ship). Horizontal specimen cards:
// voxel illustration left, title + one terse measured line right — a
// deliberately different silhouette from the square FEATURES grid. Static,
// pure CSS hover, same tonal system as the voxel art.

import { UseCaseArt, type UseCaseArtKind } from './feature-art';

const CASES: { t: string; d: string; a: UseCaseArtKind }[] = [
  { t: 'Coding agents',        a: 'agent',    d: 'Build your agent cloud around any harness: Codex, Claude Code, OpenCode, Pi. Ready to scale.' },
  { t: 'Code interpreter',     a: 'exec',     d: 'Run untrusted, AI-generated code. Stream the output. Throw the box away.' },
  { t: 'AI evaluations',       a: 'evals',    d: 'Fork one snapshot into hundreds of identical parallel runs, each with reproducible state.' },
  { t: 'Data analysis',        a: 'data',     d: 'Point an agent at your data. Explore, compute, and chart in isolation.' },
  { t: 'Deep research agents', a: 'research', d: 'Long-running research over big inputs. Pause it, resume it, keep digging.' },
  { t: 'Vibe coding',          a: 'preview',  d: 'The runtime for AI-generated apps. Any language, any framework. Expose a port, share the URL.' },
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
