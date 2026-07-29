'use client';

import React from 'react';

const h = React.createElement as any;

// The hairline tab strip above a drawer's right pane (Terminal · Files ·
// Network…). Shared by every two-pane drawer so the tabs can't drift.
// On mobile the same strip drives the WHOLE panel: the two-pane layout
// collapses to one column, so the left column becomes just another tab
// (Overview / Details / Basics) prepended by the caller.
// `tabs` = [{ id, label }]. Scrolls horizontally when the labels overrun a
// phone width (.tabs-scroll hides the scrollbar).
export function PaneTabs({ tabs, active, onSelect }: any) {
  return h('div', { className: 'h-9 flex items-stretch border-b border-zinc-900 shrink-0 px-1 tabs-scroll' },
    tabs.filter(Boolean).map((t: any) => h('button', {
      key: t.id, type: 'button', onClick: () => onSelect(t.id),
      className: 'px-3 flex items-center whitespace-nowrap text-[10.5px] uppercase tracking-[0.16em] transition-colors ' +
        (active === t.id ? 'text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'),
      // currentColor underline → follows the (theme-adapted) active text colour.
      style: active === t.id ? { boxShadow: 'inset 0 -1px 0 currentColor' } : undefined,
    }, t.label)),
  );
}
