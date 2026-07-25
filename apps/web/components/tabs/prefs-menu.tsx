'use client';

// The ⋯ menu (top-left, where a back button would be). Workspace preferences:
// Appearance = the chrome theme (Platinum dark / Light). Terminal colors = the xterm
// syntax palette (Dracula, Nord, …), shown with a swatch and applied live. Plus the
// terminal font size and a Dashboard link. All persisted in localStorage. Opens from
// the left so it never clips off-screen.

import React from 'react';
import {
  usePrefs, setPrefs, THEME_LABELS, THEMES, SCHEMES, SCHEME_LABELS, xtermTheme, FONT_MIN, FONT_MAX,
} from './prefs';

function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="justify-self-end border border-[var(--tb-border)] px-1.5 py-[1px] font-mono text-[10px] text-[var(--tb-dim)]">{children}</kbd>;
}

export function PrefsMenu({ onClose }: { onClose: () => void }) {
  const p = usePrefs();
  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div className="absolute left-1 top-9 z-50 w-64 border border-[var(--tb-border)] bg-[var(--tb-panel)] p-3 text-[12px] shadow-xl" style={{ color: 'var(--tb-fg)' }}>
        <div className="mb-2 text-[10px] uppercase tracking-[0.16em] text-[var(--tb-mut)]">Preferences</div>

        <div className="mb-3">
          <div className="mb-1.5 text-[var(--tb-dim)]">Appearance</div>
          <div className="grid grid-cols-2 gap-1">
            {THEMES.map((t) => (
              <button key={t} onClick={() => setPrefs({ theme: t })}
                className={'border px-2 py-1.5 text-left ' + (p.theme === t ? 'border-[var(--tb-fg)] text-[var(--tb-fg)]' : 'border-[var(--tb-border)] text-[var(--tb-dim)] hover:text-[var(--tb-fg)]')}>
                {THEME_LABELS[t]}
              </button>
            ))}
          </div>
        </div>

        <div className="mb-3">
          <div className="mb-1.5 text-[var(--tb-dim)]">Terminal colors</div>
          <div className="tabs-scroll flex max-h-44 flex-col gap-0.5 overflow-y-auto pr-0.5">
            {SCHEMES.map((s) => {
              const c = xtermTheme(s, p.theme);
              const on = p.termScheme === s;
              return (
                <button key={s} onClick={() => setPrefs({ termScheme: s })}
                  className={'flex items-center gap-2 border px-1.5 py-1 text-left ' + (on ? 'border-[var(--tb-fg)]' : 'border-transparent hover:border-[var(--tb-border)]')}>
                  <span className="flex h-4 w-9 shrink-0 items-center gap-[2px] px-[3px]" style={{ background: c.background, boxShadow: 'inset 0 0 0 1px rgba(128,128,128,0.3)' }}>
                    {[c.red, c.green, c.yellow, c.blue, c.magenta].map((col: string, i: number) => (
                      <span key={i} className="h-1.5 w-1.5 rounded-full" style={{ background: col }} />
                    ))}
                  </span>
                  <span className={on ? 'text-[var(--tb-fg)]' : 'text-[var(--tb-dim)]'}>{SCHEME_LABELS[s]}</span>
                </button>
              );
            })}
          </div>
        </div>

        <button onClick={() => setPrefs({ enhancedShell: !p.enhancedShell })}
          className="mb-3 flex w-full items-center justify-between text-left">
          <span className="min-w-0 pr-2">
            <span className="block text-[var(--tb-dim)]">Enhanced shell</span>
            <span className="block text-[10px] text-[var(--tb-mut)]">syntax + autosuggest · new terminals</span>
          </span>
          <span className={'relative h-4 w-7 shrink-0 rounded-full transition-colors ' + (p.enhancedShell ? 'bg-[var(--tb-fg)]' : 'bg-[var(--tb-border)]')}>
            <span className={'absolute top-0.5 h-3 w-3 rounded-full bg-[var(--tb-panel)] transition-all ' + (p.enhancedShell ? 'left-3.5' : 'left-0.5')} />
          </span>
        </button>

        <div className="mb-3 flex items-center justify-between">
          <span className="text-[var(--tb-dim)]">Font size</span>
          <div className="flex items-center gap-1">
            <button className="icon-btn" onClick={() => setPrefs({ fontSize: p.fontSize - 1 })} disabled={p.fontSize <= FONT_MIN}>−</button>
            <span className="w-7 text-center tabular-nums text-[var(--tb-fg)]">{p.fontSize}</span>
            <button className="icon-btn" onClick={() => setPrefs({ fontSize: p.fontSize + 1 })} disabled={p.fontSize >= FONT_MAX}>+</button>
          </div>
        </div>

        <div className="mb-1 border-t border-[var(--tb-border)] pt-2.5">
          <div className="mb-1.5 text-[var(--tb-dim)]">Shortcuts</div>
          <div className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-[11px] text-[var(--tb-mut)]">
            <span>New tab</span><Kbd>⌥T</Kbd>
            <span>Close tab</span><Kbd>⌥W</Kbd>
            <span>Prev / next</span><Kbd>⌥[ ⌥]</Kbd>
            <span>Jump to tab</span><Kbd>⌥1–9</Kbd>
          </div>
        </div>

        <div className="border-t border-[var(--tb-border)] pt-2.5">
          <a href="/dashboard" className="text-[var(--tb-dim)] hover:text-[var(--tb-fg)]">← Dashboard</a>
        </div>
      </div>
    </>
  );
}
