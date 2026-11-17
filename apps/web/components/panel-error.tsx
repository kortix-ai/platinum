'use client';

// Shared error-boundary card for the two big client SPAs (/admin, /dashboard).
//
// WHY IT EXISTS. On 2026-09-02, opening a compute unit's terminal replaced the
// entire admin panel with the browser's "This page couldn't load. Reload to try
// again, or go back." The cause was one bad constructor in TerminalModal
// (`new FitAddon.FitAddon()`, fixed alongside this) — but the REASON a modal bug
// cost the whole panel is that neither route had an error boundary. The call
// sits in a useEffect; React propagates a throwing effect to the nearest
// boundary, and with none present it unmounts the tree and the user gets a
// generic page naming nothing.
//
// Both surfaces are single ~6500/10000-line client SPAs behind one mount, so ANY
// unhandled throw anywhere takes all of it — fleet view, capacity, events,
// billing, the lot. That is a bad trade for a bug in one modal, and it is the
// same failure shape as this session's alerting work: a real but narrow fault
// presenting as something far worse and far less specific than it is.
//
// What this changes: the SPA still goes down — React has unmounted it and a
// boundary cannot resume a broken tree — but the operator now gets the error
// MESSAGE and a retry that re-mounts, instead of a dead page. `reset()` is the
// cheap path; a full reload stays as the escape hatch for genuinely corrupt
// module state.
//
// DARK IS CORRECT HERE, not an oversight. Light mode lives on
// `html.pt-boot-light`, which both SPAs REMOVE in their unmount cleanup — so by
// the time this renders the document is back to the dark default. Hardcoding the
// dark card matches what the user actually sees; reading the theme would show a
// class that is already gone.
//
// Scoped per route rather than a global-error.tsx so the landing and docs keep
// Next's own handling, and so the copy can say what the reader is looking at.

import { useEffect } from 'react';

export function PanelError({
  surface,
  error,
  reset,
}: {
  /** What the reader was using, e.g. 'admin panel' — goes in the label. */
  surface: string;
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // These surfaces are behind auth and nobody tails an operator's console, so
    // the message has to survive somewhere. console.error is the floor; the
    // digest is what ties a report back to a build.
    console.error(`[${surface}] unhandled error:`, error);
  }, [surface, error]);

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        background: '#0a0a0a',
        color: '#e8e8ec',
        fontFamily: 'JetBrains Mono, ui-monospace, Menlo, monospace',
      }}
    >
      <div style={{ maxWidth: 640, width: '100%', border: '1px solid #27272a', padding: 24 }}>
        <div
          style={{
            fontSize: 10,
            letterSpacing: '0.18em',
            textTransform: 'uppercase',
            color: '#8a8a93', // 5.8:1 on the #0a0a0a panel (#71717a was 4.1:1)
            marginBottom: 12,
          }}
        >
          {surface} · unhandled error
        </div>

        <div style={{ fontSize: 14, lineHeight: 1.6, marginBottom: 16 }}>
          Something in the interface threw and React unmounted it. Your sandboxes and the
          control plane are unaffected — this is the browser UI only.
        </div>

        {/* The actual message. Without it the reader is where the terminal bug
            left them: a dead page and nothing to search for. */}
        <pre
          style={{
            fontSize: 11,
            lineHeight: 1.5,
            color: '#fca5a5',
            background: '#000',
            border: '1px solid #27272a',
            padding: 12,
            overflowX: 'auto',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            margin: '0 0 16px',
          }}
        >
          {error?.message || 'no message'}
          {error?.digest ? `\n\ndigest: ${error.digest}` : ''}
        </pre>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            onClick={reset}
            style={{
              fontSize: 12,
              padding: '8px 14px',
              background: '#e8e8ec',
              color: '#0a0a0a',
              border: 'none',
              cursor: 'pointer',
            }}
          >
            try again
          </button>
          <button
            onClick={() => window.location.reload()}
            style={{
              fontSize: 12,
              padding: '8px 14px',
              background: 'transparent',
              color: '#a1a1aa',
              border: '1px solid #27272a',
              cursor: 'pointer',
            }}
          >
            reload the page
          </button>
        </div>
      </div>
    </div>
  );
}
