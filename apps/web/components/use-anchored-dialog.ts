'use client';

// Keeps a centred dialog's top edge still while its content changes height.
//
// The dialog overlays are `flex items-center`, so a dialog that grew (an error
// line appearing under the fields) moved its top edge up by half the growth:
// title, fields and all slid on every change. This opens the dialog centred,
// then pins that top so later growth only extends it downward. The top moves
// up only when the dialog would otherwise run past the bottom of the overlay,
// so a tall dialog on a short window or a phone still fits and scrolls as
// before. A window resize re-centres it.
//
// `ref` is the dialog shell; its parent must be the full-screen overlay.

import { useLayoutEffect, type RefObject } from 'react';

export function useAnchoredDialog(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const shell = ref.current;
    const overlay = shell?.parentElement;
    if (!shell || !overlay) return;
    let top: number | null = null;
    const place = (recentre: boolean) => {
      const cs = getComputedStyle(overlay);
      const padTop = parseFloat(cs.paddingBottom) || 0;   // the overlay's own p-*
      const room = overlay.clientHeight;
      const h = shell.offsetHeight;
      const fit = Math.max(padTop, room - padTop - h);     // lowest top that still fits
      const centred = Math.max(padTop, (room - h) / 2);
      top = top === null || recentre ? centred : Math.min(top, fit);
      overlay.style.alignItems = 'flex-start';
      overlay.style.paddingTop = `${top}px`;
    };
    place(true);
    const ro = new ResizeObserver(() => place(false));
    ro.observe(shell);
    const onResize = () => place(true);
    window.addEventListener('resize', onResize);
    return () => { ro.disconnect(); window.removeEventListener('resize', onResize); };
  }, [ref]);
}
