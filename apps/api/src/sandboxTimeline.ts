// One owner of "what happened to this sandbox", read from host_events.
//
// Two readers share the query: the operator timeline (GET /internal/admin/
// sandboxes/:id/events, raw rows) and the customer timeline (GET /v1/sandboxes/
// :id/events, publicSandboxEvent below). host_events is an operator log: its
// messages and contexts carry host ids, guest addresses, command errors and
// stack fragments. The customer view therefore never forwards a row; it
// translates an allowlist of kinds into a fixed type, a fixed message and a
// few numeric details, and drops every other kind.
//
// The read is one index range scan on host_events_sbx_time_idx (sandbox_id, ts).
import { sql } from 'drizzle-orm';
import { db } from './db/client';

export const SANDBOX_EVENTS_MAX = 200;

export interface SandboxEventRow {
  id: string;
  ts: Date | string;
  host_id: string;
  sandbox_id: string | null;
  kind: string;
  severity: string;
  message: string;
  context: Record<string, unknown> | null;
}

/**
 * Newest first. `before` is an event id: only rows strictly older than it
 * (ts, then id) come back; the cursor row is looked up within the same sandbox,
 * so an id belonging to another sandbox matches nothing. `kinds` narrows in SQL.
 */
export async function sandboxEventRows(
  sandboxId: string,
  opts: { limit?: number; before?: string; kinds?: readonly string[] } = {},
): Promise<SandboxEventRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? SANDBOX_EVENTS_MAX, 1), SANDBOX_EVENTS_MAX + 1);
  const rows = await db.execute(sql`
    SELECT id, ts, host_id, sandbox_id, kind, severity, message, context
      FROM host_events
     WHERE sandbox_id = ${sandboxId}
       ${opts.kinds ? sql`AND kind IN (${sql.join(opts.kinds.map((k) => sql`${k}`), sql`, `)})` : sql``}
       ${opts.before
         ? sql`AND (ts, id) < (SELECT ts, id FROM host_events WHERE id = ${opts.before} AND sandbox_id = ${sandboxId})`
         : sql``}
     ORDER BY ts DESC, id DESC
     LIMIT ${limit}
  `);
  return rows as unknown as SandboxEventRow[];
}

interface Public { type: string; message: string; details?: Record<string, string> }

const NOT_RESTORED = 'The sandbox started from its disk. Files are intact; processes and memory from before the stop were not restored.';
const NOT_SAVED = 'The stop saved the disk only; processes and memory will not be restored on the next start.';

// kind -> what a customer sees. `details` maps a context key to the output key;
// only finite numbers pass through.
const KINDS: Record<string, Public> = {
  failed_start:             { type: 'start_failed', message: 'The sandbox failed to start.' },
  boot_failed_terminal:     { type: 'start_failed', message: 'The sandbox failed to start after retries.' },
  restore_failed_terminal:  { type: 'start_failed', message: 'The sandbox could not be restored after retries.' },
  boot_retry:               { type: 'start_retried', message: 'The start did not complete and was retried.' },
  restore_retry:            { type: 'start_retried', message: 'The restore did not complete and was retried.' },
  restore_stale_backup:     { type: 'restore_refused', message: 'A restore was refused because the backup is too old.' },
  ch_died:                  { type: 'vm_exited', message: "The sandbox's virtual machine exited unexpectedly." },
  phantom_reaped:           { type: 'vm_lost', message: "The sandbox's virtual machine was lost and the sandbox was marked failed." },
  invm_unreachable:         { type: 'agent_unreachable', message: "The sandbox's guest agent stopped responding." },
  start_replace_needed:     { type: 'resume_deferred', message: 'The sandbox stays stopped and will be placed again on its next start.' },
  resume_returned_to_origin: { type: 'resume_retried', message: 'A resume on another machine failed; the sandbox stays stopped with its saved memory.' },
  start_ram_not_restored:   { type: 'memory_not_restored', message: NOT_RESTORED },
  stop_meta_recovered:      { type: 'memory_not_restored', message: NOT_RESTORED },
  prefault_ram_discarded:   { type: 'memory_not_saved', message: NOT_SAVED },
  wedged_stop_memory_image_discarded: { type: 'memory_not_saved', message: NOT_SAVED },
  stop_without_snapshot:    { type: 'stop_not_saved', message: 'The stop could not save a resumable image; restore the sandbox from a backup.' },
  disk_pressure_archive:    { type: 'archived', message: 'The sandbox was archived because its machine was low on disk.' },
  vm_disk_pressure:         { type: 'disk_pressure', message: "The sandbox's disk is nearly full.", details: { usedPct: 'used_pct', availBytes: 'avail_bytes' } },
  vm_disk_freed:            { type: 'disk_space_freed', message: "Space was freed on the sandbox's disk.", details: { freedBytes: 'freed_bytes' } },
  vm_disk_grown:            { type: 'disk_resized', message: "The sandbox's disk resize was applied or scheduled.", details: { diskGb: 'disk_gb', fromGb: 'from_gb' } },
  vm_resized_live:          { type: 'resized_live', message: "The sandbox's CPU or memory was changed in place." },
  vol_mount_host_lost:      { type: 'unsaved_writes_lost', message: "The sandbox's machine was lost. Writes to one of its disks that were not yet saved, fsynced or not, are gone; the disk is at its last save.", details: { dirtyBytes: 'lost_bytes', unsavedSinceS: 'unsaved_since_s' } },
};

/** Kinds the customer timeline may show; pass to sandboxEventRows. */
export const PUBLIC_EVENT_KINDS: readonly string[] = Object.keys(KINDS);

// A warn on these kinds means the change did not happen.
const WARN_MESSAGES: Record<string, string> = {
  disk_resized: "The sandbox's disk could not be resized live.",
  resized_live: 'A live CPU or memory change failed; the sandbox kept its previous size.',
};

export interface PublicSandboxEvent {
  id: string;
  time: string;
  type: string;
  severity: 'info' | 'warn' | 'error';
  message: string;
  detail: Record<string, number>;
}

/** The customer view of one row, or null when its kind is not customer-facing. */
export function publicSandboxEvent(row: SandboxEventRow): PublicSandboxEvent | null {
  const k = KINDS[row.kind];
  if (!k) return null;
  const severity = row.severity === 'error' || row.severity === 'warn' ? row.severity : 'info';
  const detail: Record<string, number> = {};
  const ctx = (row.context && typeof row.context === 'object' ? row.context : {}) as Record<string, unknown>;
  for (const [from, to] of Object.entries(k.details ?? {})) {
    const v = ctx[from];
    if (typeof v === 'number' && Number.isFinite(v)) detail[to] = v;
  }
  return {
    id: row.id,
    time: new Date(row.ts).toISOString(),
    type: k.type,
    severity,
    message: severity === 'warn' && WARN_MESSAGES[k.type] ? WARN_MESSAGES[k.type] : k.message,
    detail,
  };
}
