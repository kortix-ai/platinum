'use client';

// Toasts: a result the user did not wait on (saved, failed in the background, copied).
// A store outside React (like lib/toast.ts, which the dashboard's ToastHost uses today) so any code can raise
// one. What this adds over lib/toast.ts: a title plus description, an action, warn as a tone, pausing while
// the pointer or focus is on the stack (WCAG 2.2.1), F8 to jump to the newest, and a 140ms exit.
//
// Danger toasts are announced at once (role=alert); others politely. A toast with an action stays until it
// is dismissed or acted on when `duration: 0`; otherwise it leaves after its duration (5s default, 8s danger).

import { X } from '@phosphor-icons/react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Button } from './button';
import type { Tone } from './feedback';

type ToastTone = Exclude<Tone, 'neutral'>;
export type ToastInput = {
  tone?: ToastTone;
  title: string;
  description?: string;
  action?: { label: string; onClick: () => void };
  /** ms; 0 keeps it until dismissed. */
  duration?: number;
};
type Item = ToastInput & { id: number; leaving?: boolean };

const EXIT_MS = 140;
let items: Item[] = [];
let seq = 0;
let paused = false;
const subs = new Set<() => void>();
const timers = new Map<number, { left: number; started: number; handle?: ReturnType<typeof setTimeout> }>();
const emit = () => subs.forEach(f => f());

function arm(id: number) {
  const t = timers.get(id);
  if (!t || paused) return;
  t.started = Date.now();
  t.handle = setTimeout(() => dismissToast(id), t.left);
}

export function toast(input: ToastInput) {
  const id = ++seq;
  items = [...items, { ...input, id }].slice(-5);
  const duration = input.duration ?? (input.tone === 'danger' ? 8000 : 5000);
  if (duration > 0) { timers.set(id, { left: duration, started: Date.now() }); arm(id); }
  emit();
  return id;
}

export function dismissToast(id: number) {
  const t = timers.get(id);
  if (t?.handle) clearTimeout(t.handle);
  timers.delete(id);
  if (!items.some(i => i.id === id && !i.leaving)) return;
  items = items.map(i => (i.id === id ? { ...i, leaving: true } : i));
  emit();
  setTimeout(() => { items = items.filter(i => i.id !== id); emit(); }, EXIT_MS);
}

function setPaused(next: boolean) {
  if (paused === next) return;
  paused = next;
  for (const [id, t] of timers) {
    if (next) { if (t.handle) clearTimeout(t.handle); t.handle = undefined; t.left -= Date.now() - t.started; }
    else arm(id);
  }
}

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
const empty: Item[] = [];

/** Mount once. Fixed to the bottom right (full width on phones). */
export function Toaster() {
  const list = useSyncExternalStore(subscribe, () => items, () => empty);
  const region = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F8') return;
      const last = region.current?.querySelector<HTMLElement>('li:last-child');
      if (last) { e.preventDefault(); last.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <section aria-label="Notifications (F8)">
      <ol ref={region} className="ui-toasts"
        onPointerEnter={() => setPaused(true)} onPointerLeave={() => setPaused(false)}
        onFocus={() => setPaused(true)}
        onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setPaused(false); }}>
        {list.map(t => (
          <li key={t.id} tabIndex={-1} className="ui-layer ui-toast ui-focus" data-tone={t.tone ?? 'info'}
            data-leaving={t.leaving ? '' : undefined}
            onKeyDown={e => { if (e.key === 'Escape') dismissToast(t.id); }}>
            <span className="ui-square" aria-hidden />
            <div role={t.tone === 'danger' ? 'alert' : 'status'} aria-atomic="true" style={{ display: 'contents' }}>
              <div className="ui-toast-title">{t.title}</div>
              {t.description && <div className="ui-toast-desc">{t.description}</div>}
            </div>
            <Button variant="ghost" size="sm" icon aria-label={`Dismiss: ${t.title}`} className="ui-toast-x" onClick={() => dismissToast(t.id)}>
              <X strokeWidth={1.5} />
            </Button>
            {t.action && (
              <div className="ui-toast-actions">
                <Button variant="text" size="sm" onClick={() => { t.action!.onClick(); dismissToast(t.id); }}>{t.action.label}</Button>
              </div>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
