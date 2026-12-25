// ROOM ON THE DATABASE FOR THE STALL OVERFLOW (db.stall_overflow, db/acquireDeadline.ts).
//
// The overflow's connections are not in the boot budget (db/poolSize.ts): one
// colour is already 62 connections with prod's PT_DB_POOL_MAX=24, two during a
// swap 124, against an EU max_connections of 100, and four more would be
// counted at every boot for a switch that is usually off. Instead the overflow
// takes a connection only when the database says it has the room: a reading of
// max_connections, the reserved slots and the backends in use, made on the
// status page's own client (status.ts registers it; that client answered in
// 131 ms through the 2026-12-25 stall while the request pool took 5,556 ms),
// at most ROOM_MAX_AGE_MS old, with STALL_OVERFLOW_DB_MAX + OVERFLOW_ROOM_MARGIN
// free, less the connections it already holds. Without such a reading (none,
// older than 10 s, failed, or not answered in 2 s) the statement fails 53300
// exactly as it would with the switch off. The reading is refreshed on the side when a stalled
// request asks and it is older than ROOM_REFRESH_MS; nothing waits for it, and
// with the switch off it is never read.

/** Free connections the overflow leaves untouched: deploys, migrations, the leader lease and reconnects need them. */
export const OVERFLOW_ROOM_MARGIN = 10;
/** A reading older than this is no reading. */
export const ROOM_MAX_AGE_MS = 10_000;
/** A reading older than this is refreshed (on the side) when a stalled request asks. */
export const ROOM_REFRESH_MS = 5_000;
/** A reading not answered in this long is no reading (fail closed), and the next refresh may try again. */
export const ROOM_READ_TIMEOUT_MS = 2_000;

/** ours: the connections the overflow itself holds, already in used; it needs only the rest of its cap. */
export type DbRoom = { max: number; reserved: number; used: number; ours: number };

/**
 * max_connections, the slots reserved for superusers (and reserved_connections where the server has it), the
 * backends in use (the larger of pg_stat_activity's rows and pg_stat_database's per-database backend counts), and the
 * overflow's own connections among them, by its application_name.
 */
export function roomSql(overflowApp: string): string {
  return `SELECT current_setting('max_connections')::int AS max,
       (current_setting('superuser_reserved_connections')::int
        + COALESCE(NULLIF(current_setting('reserved_connections', true), '')::int, 0))::int AS reserved,
       GREATEST((SELECT count(*) FROM pg_stat_activity),
                (SELECT COALESCE(sum(numbackends), 0) FROM pg_stat_database))::int AS used,
       (SELECT count(*) FROM pg_stat_activity WHERE application_name = '${overflowApp.replace(/'/g, "''")}')::int AS ours`;
}

/** The room in a row of roomSql, or null when it is not one. */
export function roomFromRow(row: unknown): DbRoom | null {
  const r = row as { max?: unknown; reserved?: unknown; used?: unknown; ours?: unknown } | null | undefined;
  const num = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN);
  const max = num(r?.max), reserved = num(r?.reserved), used = num(r?.used), ours = num(r?.ours);
  return [max, reserved, used, ours].every(Number.isFinite) && max > 0 ? { max, reserved, used, ours } : null;
}

export function freeConnections(r: DbRoom): number {
  return r.max - r.reserved - r.used;
}

export type RoomGate = {
  /** Whether the overflow may take its connections now. Counts a refusal; never waits. */
  allow(): boolean;
  /** Statements refused for want of a fresh reading with room. */
  refused(): number;
};

export type RoomGateOptions = { readTimeoutMs?: number; log?: (line: string) => void };

export function createRoomGate(read: () => Promise<DbRoom | null>, need: number, now: () => number = Date.now,
                               opts: RoomGateOptions = {}): RoomGate {
  const timeoutMs = opts.readTimeoutMs ?? ROOM_READ_TIMEOUT_MS;
  const log = opts.log ?? ((line: string) => console.warn(line));
  let reading: { at: number; room: DbRoom } | null = null;
  let inFlight = false;
  // Logged once per run of reads that hang; a reading that answers re-arms it.
  let hangLogged = false;
  let refused = 0;
  const refresh = () => {
    if (inFlight) return;
    inFlight = true;
    const at = now();
    let p: Promise<DbRoom | null>;
    try { p = read(); } catch { inFlight = false; return; }
    p.catch(() => { /* a late failure of a read already given up on */ });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = Symbol('timed out');
    const deadline = new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), timeoutMs);
      (timer as any).unref?.();
    });
    Promise.race([p, deadline]).then((room) => {
      if (room === timedOut) {
        if (!hangLogged) {
          hangLogged = true;
          log(`[db] stall overflow: the database's free connections did not answer in ${timeoutMs} ms; the overflow stays shut until a reading does`);
        }
        return;
      }
      if (room) { reading = { at, room }; hangLogged = false; }
    }, () => { /* no reading: the gate stays shut */ })
      .finally(() => { clearTimeout(timer); inFlight = false; });
  };
  return {
    allow() {
      const t = now();
      if (!reading || t - reading.at >= ROOM_REFRESH_MS) refresh();
      // The overflow's own connections are in used already: it needs only the rest of its cap.
      const ok = reading !== null && t - reading.at <= ROOM_MAX_AGE_MS
        && freeConnections(reading.room) >= Math.max(0, need - reading.room.ours) + OVERFLOW_ROOM_MARGIN;
      if (!ok) refused++;
      return ok;
    },
    refused: () => refused,
  };
}
