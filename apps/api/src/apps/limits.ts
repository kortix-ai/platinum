// How long a release may take over what its owner knows better than the platform, in minutes (ReleaseConfig).
import type { ReleaseConfig } from './schema';

/**
 * `start`: from when a VM of the app runs until it passes its health check. `release`: the release command, once its VM
 * runs. A stuck command costs the app one more VM of its size for that long, and newer deploys of the app wait for it.
 */
export const LIMITS = { start: { usual: 3, max: 15 }, release: { usual: 5, max: 30 } };

/** For a release that ran out of time: what gives the next one more, or nothing where it had the most there is. */
export const moreTime = (what: 'start' | 'release', cfg: ReleaseConfig): string => {
  const field = `${what}_timeout_minutes` as const, had = cfg[field] ?? LIMITS[what].usual;
  return had < LIMITS[what].max ? ` It had ${had} minute${had === 1 ? '' : 's'}: if it needs more, set ${field} on the app, to ${LIMITS[what].max} at most, and deploy again.` : '';
};

/** How long its app may take to start, or `usualMs`. */
export const startMs = (cfg: ReleaseConfig, usualMs = LIMITS.start.usual * 60_000): number => (cfg.start_timeout_minutes ? cfg.start_timeout_minutes * 60_000 : usualMs);
/** The limit of its release command, or `usualMs`. */
export const releaseCmdMs = (cfg: ReleaseConfig, usualMs = LIMITS.release.usual * 60_000): number => (cfg.release_timeout_minutes ? cfg.release_timeout_minutes * 60_000 : usualMs);
/** How long a request, or a client that asks for it by its id (`wait_ms`), waits for a release to end: 20 minutes, and as much more as this one may take longer than usual. */
export const waitMs = (cfg: ReleaseConfig | null): number =>
  20 * 60_000 + (cfg ? Math.max(0, startMs(cfg) - LIMITS.start.usual * 60_000) + Math.max(0, releaseCmdMs(cfg) - LIMITS.release.usual * 60_000) : 0);
