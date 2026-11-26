'use client';

// The one inline error line for a form, modal or drawer: the refusal that
// appears under the fields after the user presses a button.
//
// Mounting the line bare snapped the container's height, and a retry that
// cleared the message first (`setErr('')`, then the request) collapsed and
// re-expanded it, so the footer buttons jumped twice per click. This owns that:
//   - it eases in (height grows through a 0fr -> 1fr grid row, no measuring),
//   - while `busy` it keeps the last message, dimmed, so a retry holds its place,
//   - a cleared message eases out, then unmounts so no empty row is left behind.
// The look stays the caller's: `className` is the line's existing classes.
// Motion lives in globals.css (.ierr) and honours prefers-reduced-motion.

import { useEffect, useState, type ReactNode } from 'react';
import { Alert } from '@/components/ui/feedback';

// Matches the .ierr-out transition in globals.css.
const CLOSE_MS = 180;

export function InlineError({
  msg,
  busy = false,
  className = 'text-[12px] text-red-300',
  children,
  alert = false,
}: {
  /** The current error; empty or null means none. */
  msg?: string | null;
  /** The action is in flight: keep the previous message, dimmed. */
  busy?: boolean;
  /** The line's look (size, colour, margins); applied inside the clip. */
  className?: string;
  /** Trailing extras after the text, e.g. a link. */
  children?: ReactNode;
  /** Draw it as the destructive Alert (components/ui/feedback.tsx) instead of a bare line; `className` then only
   *  carries spacing. */
  alert?: boolean;
}) {
  const text = msg ? String(msg) : '';
  const [last, setLast] = useState(text);
  if (text && text !== last) setLast(text);

  const open = !!text || busy;
  useEffect(() => {
    if (open || !last) return;
    const t = setTimeout(() => setLast(''), CLOSE_MS);
    return () => clearTimeout(t);
  }, [open, last]);

  if (!last) return null;
  return (
    <div className={open ? 'ierr' : 'ierr ierr-out'}>
      <div className="ierr-clip">
        {alert ? (
          <Alert variant="destructive" className={busy ? `${className} ierr-stale` : className}>
            {text || last}
            {children}
          </Alert>
        ) : (
          <div role="alert" className={busy ? `${className} ierr-stale` : className}>
            {text || last}
            {children}
          </div>
        )}
      </div>
    </div>
  );
}
