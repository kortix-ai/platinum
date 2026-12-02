'use client';

// Use cases, laid out like an expandable feature list beside one isometric scene. Left: six labels in a stack; the
// selected one is open as a card with its line. Right: all six voxel pieces
// stand on one isometric lattice; the selected piece is lit and floats, the rest wait dimmed, and a piece can be
// picked directly. Nothing changes on its own or on hover: only a click or a key selects, so the stack
// never moves under the pointer.

import { useState } from 'react';
import { PlusCircle } from '@phosphor-icons/react';
import { UseCaseArt, type UseCaseArtKind } from './feature-art';

const CASES: { t: string; d: string; a: UseCaseArtKind }[] = [
  { t: 'Coding agents', a: 'agent', d: 'Build your agent cloud around any harness: Codex, Claude Code, OpenCode, Pi.' },
  { t: 'Code interpreter', a: 'exec', d: 'Run untrusted, AI-generated code. Stream the output. Delete the sandbox.' },
  { t: 'AI evaluations', a: 'evals', d: 'Fork one snapshot into hundreds of identical parallel runs, each with reproducible state.' },
  { t: 'Data analysis', a: 'data', d: 'Point an agent at your data. Explore, compute, and chart in isolation.' },
  { t: 'Deep research agents', a: 'research', d: 'Long-running research over big inputs. Pause it, resume it, keep digging.' },
  { t: 'Vibe coding', a: 'preview', d: 'The runtime for AI-generated apps. Any language, any framework. Expose a port, share the URL.' },
];

/** Where each piece stands on the lattice, as [column, row] of a 3 x 2 isometric grid. */
const SPOT: [number, number][] = [[0, 0], [1, 0], [2, 0], [0, 1], [1, 1], [2, 1]];

export default function UseCaseTabs() {
  const [on, setOn] = useState(0);
  return (
    <div className="pl-ux">
      <div className="pl-ux-side">
        <ol className="pl-ux-list">
          {CASES.map((c, i) => (
            <li key={c.t}>
              {i === on ? (
                <p className="pl-ux-card" aria-current="true"><strong>{c.t}.</strong> {c.d}</p>
              ) : (
                <button type="button" className="pl-ux-pill" onClick={() => setOn(i)}>
                  <PlusCircle size={16} aria-hidden />{c.t}
                </button>
              )}
            </li>
          ))}
        </ol>
      </div>
      <div className="pl-ux-scene">
        {CASES.map((c, i) => {
          const [col, row] = SPOT[i];
          return (
            <button
              key={c.t}
              type="button"
              className="pl-ux-piece pt-fcard-art"
              data-on={i === on || undefined}
              aria-label={c.t}
              aria-pressed={i === on}
              onClick={() => setOn(i)}
              style={{ left: `${50 + (col - row - 0.5) * 25}%`, top: `${50 + (col + row - 1.5) * 20}%`, zIndex: col + row }}
            >
              <UseCaseArt kind={c.a} />
            </button>
          );
        })}
      </div>
    </div>
  );
}
