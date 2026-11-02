// In-process "look again" events for volume waits: a head move, a finished
// merge job, a mount state change. Same contract as sandboxEvents.ts — the event
// carries no data, the waiter re-reads the row, and a missed event costs one
// backstop interval, never a lost result (another CP may have made the write).

import { isTransientDbConnectionError } from '../dbErrors';

const waiters = new Map<string, Set<() => void>>();
// When each key was last notified, so a waiter whose read raced a notify
// looks again at once instead of a backstop later. Bounded, oldest out.
const lastNotifyAt = new Map<string, number>();

export function notifyVol(key: string): void {
  lastNotifyAt.delete(key);
  lastNotifyAt.set(key, Date.now());
  if (lastNotifyAt.size > 10_000) {
    const oldest = lastNotifyAt.keys().next().value;
    if (oldest !== undefined) lastNotifyAt.delete(oldest);
  }
  const set = waiters.get(key);
  if (!set) return;
  for (const fire of [...set]) { try { fire(); } catch { /* one dead waiter must not block the rest */ } }
}

/** Resolve true when `key` is notified, false when `timeoutMs` passes first. */
export function waitVol(key: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const set = waiters.get(key) ?? new Set<() => void>();
    waiters.set(key, set);
    const finish = (woken: boolean) => {
      if (done) return;
      done = true;
      set.delete(fire);
      if (!set.size) waiters.delete(key);
      clearTimeout(timer);
      resolve(woken);
    };
    const fire = () => finish(true);
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    set.add(fire);
  });
}

export const headKey = (volumeId: string) => `vol-head:${volumeId}`;
export const mountKey = (mountId: string) => `vol-mount:${mountId}`;
/** A mount of the volume reported the head it now shows (vol/handoff.ts waits on it). */
export const appliedKey = (volumeId: string) => `vol-applied:${volumeId}`;
export const subimageKey = (volumeId: string) => `vol-sub:${volumeId}`;

/** Poll `check` until it returns a value, parking on `key` between reads. */
export async function waitUntil<T>(key: string, timeoutMs: number, check: () => Promise<T | null | undefined>, backstopMs = 500): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const readAt = Date.now();
    let v: T | null | undefined;
    try {
      v = await check();
    } catch (e) {
      // A check that lost its pooled connection is a read to retry at the
      // next backstop, not the end of the wait (see waitForCommand).
      if (!isTransientDbConnectionError(e) || deadline - Date.now() <= 0) throw e;
      await waitVol(key, Math.min(deadline - Date.now(), backstopMs));
      continue;
    }
    if (v !== null && v !== undefined) return v;
    const left = deadline - Date.now();
    if (left <= 0) return null;
    if ((lastNotifyAt.get(key) ?? 0) >= readAt) continue;
    await waitVol(key, Math.min(left, backstopMs));
  }
}
