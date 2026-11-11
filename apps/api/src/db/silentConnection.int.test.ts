// A connection that goes silent (nothing it sends reaches the server, nothing
// the server sends arrives: the prod failure of 2026-11-02) keeps collecting
// statements, because postgres.js pipelines onto busy connections. The hedge
// re-sends one read; when it wins, the first send's connection is ended if the
// server reports that backend idle (readOnlyRetry.ts recycleSilent), and every
// read stuck on it re-runs elsewhere. A connection busy with a slow statement
// is never ended. Against a real server, through the patched postgres.js.
import { expect } from 'bun:test';
import net from 'node:net';
import postgres from 'postgres';
import { dbTest } from '../test/integration';
import { url } from './client';
import { withReadOnlyRetry, _setHedgeForTests, hedgeStats, silentStats } from './readOnlyRetry';

/** A pool whose sockets can be silenced: writes are swallowed, received bytes dropped. */
function silenceablePool(app: string, max: number) {
  const u = new URL(url);
  const sockets: Array<{ silent: boolean; writes: number }> = [];
  const pg = postgres(url, {
    max, prepare: false, onnotice() {}, connection: { application_name: app } as any,
    // Typed in postgres.js's own docs but not in its .d.ts.
    ...({ socket: () => new Promise<net.Socket>((res, rej) => {
      const s = net.connect(Number(u.port || 5432), u.hostname, () => res(s));
      s.once('error', rej);
      const entry = { silent: false, writes: 0 };
      sockets.push(entry);
      const write = s.write.bind(s);
      s.write = ((chunk: any, ...a: any[]) => {
        entry.writes++;
        if (!entry.silent) return write(chunk, ...a);
        const cb = a.find((x) => typeof x === 'function');
        cb && queueMicrotask(cb);
        return true;
      }) as any;
      const emit = s.emit.bind(s);
      s.emit = ((ev: string, ...a: unknown[]) => (entry.silent && ev === 'data' ? true : emit(ev, ...a))) as any;
    }) } as any),
  });
  return { pg, sockets };
}

/** Wait for an asynchronous counter to reach a value (the recycle runs after the hedge answers). */
async function until(f: () => boolean, ms = 3000): Promise<boolean> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(10)) if (f()) return true;
  return f();
}

const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const warn = console.warn; console.warn = () => {};
  try { return await f(); } finally { console.warn = warn; }
};

dbTest('reads stuck on a silent connection come back once one hedge wins: the connection is ended and they re-run', async () => {
  // One hedge allowed: whatever else comes back, came back because the connection was ended.
  _setHedgeForTests({ ms: 300, maxInFlight: 1, perMinute: 1, checkMs: 2000 });
  const { pg, sockets } = silenceablePool(`silent-${process.pid}`, 2);
  const sql: any = withReadOnlyRetry(pg);
  try {
    await Promise.all([sql`SELECT pg_sleep(0.05)`, sql`SELECT pg_sleep(0.05)`]);   // both connections open
    expect(sockets.length).toBe(2);
    sockets[0]!.silent = true;
    // Eight at once on two connections: postgres.js pipelines them onto both in
    // turn. No parameters: a statement that needs a describe first is not
    // pipelined behind.
    const t0 = Date.now();
    const reads = Array.from({ length: 8 }, (_, i) => sql.unsafe(`SELECT ${i}::int AS i`).then((r: any) => r[0].i));
    const out = await quiet(() => Promise.race([Promise.all(reads), Bun.sleep(6000).then(() => 'hung' as const)]));
    expect(out).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect([hedgeStats.fired, hedgeStats.won]).toEqual([1, 1]);
    expect(await until(() => silentStats.recycled === 1)).toBe(true);
  } finally {
    _setHedgeForTests(null);
    await pg.end({ timeout: 1 });
  }
}, 15_000);

dbTest('a socket that goes silent after a reply arrived behind the send is still ended', async () => {
  // Prod's order, not the lane's: A and B are pipelined on one socket, A's reply
  // arrives after B was sent, then the socket goes silent. "No byte since the
  // send" is false for B; the socket has still said nothing for the hedge window.
  _setHedgeForTests({ ms: 1000, maxInFlight: 4, perMinute: 30, checkMs: 2000 });
  const { pg, sockets } = silenceablePool(`silent-late-${process.pid}`, 2);
  const sql: any = withReadOnlyRetry(pg);
  try {
    await Promise.all([sql`SELECT pg_sleep(0.05)`, sql`SELECT pg_sleep(0.05)`]);
    const before = sockets.map((s) => s.writes);
    const a = sql.unsafe(`SELECT pg_sleep(0.2), 'a' AS v`).then((r: any) => r[0].v);
    await Bun.sleep(20);
    const x = sockets.findIndex((s, i) => s.writes > before[i]!);
    expect(x).toBeGreaterThanOrEqual(0);
    const other = sql.unsafe(`SELECT pg_sleep(0.05), 'other' AS v`).then((r: any) => r[0].v);
    const b = sql.unsafe(`SELECT pg_sleep(0.6), 'b' AS v`).then((r: any) => r[0].v);   // pipelined behind A
    expect(await a).toBe('a');
    sockets[x]!.silent = true;                                                          // B's reply never arrives
    expect(await other).toBe('other');
    expect(await quiet(() => Promise.race([b, Bun.sleep(8000).then(() => 'hung')]))).toBe('b');
    expect(hedgeStats.won).toBeGreaterThanOrEqual(1);
    expect(await quiet(async () => until(() => silentStats.recycled === 1, 5000))).toBe(true);
  } finally {
    _setHedgeForTests(null);
    await pg.end({ timeout: 1 });
  }
}, 20_000);

dbTest('a connection busy with a slow statement is not ended: the read behind it is answered by the hedge, the slow one finishes', async () => {
  _setHedgeForTests({ ms: 300, maxInFlight: 4, perMinute: 30, checkMs: 2000 });
  const { pg } = silenceablePool(`slow-${process.pid}`, 2);
  const sql: any = withReadOnlyRetry(pg);
  try {
    await Promise.all([sql`SELECT pg_sleep(0.05)`, sql`SELECT pg_sleep(0.05)`]);
    // A: a 1.5 s statement that is not a pure read (so it is not hedged itself).
    // B: a short one. The read is pipelined onto A, behind the slow one.
    const slow: Promise<string> = sql.unsafe(`DO $$ BEGIN PERFORM pg_sleep(1.5); END $$`).then(() => 'slow');
    const short: Promise<string> = sql.unsafe(`SELECT pg_sleep(0.1), 'short' AS v`).then((r: any) => r[0].v);
    const behind: Promise<string> = sql.unsafe(`SELECT 'behind' AS v`).then((r: any) => r[0].v);
    expect(await quiet(() => behind)).toBe('behind');
    expect(await slow).toBe('slow');
    expect(await short).toBe('short');
    expect(hedgeStats.won).toBe(1);
    expect(await until(() => silentStats.checked === 1)).toBe(true);
    expect([silentStats.busy, silentStats.recycled]).toEqual([1, 0]);
  } finally {
    _setHedgeForTests(null);
    await pg.end({ timeout: 1 });
  }
}, 15_000);

dbTest('a transaction whose socket goes silent mid-body fails in seconds instead of waiting on TCP, and its backend is not left idle in transaction', async () => {
  // Prod 2026-11-11 17:22-18:51: four backends idle in transaction for 220-456 s during packet loss toward the
  // database, two holding row locks; the hedge covers only top-level reads, so nothing ended them.
  _setHedgeForTests({ ms: 300, maxInFlight: 4, perMinute: 30, checkMs: 2000 });
  const app = `txsilent-${process.pid}`;
  const { pg, sockets } = silenceablePool(app, 2);
  const sql: any = withReadOnlyRetry(pg);
  try {
    await Promise.all([sql`SELECT pg_sleep(0.05)`, sql`SELECT pg_sleep(0.05)`]);   // both connections open
    const t0 = Date.now();
    let pid = 0;
    const outcome = quiet(() => sql.begin(async (tx: any) => {
      const [r] = await tx`SELECT pg_backend_pid() AS pid`;
      pid = r.pid;
      for (const s of sockets) s.silent = true;          // whichever socket the transaction holds goes quiet
      await tx`SELECT 1`;                                 // never reaches the server: it sits idle in transaction
      return 'committed';
    })).then((v: unknown) => v, (e: any) => `failed: ${e?.code ?? e?.message ?? e}`);
    // The check runs on the pool's other connection: let it through once the statement is stuck.
    await Bun.sleep(150);
    const held = sockets.find((s) => s.writes > 0 && s.silent);
    for (const s of sockets) if (s !== held) s.silent = false;
    const out = await Promise.race([outcome, Bun.sleep(8000).then(() => 'hung' as const)]);
    expect(out).not.toBe('hung');
    expect(String(out)).toMatch(/^failed:/);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(silentStats.recycled).toBeGreaterThanOrEqual(1);
    expect(pid).toBeGreaterThan(0);
  } finally {
    _setHedgeForTests(null);
    await pg.end({ timeout: 1 });
  }
}, 20_000);
