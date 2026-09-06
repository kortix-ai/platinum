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
    this.db.transaction(() => {
      this.db.query('UPDATE requests SET acknowledged = max(acknowledged, ?) WHERE id = ?').run(quantity, id);
      // Keep the current hour identity stable across flushes.
      this.db.query('DELETE FROM requests WHERE quantity = acknowledged AND ts < ?')
        .run(new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000).toISOString());
    })();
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
