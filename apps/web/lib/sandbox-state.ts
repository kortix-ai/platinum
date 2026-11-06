// One place that decides how a sandbox state reads in the dashboards.
// The API writes: pending, provisioning, starting, resuming, restoring, running,
// stopping, stopped, migrating, archiving, archived, unarchiving, failed-start,
// failed-provision, lost, deleted. Anything in flight is "busy", failures are "err", and a state
// this file has not heard of stays neutral rather than alarming.

export type StateTone = 'run' | 'busy' | 'idle' | 'arch' | 'err';

const BUSY = new Set([
  'pending', 'provisioning', 'creating', 'starting', 'resuming', 'restoring',
  'stopping', 'migrating', 'archiving', 'unarchiving',
]);
const ERR = new Set(['failed-start', 'failed-provision', 'failed', 'lost', 'error']);

export const isBusyState = (s?: string | null): boolean => BUSY.has(s || '');

/**
 * A state the sandbox rests in until something acts on it: not in flight.
 * Lists poll fast only while a row is NOT settled, so a resting fault (lost,
 * failed-provision) must count as settled or one bad row polls forever.
 * An unknown state is treated as in motion, so a new transition shows promptly.
 */
export const isSettledState = (s?: string | null): boolean => {
  const v = s || '';
  return v === 'running' || v === 'stopped' || v === 'archived' || v === 'deleted' || v === 'paused' || ERR.has(v);
};

/**
 * The one decision for "start this sandbox": which endpoint, or null when no
 * start is possible from this state. It mirrors the API (apps/api/src/api/sandboxes.ts):
 * POST /resume takes stopped or archived and refuses anything else with 409;
 * POST /start also takes a failed-start that has run before (`startedAt` set),
 * whose disk is kept for a retry. A failed-start that never ran has no disk.
 */
export type StartVerb = 'resume' | 'start';
export function startVerb(s?: { state?: string | null; startedAt?: string | null } | null): StartVerb | null {
  const v = s?.state || '';
  if (v === 'stopped') return 'resume';
  if (v === 'archived') return 'start';
  if (v === 'failed-start' && s?.startedAt) return 'start';
  return null;
}

export function stateTone(s?: string | null): StateTone {
  const v = s || '';
  if (v === 'running') return 'run';
  if (BUSY.has(v)) return 'busy';
  if (ERR.has(v)) return 'err';
  if (v === 'archived') return 'arch';
  return 'idle';
}

/** Badge class used by the dashboard tables (see .b-* in globals.css). */
export const stateBadgeClass = (s?: string | null): string =>
  ({ run: 'b-run', busy: 'b-stop', idle: 'b-mut', arch: 'b-arch', err: 'b-err' }[stateTone(s)]);

// Full class names on purpose: Tailwind only emits classes it can read literally.
const DOT: Record<StateTone, [string, string]> = {
  run: ['bg-emerald-500', 'bg-emerald-400'],
  busy: ['animate-pulse bg-amber-500', 'animate-pulse bg-amber-400'],
  idle: ['bg-zinc-500', 'bg-zinc-500'],
  arch: ['bg-zinc-600', 'bg-zinc-600'],
  err: ['bg-red-500', 'bg-red-500'],
};

/** Status dot colour; in-flight states pulse. */
export const stateDotColour = (s?: string | null, shade: 400 | 500 = 500): string =>
  DOT[stateTone(s)][shade === 400 ? 1 : 0];
