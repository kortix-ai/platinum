'use client';

import { useEffect, useState } from 'react';

// True below Tailwind's `md` (768px) — the breakpoint where every drawer's
// two-pane layout collapses into a single column. Panels use it to decide
// whether the right pane (terminal, build log, env vars…) needs to become a
// tab instead of a side-by-side column, which is a layout decision React has
// to make, not something a `hidden md:flex` class can express.
// SSR and first paint return false so the server HTML matches the desktop
// layout; the effect corrects it in the same frame the drawer mounts in.
export function useIsMobile() {
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => setMobile(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  return mobile;
}
