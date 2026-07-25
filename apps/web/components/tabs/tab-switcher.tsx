'use client';

// Mobile tab switcher — the Safari-style card grid. Tap a card to switch, ✕ to close a
// tab, "+ New tab" to add. Full-screen overlay; only rendered on mobile.

import React from 'react';
import type { Tab } from './lib';

export function TabSwitcher({
  tabs, activeKey, titles, onSelect, onClose, onAdd, onDismiss,
}: {
  tabs: Tab[];
  activeKey: string | null;
  titles?: Record<string, string>;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onAdd: () => void;
  onDismiss: () => void;
}) {
  const label = (t: Tab) => (t.kind === 'terminal' ? titles?.[t.session] || t.title : t.title);
  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[var(--tb-bg,#0a0a0c)]" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
      <div className="flex h-12 shrink-0 items-center justify-between px-3">
        <span className="text-[11px] uppercase tracking-[0.2em] text-[var(--tb-mut,#6b6b72)]">{tabs.length} tab{tabs.length === 1 ? '' : 's'}</span>
        <button className="btn-secondary h-8 px-3 text-[12px]" onClick={onDismiss}>Done</button>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-2 content-start gap-3 overflow-y-auto p-3">
        {tabs.map((t) => (
          <button key={t.key} onClick={() => onSelect(t.key)}
            className={'group relative flex aspect-[4/3] flex-col overflow-hidden border text-left ' +
              (t.key === activeKey ? 'border-zinc-500' : 'border-[var(--tb-border,#212126)]')}>
            <div className="flex items-center gap-1.5 border-b border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-2 py-1.5">
              <span className="text-[11px] text-[var(--tb-mut,#6b6b72)]">{t.kind === 'browser' ? '◰' : t.kind === 'new' ? '＋' : '▸_'}</span>
              <span className="flex-1 truncate text-[11px] text-[var(--tb-fg,#e4e4e7)]">{label(t)}</span>
              <span role="button" onClick={(e) => { e.stopPropagation(); onClose(t.key); }}
                className="grid h-5 w-5 place-items-center text-[var(--tb-mut,#6b6b72)] hover:text-[var(--tb-fg,#e4e4e7)]">✕</span>
            </div>
            <div className="flex flex-1 items-center justify-center bg-[var(--tb-bg,#0a0a0c)] p-2">
              {t.kind === 'terminal' && <span className="font-mono text-[11px] text-[var(--tb-mut,#6b6b72)]">root@…:/# ▁</span>}
              {t.kind === 'browser' && <span className="font-mono text-[12px] text-[var(--tb-mut,#6b6b72)]">:{(t as any).port}</span>}
              {t.kind === 'new' && <span className="text-[11px] text-[var(--tb-mut,#6b6b72)]">choose…</span>}
            </div>
          </button>
        ))}
        {/* add-tab card */}
        <button onClick={onAdd}
          className="flex aspect-[4/3] flex-col items-center justify-center gap-1 border border-dashed border-[var(--tb-border,#212126)] text-[var(--tb-mut,#6b6b72)] hover:border-zinc-600 hover:text-[var(--tb-fg,#e4e4e7)]">
          <span className="text-[22px] leading-none">＋</span>
          <span className="text-[11px]">New tab</span>
        </button>
      </div>
    </div>
  );
}
