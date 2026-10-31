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
// a new connection prepares up to the live cap of them in one round trip before
// its first query: statements used between 1/min and 30/min (busier ones every
// connection prepares within seconds anyway; prod's top 32 by use were polls and
// heartbeats, 2026-10-31), those ever run inside a transaction first, then the
// most used. That puts the create, start and stop transactions' statements in.
// Each prepared statement holds ~13-66 KB of server memory
// for the connection's life, and prod's database has ~1.3 GB of RAM, so the
// cap is deliberately modest; `[db.warm] eligible=` shows how many qualified.
//
// Only the control plane's request pool warms: it serves the creates, starts and
// stops whose transactions pay for cold statements. The control loops and the
// global pool are latency-tolerant and would only add server memory.
//
// PT_DB_WARM_ON_OPEN is the ceiling (unset = 128, 0 = off entirely, max 512).
// app_config limits.db_warm_on_open is the live cap under it (default 32), applied
// by server.ts on the config refresh beat: 0 stops warming within ~20 s.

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

// Pools that may warm, each with its env ceiling. armWarm() starts a pool at 0:
// only a process that applies the live cap (server.ts, on the config refresh
// beat) ever warms, so a script that imports db/client (cas-sweep, migrations,
// one-off tools) never prepares statements it was not asked to, and
// limits.db_warm_on_open is the switch for every pool that does warm.
const armed = new Map<{ options?: any }, number>();

/** Register a postgres() client built with warmOptsFor(); it stays cold until applyWarmCap(). */
export function armWarm<T extends { options?: any }>(client: T): T {
  const warm = client?.options?.warm;
  if (warm) {
    armed.set(client, warm.max);
    warm.max = 0;
  }
  return client;
}

/** The live cap (app_config limits.db_warm_on_open) for every armed pool, clamped to its env ceiling. */
export function applyWarmCap(cap: number): void {
  const want = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0;
  for (const [client, ceiling] of armed) {
    const warm = client.options.warm;
    const n = Math.min(want, ceiling);
    if (warm.max !== n) {
      console.log(`[db.warm] cap ${warm.max} -> ${n} (limits.db_warm_on_open=${want}, ceiling ${ceiling})`);
      warm.max = n;
    }
  }
}
