// Warm on open — patches/postgres@3.4.9.patch (connection.js startWarm).
//
// A connection prepares a statement the first time it runs it, and a cold
// parameterized statement costs a describe round trip of its own that stalls
// the statements pipelined behind it. Prod's pool connections live ~4 minutes
// (about half are PlanetScale FINs), so a statement a route runs a few times a
// minute is cold on whichever connection it lands on. Measured 2026-10-31:
// 26% of plain creates paid ~180 ms inside the spawn transaction for it, all of
// it inside the public create time (docs/internal/db-cold-prepared-statements.md).
//
// With this on, the driver remembers the statements each client prepares, and
// a new connection prepares that client's most used ones (decayed use rate of
// at least 1/min, at most PT_DB_WARM_ON_OPEN of them) in one round trip before
// its first query. Each prepared statement holds ~13-66 KB of server memory
// for the connection's life, and prod's database has ~1.3 GB of RAM, so the
// cap is deliberately modest; `[db.warm] eligible=` shows how many qualified.
//
// PT_DB_WARM_ON_OPEN: unset = 128, 0 = off, n = at most n (clamped to 512).
// app_config limits.db_warm_on_open lowers or raises the cap live (0 stops
// warming within one config refresh); it has no effect when the env turned it off.

export type WarmStats = { eligible: number; sent: number; ok: number; failed: number; ms: number };

export const WARM_DEFAULT = 128;
export const WARM_MAX = 512;

export function warmCapFor(v: string | undefined): number {
  if (v === undefined || v.trim() === '') return WARM_DEFAULT;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) return 0;
  return Math.min(n, WARM_MAX);
}

/** postgres() options for one pool; empty when warm-on-open is off or the pool is unprepared. */
export function warmOptsFor(pool: string, prepare: boolean, env: string | undefined = process.env.PT_DB_WARM_ON_OPEN): Record<string, unknown> {
  const cap = prepare ? warmCapFor(env) : 0;
  if (cap === 0) return {};
  return {
    warm_statements: cap,
    onwarm: (s: WarmStats) => console.log(
      `[db.warm] pool=${pool} eligible=${s.eligible} sent=${s.sent} ok=${s.ok} failed=${s.failed} ms=${Math.round(s.ms)}`),
  };
}

/** The live cap: app_config limits.db_warm_on_open, applied to every pool that warms. */
export function applyWarmCap(clients: Array<{ options?: any }>, cap: number): void {
  const n = Number.isFinite(cap) ? Math.max(0, Math.min(WARM_MAX, Math.floor(cap))) : WARM_DEFAULT;
  for (const c of clients) {
    const warm = c?.options?.warm;
    if (warm && warm.max !== n) {
      console.log(`[db.warm] cap ${warm.max} -> ${n} (limits.db_warm_on_open)`);
      warm.max = n;
    }
  }
}
