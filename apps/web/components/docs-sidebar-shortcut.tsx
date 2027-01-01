'use client';

// ⌘B (Ctrl+B elsewhere) folds and opens the docs sidebar, as in editors. It presses Fumadocs' own toggle (the
// sidebar's button while it is open, the corner button while it is folded), so state, storage and focus stay
// Fumadocs'. Ignored while typing in a field, and on phones, where the sidebar is a drawer with no fold.

import { useEffect } from 'react';

const TYPING = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

export function DocsSidebarShortcut() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'b' || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      if (e.target instanceof Element && e.target.closest(TYPING)) return;
      const open = document.querySelector('#nd-sidebar[data-collapsed="false"]');
      const toggle = open
        ? open.querySelector<HTMLButtonElement>('button[aria-label="Collapse Sidebar"]')
        : document.querySelector<HTMLButtonElement>('[data-sidebar-panel] button[aria-label="Collapse Sidebar"]');
      if (!toggle || toggle.offsetParent === null) return;
      e.preventDefault();
      toggle.click();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return null;
}
