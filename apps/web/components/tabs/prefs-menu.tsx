'use client';

// The ⋯ menu (top-left, where a back button would be). Workspace preferences —
// terminal + UI theme (Platinum dark / Light) and terminal font size, persisted in
// localStorage and applied to the WHOLE workspace. Opens from the left so it never
// clips off-screen. A Dashboard link lives at the bottom.

import React from 'react';
import { usePrefs, setPrefs, THEME_LABELS, THEMES, FONT_MIN, FONT_MAX } from './prefs';

export function PrefsMenu({ onClose }: { onClose: () => void }) {
  const p = usePrefs();
  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div className="absolute left-1 top-9 z-50 w-56 border border-[var(--tb-border)] bg-[var(--tb-panel)] p-3 text-[12px] shadow-xl" style={{ color: 'var(--tb-fg)' }}>
        <div className="mb-2 text-[10px] uppercase tracking-[0.16em] text-[var(--tb-mut)]">Preferences</div>

        <div className="mb-3">
          <div className="mb-1.5 text-[var(--tb-dim)]">Theme</div>
          <div className="grid grid-cols-2 gap-1">
            {THEMES.map((t) => (
              <button key={t} onClick={() => setPrefs({ theme: t })}
                className={'border px-2 py-1.5 text-left ' + (p.theme === t ? 'border-[var(--tb-fg)] text-[var(--tb-fg)]' : 'border-[var(--tb-border)] text-[var(--tb-dim)] hover:text-[var(--tb-fg)]')}>
                {THEME_LABELS[t]}
              </button>
            ))}
          </div>
        </div>

        <div className="mb-3 flex items-center justify-between">
          <span className="text-[var(--tb-dim)]">Font size</span>
          <div className="flex items-center gap-1">
            <button className="icon-btn" onClick={() => setPrefs({ fontSize: p.fontSize - 1 })} disabled={p.fontSize <= FONT_MIN}>−</button>
            <span className="w-7 text-center tabular-nums text-[var(--tb-fg)]">{p.fontSize}</span>
            <button className="icon-btn" onClick={() => setPrefs({ fontSize: p.fontSize + 1 })} disabled={p.fontSize >= FONT_MAX}>+</button>
          </div>
        </div>

        <div className="border-t border-[var(--tb-border)] pt-2.5">
          <a href="/dashboard" className="text-[var(--tb-dim)] hover:text-[var(--tb-fg)]">← Dashboard</a>
        </div>
      </div>
    </>
  );
}
