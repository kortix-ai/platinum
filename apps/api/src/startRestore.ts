// What a start restored: the guest's memory, or only its disk.
//
// A start answers 200 `running` whether the host resumed the stop snapshot
// (RAM, processes and clock come back) or had to cold-boot the kept disk
// (files come back, every process and anything held only in memory is gone).
// On prod, 2026-10-10..16, 233 of 90,874 stop-snapshot resumes on the five EU
// hosts (0.26%) were such cold boots — 220 of them after a stop that found the
// guest wedged and saved its disk only — and nothing in the answer said so. An
// agent that resumes a sandbox and carries on against processes it started
// earlier cannot tell, so it fails later and somewhere else.
//
// The host reports it in the sandbox.start completion result (`restore`,
// `ramRestored`; hosts/host-agent snapshotStartCompletionResult). The control
// plane keeps the latest one on the sandbox (`metadata.last_start`, written in
// the same transaction that makes the row `running`) and returns it from /start,
// /resume and the compat start/connect routes. Older host agents report
// nothing; the fields are then absent, never guessed.

export type StartRestore = 'memory' | 'disk_only' | 'running';

export interface StartRestoreInfo {
  restore: StartRestore;
  ramRestored: boolean;
}

/** metadata key on the sandbox row holding the last start's restore. */
export const LAST_START_KEY = 'last_start';

const KNOWN: ReadonlySet<string> = new Set(['memory', 'disk_only', 'running']);

/** The restore a host reported for a sandbox.start, or null when it reported none. */
export function startRestoreFromResult(result: unknown): StartRestoreInfo | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as Record<string, unknown>;
  // An idempotent start of a box that was already running restored nothing and
  // lost nothing.
  const restore = r.alreadyRunning === true && r.restore === undefined ? 'running' : r.restore;
  if (typeof restore !== 'string' || !KNOWN.has(restore)) return null;
  const ramRestored = typeof r.ramRestored === 'boolean' ? r.ramRestored : restore !== 'disk_only';
  return { restore: restore as StartRestore, ramRestored };
}

/** The value stored under metadata.last_start. */
export function lastStartRecord(info: StartRestoreInfo, commandId: string, at = new Date()) {
  return { restore: info.restore, ram_restored: info.ramRestored, command_id: commandId, at: at.toISOString() };
}

/**
 * The fields a /start or /resume answer carries, from the stored record, when it
 * belongs to this request's start: recorded at or after `since` (the request's
 * own start). An older record describes an earlier start and is not repeated.
 */
export function restoreFieldsFromRecord(record: unknown, since: number): { restore?: StartRestore; ram_restored?: boolean } {
  if (!record || typeof record !== 'object') return {};
  const r = record as Record<string, unknown>;
  if (typeof r.restore !== 'string' || !KNOWN.has(r.restore) || typeof r.ram_restored !== 'boolean') return {};
  const at = typeof r.at === 'string' ? Date.parse(r.at) : NaN;
  if (!Number.isFinite(at) || at < since) return {};
  return { restore: r.restore as StartRestore, ram_restored: r.ram_restored };
}
