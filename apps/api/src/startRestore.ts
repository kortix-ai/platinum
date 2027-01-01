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

type StartRestore = 'memory' | 'disk_only' | 'running';

export interface StartRestoreInfo {
  restore: StartRestore;
  ramRestored: boolean;
  /** The host resumed a hot-paused VM in place (hotPause.ts): nothing was restored. Only when true. */
  hot?: true;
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
  return { restore: restore as StartRestore, ramRestored, ...(r.hotPause === true && restore === 'memory' ? { hot: true as const } : {}) };
}

/** The value stored under metadata.last_start. */
export function lastStartRecord(info: StartRestoreInfo, commandId: string, at = new Date()) {
  return { restore: info.restore, ram_restored: info.ramRestored, ...(info.hot ? { hot: true } : {}), command_id: commandId, at: at.toISOString() };
}

/**
 * The fields a /start or /resume answer carries, from the stored record, when it
 * belongs to this request's start: recorded at or after `since` (the request's
 * own start). An older record describes an earlier start and is not repeated.
 */
export function restoreFieldsFromRecord(record: unknown, since: number): { restore?: StartRestore; ram_restored?: boolean; hot_resume?: true } {
  if (!record || typeof record !== 'object') return {};
  const r = record as Record<string, unknown>;
  if (typeof r.restore !== 'string' || !KNOWN.has(r.restore) || typeof r.ram_restored !== 'boolean') return {};
  const at = typeof r.at === 'string' ? Date.parse(r.at) : NaN;
  if (!Number.isFinite(at) || at < since) return {};
  // hot_resume: a hot-paused VM ran again in place (hotPause.ts); absent for every other start.
  return { restore: r.restore as StartRestore, ram_restored: r.ram_restored, ...(r.hot === true ? { hot_resume: true as const } : {}) };
}

// What a STOP saved: the guest's memory, or only its disk.
//
// The host downgrades a stop to disk-only on its own (a resumed sandbox whose
// prefault was not confirmed, a wedged guest, a filesystem that would not
// freeze, a low data-disk reserve, a damaged rootfs, a VMM that stopped
// answering), and the stop still answered plain `stopped`: the owner learned
// only on the next start, from restore="disk_only". The host now reports it in
// the sandbox.stop completion result (`memorySaved`; hosts/host-agent
// stop_memory.go). The control plane keeps it on the sandbox
// (`metadata.last_stop`, in the write that makes the row `stopped`) and drops it
// when the sandbox runs again. GET /v1/sandboxes(/:id), the waited /stop and
// /pause answers and the sandbox.state_updated webhook carry it as
// `memory_saved`: true, false, or null when unknown. An older host agent reports
// nothing, and that reads as null, never as false.

/** metadata key on the sandbox row holding the latest stop's memory_saved. */
export const LAST_STOP_KEY = 'last_stop';

/** Whether a host's sandbox.stop result says it saved memory, or null when it said nothing. */
export function stopMemorySavedFromResult(result: unknown): boolean | null {
  if (!result || typeof result !== 'object') return null;
  const saved = (result as Record<string, unknown>).memorySaved;
  return typeof saved === 'boolean' ? saved : null;
}

/** The value stored under metadata.last_stop. */
export function lastStopRecord(memorySaved: boolean, commandId: string, at = new Date()) {
  return { memory_saved: memorySaved, command_id: commandId, at: at.toISOString() };
}

/**
 * `memory_saved` of a sandbox row: its latest stop's, or null when no stop
 * reported one or the sandbox has run since (started_at after the record; the
 * completion that makes it running also drops the record).
 */
export function memorySavedFromRow(row: { metadata?: unknown; startedAt?: Date | string | null }): boolean | null {
  const meta = row.metadata as Record<string, unknown> | null | undefined;
  const rec = meta?.[LAST_STOP_KEY] as Record<string, unknown> | null | undefined;
  if (!rec || typeof rec !== 'object' || typeof rec.memory_saved !== 'boolean') return null;
  const at = typeof rec.at === 'string' ? Date.parse(rec.at) : NaN;
  if (!Number.isFinite(at)) return null;
  const started = row.startedAt ? new Date(row.startedAt).getTime() : NaN;
  if (Number.isFinite(started) && started > at) return null;
  return rec.memory_saved;
}

/** `memory_saved` for the answer of the stop that enqueued `commandId`, from the stored record. */
export function stopFieldsFromRecord(record: unknown, commandId: string): { memory_saved: boolean | null } {
  const r = record as Record<string, unknown> | null | undefined;
  return { memory_saved: r?.command_id === commandId && typeof r.memory_saved === 'boolean' ? r.memory_saved : null };
}
