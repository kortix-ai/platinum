'use client';

// The ⋯ menu (top-left, where a back button would be). Workspace preferences —
// terminal font size + theme (persisted in localStorage) — plus a way back to the
// dashboard. Opens from the left so it never clips off-screen.

import React from 'react';
import { usePrefs, setPrefs, THEME_LABELS, THEME_SWATCH, THEMES, FONT_MIN, FONT_MAX } from './prefs';

export function PrefsMenu({ onClose }: { onClose: () => void }) {
  const p = usePrefs();
  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div className="absolute left-1 top-9 z-50 w-60 border border-zinc-800 bg-zinc-950 p-3 text-[12px] shadow-xl">
        <div className="label mb-2.5">Preferences</div>

        <div className="mb-3 flex items-center justify-between">
          <span className="text-zinc-400">Font size</span>
          <div className="flex items-center gap-1">
            <button className="icon-btn" onClick={() => setPrefs({ fontSize: p.fontSize - 1 })} disabled={p.fontSize <= FONT_MIN}>−</button>
            <span className="w-7 text-center tabular-nums text-zinc-200">{p.fontSize}</span>
            <button className="icon-btn" onClick={() => setPrefs({ fontSize: p.fontSize + 1 })} disabled={p.fontSize >= FONT_MAX}>+</button>
          </div>
        </div>

        <div className="mb-3">
          <div className="mb-1.5 text-zinc-400">Theme</div>
          <div className="grid grid-cols-2 gap-1">
            {THEMES.map((t) => (
              <button key={t} onClick={() => setPrefs({ theme: t })}
                className={'flex items-center gap-1.5 border px-2 py-1.5 ' + (p.theme === t ? 'border-zinc-500 text-zinc-100' : 'border-zinc-800 text-zinc-400 hover:text-zinc-200')}>
                <span className="h-2.5 w-2.5 shrink-0 border border-zinc-700" style={{ background: THEME_SWATCH[t] }} />
                {THEME_LABELS[t]}
              </button>
            ))}
          </div>
        </div>

        <div className="border-t border-zinc-900 pt-2.5">
          <a href="/dashboard" className="link">← Dashboard</a>
        </div>
      </div>
    </>
  );
}
