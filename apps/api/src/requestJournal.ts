import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve, isAbsolute } from 'node:path';
import { ulid } from 'ulid';

export type RequestBucket = {
  id: string; sandbox_id: string; org_id: string; user_id: string | null;
  ts: string; unit: number; rows_enabled: number; accumulators: number;
  quantity: number; acknowledged: number;
};

/** Host-local WAL shared by CP colours. FULL sync before capture returns.
 * Preserve the directory across replacements; this cannot survive disk loss. */
export class RequestJournal {
  readonly db: Database;
  private lastReapHour = '';
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, org_id TEXT NOT NULL,
        user_id TEXT, ts TEXT NOT NULL, unit INTEGER NOT NULL,
        rows_enabled INTEGER NOT NULL, accumulators INTEGER NOT NULL,
        quantity INTEGER NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0,
        UNIQUE(sandbox_id, org_id, ts, unit, rows_enabled, accumulators));`);
  }
  capture(sandboxId: string, orgId: string, userId: string | null, unit: number,
    rows: boolean, accumulators: boolean, now: Date): void {
    const ts = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000).toISOString();
    this.db.query(`INSERT INTO requests
      (id, sandbox_id, org_id, user_id, ts, unit, rows_enabled, accumulators, quantity)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(sandbox_id, org_id, ts, unit, rows_enabled, accumulators)
      DO UPDATE SET quantity = quantity + 1`).run(
        `req_${ulid()}`, sandboxId, orgId, userId, ts, unit, Number(rows), Number(accumulators));
  }
  pending(afterId = ''): RequestBucket[] {
    return this.db.query('SELECT * FROM requests WHERE quantity > acknowledged AND id > ? ORDER BY id LIMIT 256').all(afterId) as RequestBucket[];
  }
  counts(): ReadonlyMap<string, number> {
    const rows = this.db.query(`SELECT sandbox_id, sum(quantity - acknowledged) AS n
      FROM requests WHERE quantity > acknowledged GROUP BY sandbox_id`).all() as Array<{ sandbox_id: string; n: number }>;
    return new Map(rows.map(r => [r.sandbox_id, r.n]));
  }
  backlog(): { buckets: number; requests: number; oldest_hour: string | null } {
    return this.db.query(`SELECT count(*) AS buckets,
      coalesce(sum(quantity - acknowledged), 0) AS requests, min(ts) AS oldest_hour
      FROM requests WHERE quantity > acknowledged`).get() as ReturnType<RequestJournal['backlog']>;
  }
  acknowledge(id: string, quantity: number, now: Date): void {
    this.db.query('UPDATE requests SET acknowledged = max(acknowledged, ?) WHERE id = ?').run(quantity, id);
    // REAP ONCE AN HOUR, NOT ONCE A BUCKET. The DELETE scans the table and holds
    // SQLite's single write lock, which the peer colour's capture needs on the
    // proxy hot path — and a flush calls this up to 256 times. Measured on one
    // journal with a colour capturing and a colour acknowledging: a capture
    // blocked 1820 ms, the acknowledging process served 0 of 800 expected 10 ms
    // timer ticks, i.e. its event loop was frozen for the whole run. Reaping on
    // the hour costs nothing, because the predicate only ever removes buckets
    // from hours that are already closed.
    const hour = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000).toISOString();
    if (hour === this.lastReapHour) return;
    this.lastReapHour = hour;
    this.db.query('DELETE FROM requests WHERE quantity = acknowledged AND ts < ?').run(hour);
  }
  close(): void { this.db.close(); }
}

let journal: RequestJournal | undefined;
export function requestJournal(): RequestJournal {
  const state = process.env.STATE_DIRECTORY?.split(':')[0];
  if (process.env.PT_PRODUCTION === '1' && !state && !process.env.PT_REQUEST_METER_PATH) {
    throw new Error('durable request metering requires STATE_DIRECTORY or PT_REQUEST_METER_PATH');
  }
  const path = process.env.PT_REQUEST_METER_PATH ?? resolve(state ?? '.local', 'request-meter.sqlite');
  if (process.env.PT_PRODUCTION === '1' && !isAbsolute(path)) {
    throw new Error('PT_REQUEST_METER_PATH must be absolute in production');
  }
  return journal ??= new RequestJournal(path);
}

/**
 * A DEAD HANDLE, not a refused write. The distinction is load-bearing: a
 * read-only database is SQLite telling us the write must not happen, and
 * reopening would launder that refusal into a silent success. Only I/O-class
 * faults — the file went away underneath us, or the image is unreadable —
 * mean the handle itself is worthless and a fresh one may work.
 */
const DEAD_HANDLE =
  /disk i\/o error|database disk image is malformed|unable to open database|closed database|database has closed/i;
const isJournalFault = (e: unknown): boolean =>
  !!e && typeof e === 'object' && DEAD_HANDLE.test(String((e as { message?: string }).message ?? ''));

/**
 * Run against the shared journal, reopening ONCE if the handle has gone bad.
 *
 * The state directory can be replaced under a live process — a host swap, a
 * volume remount, an operator clearing /var/lib/platinum. SQLite serves the
 * unlinked inode until it cannot, then EVERY call raises `disk I/O error` for
 * the life of the process. Capture is fail-closed, so without this a transient
 * disk event becomes a PERMANENT 503 on every proxied request for this colour
 * — and both colours share the directory, so it takes down both. Proven: after
 * the file was removed, 20/20 requests 503'd and stayed 503 even once a valid
 * journal was restored at the same path.
 *
 * Reopening turns that into a blip. A second failure still propagates, so a
 * genuinely unwritable disk is still refused rather than silently unmetered.
 */
export function withJournal<T>(fn: (j: RequestJournal) => T): T {
  try {
    return fn(requestJournal());
  } catch (err) {
    if (!isJournalFault(err)) throw err;
    const stale = journal;
    journal = undefined;
    try { stale?.close(); } catch {}
    console.warn('[request-meter] journal handle failed; reopening', err);
    return fn(requestJournal());
  }
}
