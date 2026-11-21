'use client';

// Light/dark switcher — bottom row of the left pane (better-auth position).
// Sets data-pt-theme on <html>; the pre-paint inline script in page.tsx reads
// the same localStorage key so a reload never flashes the wrong theme.
// Dark is the default and the attribute is only present in light mode.

import { useEffect, useState } from 'react';

const KEY = 'pt-theme';

export default function ThemeToggle() {
  const [light, setLight] = useState(false);

  useEffect(() => {
    setLight(document.documentElement.getAttribute('data-pt-theme') === 'light');
  }, []);

  const toggle = () => {
    const next = !light;
    setLight(next);
    if (next) document.documentElement.setAttribute('data-pt-theme', 'light');
    else document.documentElement.removeAttribute('data-pt-theme');
    try { localStorage.setItem(KEY, next ? 'light' : 'dark'); } catch { /* private mode */ }
  };

  return (
    <button
      type="button"
      className="pt-theme-toggle hit-area-3"
      onClick={toggle}
      aria-label={light ? 'Switch to dark mode' : 'Switch to light mode'}
      title={light ? 'Switch to dark mode' : 'Switch to light mode'}
    >
      {light ? (
        // in light mode → offer the moon (switch to dark)
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
        </svg>
      ) : (
        // in dark mode → offer the sun (switch to light)
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2.5v2.2M12 19.3v2.2M4.6 4.6l1.6 1.6M17.8 17.8l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.6 19.4l1.6-1.6M17.8 6.2l1.6-1.6" />
        </svg>
      )}
    </button>
  );
}
