'use client';

// The URL that missed, printed like a log line. Read from window (not
// usePathname) because the server pass renders the /_not-found placeholder
// for unmatched URLs — the box holds its height, the path fills in on mount.

import { useEffect, useState } from 'react';

export default function PathReadout() {
  const [path, setPath] = useState('');

  useEffect(() => {
    setPath(window.location.pathname + window.location.search);
  }, []);

  return (
    <div className="pt-nf-path">
      <span>GET</span>
      <b>{path}</b>
      <span>404</span>
    </div>
  );
}
