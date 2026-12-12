'use client';

// Tabbed install snippet — CLI / TypeScript / Python / MCP. Display code is
// Shiki-highlighted server-side (see highlight.ts + snippets.ts) and arrives
// pre-rendered via the `html` prop — this component only swaps tabs. The copy
// button copies each tab's BOOTSTRAP payload, not the on-screen showcase text:
// cli/ts/py → their one install command, mcp → the raw JSON config. Display
// code stays verbatim from docs/cli.md.

import { useEffect, useRef, useState } from 'react';
import type { Tab } from './snippets';
import { COPY } from './snippets';

// Language marks, drawn in currentColor; landing.css sets that to the violet accent on every tab, active or idle,
// so the marks read as one set in both themes. 13px, sharp, no brand colors.
const ICONS: Partial<Record<Tab, React.ReactNode>> = {
  cli: (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="0.5" y="1.5" width="15" height="13" stroke="currentColor" strokeOpacity="0.7" />
      <path d="M3.5 5.5 L6.5 8 L3.5 10.5" stroke="currentColor" strokeWidth="1.3" />
      <line x1="8" y1="10.8" x2="12" y2="10.8" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  ),
  ts: (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden>
      <rect width="16" height="16" fill="currentColor" fillOpacity="0.18" />
      <text x="8" y="12" textAnchor="middle" fill="currentColor" fontSize="9" fontWeight="600" fontFamily="inherit">TS</text>
    </svg>
  ),
  py: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M14.25.18l.9.2.73.26.59.3.45.32.34.34.25.34.16.33.1.3.04.26.02.2-.01.13V8.5l-.05.63-.13.55-.21.46-.26.38-.3.31-.33.25-.35.19-.35.14-.33.1-.3.07-.26.04-.21.02H8.77l-.69.05-.59.14-.5.22-.41.27-.33.32-.27.35-.2.36-.15.37-.1.35-.07.32-.04.27-.02.21v3.06H3.17l-.21-.03-.28-.07-.32-.12-.35-.18-.36-.26-.36-.36-.35-.46-.32-.59-.28-.73-.21-.88-.14-1.05-.05-1.23.06-1.22.16-1.04.24-.87.32-.71.36-.57.4-.44.42-.33.42-.24.4-.16.36-.1.32-.05.24-.01h.16l.06.01h8.16v-.83H6.18l-.01-2.75-.02-.37.05-.34.11-.31.17-.28.25-.26.31-.23.38-.2.44-.18.51-.15.58-.12.64-.1.71-.06.77-.04.84-.02 1.27.05zm-6.3 1.98l-.23.33-.08.41.08.41.23.34.33.22.41.09.41-.09.33-.22.23-.34.08-.41-.08-.41-.23-.33-.33-.22-.41-.09-.41.09zm13.09 3.95l.28.06.32.12.35.18.36.27.36.35.35.47.32.59.28.73.21.88.14 1.04.05 1.23-.06 1.23-.16 1.04-.24.86-.32.71-.36.57-.4.45-.42.33-.42.24-.4.16-.36.09-.32.05-.24.02-.16-.01h-8.22v.82h5.84l.01 2.76.02.36-.05.34-.11.31-.17.29-.25.25-.31.24-.38.2-.44.17-.51.15-.58.13-.64.09-.71.07-.77.04-.84.01-1.27-.04-1.07-.14-.9-.2-.73-.25-.59-.3-.45-.33-.34-.34-.25-.34-.16-.33-.1-.3-.04-.25-.02-.2.01-.13v-5.34l.05-.64.13-.54.21-.46.26-.38.3-.32.33-.24.35-.2.35-.14.33-.1.3-.06.26-.04.21-.02.13-.01h5.84l.69-.05.59-.14.5-.21.41-.28.33-.32.27-.35.2-.36.15-.36.1-.35.07-.32.04-.28.02-.21V6.07h2.09l.14.01zm-6.47 14.25l-.23.33-.08.41.08.41.23.33.33.23.41.08.41-.08.33-.23.23-.33.08-.41-.08-.41-.23-.33-.33-.23-.41-.08-.41.08z" />
    </svg>
  ),
};

const tabs: { id: Tab; label: string }[] = [
  { id: 'cli', label: 'CLI'        },
  { id: 'ts',  label: 'TypeScript' },
  { id: 'py',  label: 'Python'     },
];

/** `onTab` reports the shown tab, so a neighbour (the landing's live sandbox window) can follow it. */
export default function InstallCode({ html, onTab }: { html: Record<Tab, string>; onTab?: (t: Tab) => void }) {
  const [active, setActive] = useState<Tab>('cli');
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const copy = () => {
    navigator.clipboard?.writeText(COPY[active]).then(() => {
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div>
      {/* The shown tab was only a colour; aria-pressed tells a screen reader which install snippet is on screen. */}
      <div className="flex" role="group" aria-label="Install with" style={{ borderBottom: '1px solid var(--pt-800)', overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'none', touchAction: 'pan-x', overscrollBehaviorX: 'contain' }}>
        {tabs.map(t => (
          <button
            key={t.id}
            type="button"
            aria-pressed={active === t.id}
            onClick={() => { setActive(t.id); setCopied(false); onTab?.(t.id); }}
            className="pt-code-tab px-4 py-2.5 text-[11px] tracking-[0.16em] uppercase transition-colors inline-flex items-center gap-2"
            style={{
              color: active === t.id ? 'var(--pt-100)' : 'var(--pt-500)',
              borderBottom: active === t.id ? '1px solid var(--pt-100)' : '1px solid transparent',
              marginBottom: '-1px',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            {ICONS[t.id]}
            {t.label}
          </button>
        ))}
        <div className="flex-1" />
        <button
          onClick={copy}
          data-copied={copied}
          className="pt-copy-btn px-4 py-2.5 text-[10px] uppercase tracking-[0.16em]"
          aria-label="Copy to clipboard"
        >
          {copied ? '✓ copied' : 'copy'}
        </button>
      </div>
      {/* code sits directly in the frame — one box, one hairline, no stage.
          Lines wrap like a real terminal instead of scrolling. */}
      <pre className="pt-code">
        <code dangerouslySetInnerHTML={{ __html: html[active] }} />
      </pre>
    </div>
  );
}
