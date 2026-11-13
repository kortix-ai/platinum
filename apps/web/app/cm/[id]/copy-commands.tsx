'use client';

// The pop-out card's "Copy" button: puts the three CLI lines on the clipboard. Nothing else runs on the page.

import { useState } from 'react';

export default function CopyCommands({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="pt-cm-copy"
      aria-label="Copy the commands"
      onClick={() => {
        navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1600);
        }).catch(() => {});
      }}
    >
      {done ? 'Copied' : 'Copy'}
    </button>
  );
}
