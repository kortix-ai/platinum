// In-process "look again" events for volume waits: a head move, a finished
// merge job, a mount state change. Same contract as sandboxEvents.ts — the event
// carries no data, the waiter re-reads the row, and a missed event costs one
// backstop interval, never a lost result (another CP may have made the write).

const waiters = new Map<string, Set<() => void>>();

export function notifyVol(key: string): void {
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
export const subimageKey = (volumeId: string) => `vol-sub:${volumeId}`;

/** Poll `check` until it returns a value, parking on `key` between reads. */
export async function waitUntil<T>(key: string, timeoutMs: number, check: () => Promise<T | null | undefined>, backstopMs = 500): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v !== null && v !== undefined) return v;
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await waitVol(key, Math.min(left, backstopMs));
  }
}
