'use client';

// Mobile tab switcher — the Safari-style card grid. Tap a card to switch, ✕ to close a
// tab, "+ New tab" to add. Full-screen overlay; only rendered on mobile.
//
// ✕ kills the tmux session (settled semantics) — so the target is a full 44px and,
// when something is RUNNING in the session (claude, vim…), the first tap only ARMS the
// button ("kill?"); the second within 2s kills. A fat-finger can't destroy a running
// Claude session.

import React, { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { Tab } from './lib';

export function TabSwitcher({
  tabs, activeKey, titles, busy, onSelect, onClose, onAdd, onDismiss,
}: {
  tabs: Tab[];
  activeKey: string | null;
  titles?: Record<string, { title: string; busy: boolean }>;
  busy: (session: string) => boolean;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onAdd: () => void;
  onDismiss: () => void;
}) {
  const [armed, setArmed] = useState<string | null>(null);
  const armTimer = useRef<any>(null);
  const label = (t: Tab) => (t.kind === 'terminal' ? titles?.[t.session]?.title || t.title : t.title);
  const requestClose = (t: Tab) => {
    if (t.kind === 'terminal' && busy(t.session) && armed !== t.key) {
      setArmed(t.key);
      if (armTimer.current) clearTimeout(armTimer.current);
      armTimer.current = setTimeout(() => setArmed(null), 2000);
      return;
    }
    setArmed(null);
    onClose(t.key);
  };
  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[var(--tb-bg,#0a0a0c)]"
      style={{ paddingBottom: 'env(safe-area-inset-bottom)', paddingTop: 'env(safe-area-inset-top)' }}>
      <div className="flex h-12 shrink-0 items-center justify-between px-3">
        <span className="text-[11px] uppercase tracking-[0.2em] text-[var(--tb-mut,#6b6b72)]">{tabs.length} tab{tabs.length === 1 ? '' : 's'}</span>
        <Button variant="secondary" onClick={onDismiss}>Done</Button>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-2 content-start gap-3 overflow-y-auto p-3">
        {tabs.map((t) => (
          <button key={t.key} onClick={() => onSelect(t.key)}
            className={'group relative flex aspect-[4/3] flex-col overflow-hidden border text-left ' +
              (t.key === activeKey ? 'border-zinc-500' : 'border-[var(--tb-border,#212126)]')}>
            <div className="flex items-center gap-1.5 border-b border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] py-1.5 pl-2">
              <span className="text-[11px] text-[var(--tb-mut,#6b6b72)]">{t.kind === 'browser' ? '◰' : t.kind === 'new' ? '＋' : '▸_'}</span>
              <span className="flex-1 truncate text-[11px] text-[var(--tb-fg,#e4e4e7)]">{label(t)}</span>
              <span role="button" onClick={(e) => { e.stopPropagation(); requestClose(t); }}
                className={'grid h-11 w-11 shrink-0 place-items-center text-[12px] ' + (armed === t.key ? 'text-red-400' : 'text-[var(--tb-mut,#6b6b72)]')}>
                {armed === t.key ? 'kill?' : '✕'}
              </span>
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
