'use client';

// The mobile sticky "Start building" bar. Hidden while the hero (which has its
// own buttons) is on screen; slides in once the visitor scrolls past it.

import { useEffect, useState } from 'react';

export default function MobileBar() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const update = () => setOn(window.scrollY > window.innerHeight * 0.85);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  return (
    <div className="fl-mbar" data-on={on ? '1' : '0'} aria-hidden={!on}>
      <a href="/dashboard#signup" className="ps-btn ps-btn-lg" tabIndex={on ? 0 : -1}>Start building <span aria-hidden>›</span></a>
    </div>
  );
}
