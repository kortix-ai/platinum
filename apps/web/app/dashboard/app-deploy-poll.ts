// How the Apps tab polls an app that reads `deploying`.
//
// WHY: the rollout runs inside one control-plane process (apps/api/src/apps/rollout.ts).
// If that process restarts mid-deploy (every control-plane blue-green swap does),
// nothing moves the app out of `deploying`, and the tab polled every 4 s forever.
// The longest honest rollout is a template build (15 min) + create (60 s) + health
// (120 s), so past STALL_MS the app is stuck, not slow: the tab says so and polls slowly.

export const FAST_POLL_MS = 4_000;
export const STALLED_POLL_MS = 60_000;
export const STALL_MS = 20 * 60_000;

type AppLike = { state?: string | null; updatedAt?: string | number | null; updated_at?: string | number | null };

/** True when the app has read `deploying` for longer than any rollout takes. `updatedAt` is set on the move to deploying. */
export function deployStalled(app: AppLike | null | undefined, now: number = Date.now()): boolean {
  if (!app || app.state !== 'deploying') return false;
  const at = new Date(app.updatedAt ?? app.updated_at ?? NaN).getTime();
  return Number.isFinite(at) && now - at > STALL_MS;
}

/** Poll interval for these apps: fast while one is really mid-rollout, slow while only stalled ones remain, 0 = none. */
export function deployPollMs(apps: readonly AppLike[] | null | undefined, now: number = Date.now()): number {
  const deploying = (apps ?? []).filter((a) => a?.state === 'deploying');
  if (!deploying.length) return 0;
  return deploying.some((a) => !deployStalled(a, now)) ? FAST_POLL_MS : STALLED_POLL_MS;
}
