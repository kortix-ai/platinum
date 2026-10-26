'use client';

// The hero's one install line: `$ npm install -g @platinum-dev/cli` with a
// small copy icon that turns into a check for a moment.

import { useState } from 'react';

const INSTALL = 'npm install -g @platinum-dev/cli';

export default function InstallLine() {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(INSTALL); } catch { return; }
    setDone(true);
    setTimeout(() => setDone(false), 1500);
  };
  return (
    <button type="button" className="il" onClick={copy} aria-label="Copy install command">
      <b>$</b> {INSTALL}
      <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden className="il-i">
        {done
          ? <path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.4" />
          : <><rect x="5" y="5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M11 5V2H2v9h3" fill="none" stroke="currentColor" strokeWidth="1.2" /></>}
      </svg>
    </button>
  );
}
