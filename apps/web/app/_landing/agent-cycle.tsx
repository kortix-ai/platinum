'use client';

import { useEffect, useState } from 'react';

// The coding agents named in the hero line, one at a time. Marks: CompanyOS
// packages/ui/src/internal/icons (Claude, Codex, Cursor); OpenCode from its own brand file, Pi is the pi.dev press-kit white mark (pi-mark-white.svg).
// All live in public/landing/agents.
const AGENTS = [
  { name: 'Claude', src: '/landing/agents/claude.svg' },
  { name: 'Codex', src: '/landing/agents/codex.svg' },
  { name: 'Cursor', src: '/landing/agents/cursor.svg' },
  { name: 'OpenCode', src: '/landing/agents/opencode.svg', pad: '0.04em' },
  { name: 'Pi', src: '/landing/agents/pi.svg' },
] as const;

const HOLD_MS = 4000;

/** One tile in the h1 that swaps its mark every 4 s: the old one rises out, the next rises in. */
export default function AgentCycle() {
  const [i, setI] = useState(0);

  useEffect(() => {
    // pause while the tab is hidden, so a returning visitor doesn't see a burst of swaps
    let t: ReturnType<typeof setInterval> | undefined;
    const start = () => { t = setInterval(() => setI((n) => (n + 1) % AGENTS.length), HOLD_MS); };
    const stop = () => clearInterval(t);
    const onVis = () => (document.hidden ? stop() : start());
    start();
    document.addEventListener('visibilitychange', onVis);
    return () => { stop(); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  const prev = (i - 1 + AGENTS.length) % AGENTS.length;
  return (
    <span className="pl-agent" aria-hidden title={AGENTS[i].name}>
      {AGENTS.map((a, n) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={a.name}
          src={a.src}
          alt=""
          width={64}
          height={64}
          decoding="async"
          data-state={n === i ? 'on' : n === prev ? 'out' : undefined}
          style={'pad' in a ? { padding: a.pad } : undefined}
        />
      ))}
    </span>
  );
}
