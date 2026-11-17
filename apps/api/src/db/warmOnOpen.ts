import { AsyncLocalStorage } from 'node:async_hooks';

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

export type WarmStats = { eligible: number; sent: number; ok: number; failed: number; ms: number; pad?: number };

// ── WHAT A PERSON IS WAITING ON ──────────────────────────────────────────────
//
// The cap holds fewer statements than transactions use (133 against 64 on prod),
// so some stay cold. Ranking them by use, even over hours, keeps the busiest:
// on the night of 2026-11-06 the hosts' volume commits outranked the create's
// statements while one tenant's creates were quiet, and every other tenant's
// create paid +150 ms inside its transaction. A statement run for a sandbox
// create, start or stop is pinned instead, so the caller's path is warm whatever
// else is busy.
const warmPin = new AsyncLocalStorage<true>();

/** Run `fn` with every statement it reaches pinned for warm-on-open. */
export const pinWarm = <T>(fn: () => T): T => warmPin.run(true, fn);

/** The driver's question: is the statement being built one to pin? */
export const warmPinned = (): boolean => warmPin.getStore() === true;

const LIFECYCLE = /^\/v1\/sandboxes(\/[^/]+\/(start|stop|resume|pause|restart))?\/?$/;

/** A request a caller is blocked on until a sandbox changes state. */
export const isLifecycleRequest = (method: string, path: string): boolean => method === 'POST' && LIFECYCLE.test(path);

export const WARM_DEFAULT = 128;
export const WARM_MAX = 512;

export function warmCapFor(v: string | undefined): number {
  if (v === undefined || v.trim() === '') return WARM_DEFAULT;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) return 0;
  return Math.min(n, WARM_MAX);
}

// The TCP window primer (patches/postgres@3.4.9.patch, startWarm): a comment of
// this many bytes rides the warm-up's first SET. A new socket starts at a
// 10-segment window, and prod's pool replaces a third of its sockets every few
// minutes (PlanetScale ends busy ones at 2-4 min), so the first big statement on
// one crawls through slow start and stalls everything pipelined behind it:
// Kortix's mounted creates carry 125-200 KB of env, and their mount write read
// 52 ms under 64 KB of env, 140 at 64-160 KB and 185 above (prod 2026-11-08,
// n=23). The same 180 KB statement on a fresh connection: 51-77 ms first, 14-19
// after. Sent before the socket serves anyone, one primer opens the window, and
// tcp_slow_start_after_idle=0 keeps it open. It goes upstream only (the reply is
// one CommandComplete), so it adds no database egress.
// OFF by default. The primer rides the warm-up, and the query that opened the socket waits for the
// warm-up, so every new socket's first query also pays the primer's own slow start: ~10.6 sockets a
// minute on prod's request pool (no pool floor), each +~40 ms, against ~130 ms saved on about one
// large-env Kortix create a minute (review of #3073, 2026-11-08). Turn it on with a measured window:
// [db.warm] ms and the large-env create read, pad 0 vs 196608.
export const WARM_PAD_DEFAULT = 0;
export const WARM_PAD_SUGGESTED = 192 * 1024;
export const WARM_PAD_MAX = 1024 * 1024;

export function warmPadFor(v: string | undefined): number {
  if (v === undefined || v.trim() === '') return WARM_PAD_DEFAULT;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) return 0;
  return Math.min(n, WARM_PAD_MAX);
}

// One line per warm-up was one line per NEW POOL CONNECTION: prod 2026-11-15,
// 1,410 an hour, every one ok. A warm-up that failed anything still prints at
// once; the healthy ones fold into one line per pool every WARM_SUMMARY_MS.
const WARM_SUMMARY_MS = 10 * 60_000;
type WarmSum = { opens: number; sent: number; ok: number; failed: number; ms: number[] };
const warmSums = new Map<string, WarmSum>();
let warmTimer: ReturnType<typeof setInterval> | undefined;

export function warmLine(pool: string, s: WarmStats): string {
  return `[db.warm] pool=${pool} eligible=${s.eligible} sent=${s.sent} ok=${s.ok} failed=${s.failed} ms=${Math.round(s.ms)} pad=${s.pad ?? 0}`;
}

export function noteWarm(pool: string, s: WarmStats, log: (l: string) => void = console.log): void {
  if (s.failed > 0) log(warmLine(pool, s));
  let w = warmSums.get(pool);
  if (!w) { w = { opens: 0, sent: 0, ok: 0, failed: 0, ms: [] }; warmSums.set(pool, w); }
  w.opens++; w.sent += s.sent; w.ok += s.ok; w.failed += s.failed;
  if (w.ms.length < 4096) w.ms.push(Math.round(s.ms));
  if (!warmTimer) { warmTimer = setInterval(() => flushWarmSummary(), WARM_SUMMARY_MS); warmTimer.unref?.(); }
}

/** One line per pool that warmed since the last flush; then empty. */
export function flushWarmSummary(log: (l: string) => void = console.log, windowMin = WARM_SUMMARY_MS / 60_000): void {
  for (const [pool, w] of warmSums) {
    const ms = w.ms.slice().sort((a, b) => a - b);
    const p50 = ms[Math.floor(ms.length / 2)] ?? 0;
    log(`[db.warm] ${windowMin}m pool=${pool} opens=${w.opens} sent=${w.sent} ok=${w.ok} failed=${w.failed} ms_p50=${p50} ms_max=${ms[ms.length - 1] ?? 0}`);
  }
  warmSums.clear();
}

/** postgres() options for one pool; empty when warm-on-open is off or the pool is unprepared. */
export function warmOptsFor(
  pool: string, prepare: boolean, env: string | undefined = process.env.PT_DB_WARM_ON_OPEN,
  padEnv: string | undefined = process.env.PT_DB_WARM_PAD_BYTES,
): Record<string, unknown> {
  const cap = prepare ? warmCapFor(env) : 0;
  if (cap === 0) return {};
  return {
    warm_statements: cap,
    warm_pinned: warmPinned,
    warm_pad_bytes: warmPadFor(padEnv),
    onwarm: (s: WarmStats) => noteWarm(pool, s),
  };
}

// Pools that may warm, each with its env ceiling. armWarm() starts a pool at 0:
// only a process that applies the live cap (server.ts, on the config refresh
// beat) ever warms, so a script that imports db/client (cas-sweep, migrations,
// one-off tools) never prepares statements it was not asked to, and
// limits.db_warm_on_open is the switch for every pool that does warm.
const armedPools = new Map<{ options?: any }, { ceiling: number; pool: string }>();

/**
 * Register a postgres() client built with warmOptsFor(); it stays cold until
 * applyWarmCap(). `pool` names it in the registry snapshot (below).
 */
export function armWarm<T extends { options?: any }>(client: T, pool = 'cp'): T {
  const warm = client?.options?.warm;
  if (warm) {
    armedPools.set(client, { ceiling: warm.max, pool });
    warm.max = 0;
  }
  return client;
}

/** The live cap (app_config limits.db_warm_on_open) for every armed pool, clamped to its env ceiling. */
export function applyWarmCap(cap: number): void {
  const want = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0;
  for (const [client, { ceiling }] of armedPools) {
    const warm = client.options.warm;
    const n = Math.min(want, ceiling);
    if (warm.max !== n) {
      console.log(`[db.warm] cap ${warm.max} -> ${n} (limits.db_warm_on_open=${want}, ceiling ${ceiling})`);
      warm.max = n;
    }
  }
}

// ── THE REGISTRY ACROSS A RESTART ────────────────────────────────────────────
//
// The registry above lives in the client's memory, so a control plane that has
// just started has none: its first connections warm one or two statements, then
// run cold until they are recycled (~4 minutes). A blue-green swap opens a whole
// pool at once. Prod 2026-11-05 07:03:47, the new process's first 15
// connections warmed `eligible=1-2` statements each, and [create-timing] total
// p50 went from ~170 ms to 360-400 ms for 10-15 minutes. The 06:17 swap did
// the same. Every deploy paid it.
//
// So a process that warms writes its registry to a file every minute, and a
// process that starts seeds its own from that file before it opens its pool
// to traffic. Blue and green run as the same unit template, so they share
// systemd's StateDirectory (/var/lib/platinum).
//
// A seeded statement is only a candidate for a warm-up. The new code runs one
// only when it builds exactly the same signature (postgres.js: parameter type
// oids + text). A statement that no longer parses (a migration dropped its
// column) fails alone in the warm-up batch, which counts it as `failed`. One
// that this release never runs costs its slot until its score decays below
// warm_min_per_min (5-minute half-life). The file holds statement text with
// $n placeholders and never a parameter value.

/**
 * One remembered statement, as written to the snapshot. `score` is its decayed
 * use count when written, `rank` its slower count (what orders it under the
 * cap). A snapshot from before `rank` existed has none: it starts from `score`.
 */
export type WarmEntry = { signature: string; string: string; types: number[]; score: number; rank?: number; tx: boolean; pin?: boolean };

export const WARM_SNAPSHOT_EVERY_MS = 60_000;
/** Older than this, a snapshot is ignored: every score in it has decayed by 2^12. */
export const WARM_SNAPSHOT_MAX_AGE_MS = 60 * 60_000;
const SNAPSHOT_VERSION = 1;

/** Where the registry is kept: PT_DB_WARM_SNAPSHOT ('' turns it off), else $STATE_DIRECTORY/db-warm.json, else nowhere. */
export function warmSnapshotPath(env: Record<string, string | undefined> = process.env): string | null {
  const own = env.PT_DB_WARM_SNAPSHOT;
  if (own !== undefined) return own.trim() || null;
  const dir = env.STATE_DIRECTORY?.split(':')[0]?.trim();
  return dir ? `${dir.replace(/\/+$/, '')}/db-warm.json` : null;
}

// A pinned statement stays eligible on its long-run rank, not its rate: the
// driver (connection.js warmList) warms it while its rank is at least
// warm.pin_min_rank. Kortix's mounted creates ran about 0.5 a minute on
// 2026-11-07, under min_score's 1 a minute, so the volume_mounts insert and the
// lock_timeout set (ranks 373-378 of 388, both pinned) were cold on every
// recycled connection: wm_insert p50 222 ms on prod against 29 warm on the lane.
// The snapshot and the seed must keep them too, or a swap drops them.
function eligible(warm: any, score: number, rank: number, pin: boolean): boolean {
  return score >= warm.min_score || (pin && Number.isFinite(warm.pin_min_rank) && rank >= warm.pin_min_rank);
}

/** The statements a client remembers whose score is still warm-eligible, highest score first. */
export function warmEntries(client: { options?: any }, now = performance.now()): WarmEntry[] {
  const warm = client?.options?.warm;
  if (!warm?.seen) return [];
  const out: WarmEntry[] = [];
  for (const e of warm.seen.values()) {
    const score = e.n * Math.pow(0.5, (now - e.at) / warm.half_life_ms);
    const rank = (e.rank || e.n) * Math.pow(0.5, (now - e.at) / warm.rank_half_life_ms);
    if (eligible(warm, score, rank, e.pin === true)) out.push({ signature: e.signature, string: e.string, types: e.types.slice(), score, rank, tx: e.tx === true, pin: e.pin === true });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** An entry the driver would have built itself: the signature is exactly its types and text (connection.js build()). */
function wellFormed(e: any): e is WarmEntry {
  return e && typeof e.string === 'string' && e.string.length > 0 && e.string.length <= 16384
    && Array.isArray(e.types) && e.types.length > 0 && e.types.length <= 256
    && e.types.every((t: unknown) => Number.isInteger(t) && (t as number) >= 0)
    && typeof e.signature === 'string' && e.signature === e.types.join(',') + e.string
    && Number.isFinite(e.score) && e.score > 0;
}

/**
 * Seed a client's registry with `entries`, their scores decayed by `ageMs`. A
 * statement the client already remembers keeps its own count. Inserted lowest
 * score first, so if the registry is full the least used are the ones evicted
 * (the driver evicts the oldest-inserted). Returns how many were added.
 */
export function seedWarm(client: { options?: any }, entries: unknown[], ageMs = 0, now = performance.now()): number {
  const warm = client?.options?.warm;
  if (!warm?.seen || !Array.isArray(entries)) return 0;
  const decay = Math.pow(0.5, Math.max(0, ageMs) / warm.half_life_ms);
  const rankDecay = Math.pow(0.5, Math.max(0, ageMs) / warm.rank_half_life_ms);
  const ok = entries.filter(wellFormed)
    .map((e) => ({ ...e, score: e.score * decay, rank: (Number.isFinite(e.rank) && e.rank! > 0 ? e.rank! * rankDecay : e.score * decay) }))
    .filter((e) => eligible(warm, e.score, e.rank, e.pin === true))
    .sort((a, b) => a.score - b.score);
  let added = 0;
  for (const e of ok) {
    if (warm.seen.has(e.signature)) continue;
    warm.seen.set(e.signature, { signature: e.signature, string: e.string, types: e.types.slice(), n: e.score, rank: e.rank, at: now, tx: e.tx === true, pin: e.pin === true });
    added++;
    if (warm.seen.size > warm.track) warm.seen.delete(warm.seen.keys().next().value);
  }
  return added;
}

/** Write every warming pool's registry to `path`, atomically. Returns the statements written. */
export async function writeWarmSnapshot(path: string, nowMs = Date.now()): Promise<number> {
  const pools: Record<string, WarmEntry[]> = {};
  let n = 0;
  for (const [client, { pool }] of armedPools) {
    if (!client.options?.warm?.max) continue; // a pool the live cap has closed records nothing
    const entries = warmEntries(client);
    pools[pool] = (pools[pool] ?? []).concat(entries);
    n += entries.length;
  }
  if (n === 0) return 0;
  const { writeFile, rename } = await import('node:fs/promises');
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ v: SNAPSHOT_VERSION, at: nowMs, pools }), { mode: 0o600 });
  await rename(tmp, path);
  return n;
}

/**
 * Seed every armed pool from the snapshot at `path`. Null when there is none,
 * it is unreadable, or it is older than WARM_SNAPSHOT_MAX_AGE_MS: the pool then
 * starts with an empty registry, as it always did.
 */
export async function seedWarmFromSnapshot(path: string, nowMs = Date.now()): Promise<{ seeded: number; ageMs: number } | null> {
  let doc: any;
  try {
    const { readFile } = await import('node:fs/promises');
    doc = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
  if (doc?.v !== SNAPSHOT_VERSION || !Number.isFinite(doc.at) || typeof doc.pools !== 'object' || doc.pools === null) return null;
  const ageMs = Math.max(0, nowMs - doc.at);
  if (ageMs > WARM_SNAPSHOT_MAX_AGE_MS) return null;
  let seeded = 0;
  for (const [client, { pool }] of armedPools) seeded += seedWarm(client, doc.pools[pool] ?? [], ageMs);
  return { seeded, ageMs };
}
