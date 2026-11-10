import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';

// patches/postgres@3.4.9.patch, drain(): a socket drain hands the connection to
// the pool only when it is really idle.
//
// A new connection sends its warm-up batch (Parse + Describe + Sync for each
// statement its client used recently) in one write, before `initial`, the
// query that opened it. A batch bigger than the socket's buffer makes the
// write report a full buffer, so the socket fires `drain` once it has flushed,
// while the warm-up replies are still on their way. Stock drain() was
// `!query && onopen(connection)`: `query` is null during the warm-up, so the
// connection went to the pool, and with requests queued (a saturated pool)
// they were written behind the warm-up. The warm-up's last ReadyForQuery then
// resolved the first of them with an empty result, and every later reply went
// to the statement before it: a read answered with another read's rows, and a
// transaction whose last statement never resolved, its backend idle in
// transaction holding its locks. Prod 2026-11-10: 4 request-pool backends,
// each on a connection opened that second, sat idle in transaction 3-27 min
// (GET /v1/sandboxes/:id p50 up to 21 s).
//
// Proven through a proxy that delays every server byte by DELAY_MS (so the
// replies come after the client's write has flushed), one connection
// recycled by a 1 s idle_timeout, and a 1 MiB warm pad that makes the batch
// overrun the socket buffer.

const url = process.env.DATABASE_URL;
const DELAY_MS = 30;

type Up = Awaited<ReturnType<typeof Bun.connect>>;
let server: { port: number; stop(closeActive?: boolean): void } | undefined;
let proxied = '';
let admin: ReturnType<typeof postgres> | undefined;

beforeAll(async () => {
  if (!url) return;
  const target = new URL(url);
  const listener = Bun.listen<{ upstream?: Up; pending: Uint8Array[] }>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      async open(client) {
        client.data = { pending: [] };
        client.data.upstream = await Bun.connect({
          hostname: target.hostname,
          port: Number(target.port || 5432),
          socket: {
            data(_up, chunk) {
              const copy = new Uint8Array(chunk);
              setTimeout(() => client.write(copy), DELAY_MS);
            },
            close() { client.end(); },
            error() { client.end(); },
          },
        });
        for (const p of client.data.pending) client.data.upstream.write(p);
        client.data.pending = [];
      },
      data(client, chunk) {
        const copy = new Uint8Array(chunk);
        if (client.data.upstream) client.data.upstream.write(copy);
        else client.data.pending.push(copy);
      },
      close(client) { client.data.upstream?.end(); },
      error(client) { client.data.upstream?.end(); },
    },
  });
  server = listener;
  const u = new URL(url);
  u.hostname = '127.0.0.1';
  u.port = String(listener.port);
  proxied = u.toString();
  admin = postgres(url, { max: 1, ssl: false, onnotice: () => {} });
  await admin`create table if not exists warm_drain_probe (id int primary key, v text)`;
});

afterAll(async () => {
  if (!admin) return;
  await admin`drop table if exists warm_drain_probe`;
  await admin.end({ timeout: 2 });
  server?.stop(true);
});

const run = url ? test : test.skip;

type Warm = { eligible: number; sent: number; ok: number; failed: number; ms: number; pad?: number };

function client(warms: Warm[]) {
  const sql = postgres(proxied, {
    max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {},
    // 1 MiB of pad (the most the driver takes) in the warm-up's first
    // statement, so its write overruns the socket buffer even on loopback and
    // `drain` fires mid-warm-up: Bun's socket took 256 KiB at once on loopback
    // (no drain, and this test passed on the old driver); from 512 KiB write()
    // returned false and drain fired. Prod's batch goes over TLS with a 14 ms
    // round trip, where far less fills the buffer.
    warm_statements: 64, warm_min_per_min: 0, warm_pad_bytes: 1_048_576, onwarm: (s: Warm) => warms.push(s),
  } as any);
  (sql as any).options.shared.described = null;
  return sql;
}

const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, Bun.sleep(ms).then(() => { throw new Error(`${what} never settled in ${ms} ms (a reply went to the wrong statement)`); })]);

async function pid(sql: ReturnType<typeof postgres>): Promise<number> {
  const [{ p }] = await sql`select pg_backend_pid() as p`;
  return p;
}

/** The client's one connection closes after 1 s idle: the next query opens a new one, which warms. */
async function recycle(sql: ReturnType<typeof postgres>) {
  const before = await pid(sql);
  await Bun.sleep(1_500);
  return before;
}

/** Statements the client has used, so a new connection warms them. */
async function teach(sql: ReturnType<typeof postgres>) {
  for (let i = 0; i < 3; i++) {
    await sql`select ${1}::int as a`;
    await sql`select ${'t'}::text as b, ${2}::int as c`;
    await sql`select v from warm_drain_probe where id = ${1}`;
    await sql`select count(*)::int as n from warm_drain_probe where v = ${'x'}`;
  }
}

run('reads queued behind a warming connection each get their own rows', async () => {
  const warms: Warm[] = [];
  const sql = client(warms);
  try {
    await admin!`truncate warm_drain_probe`;
    await admin!`insert into warm_drain_probe (id, v) values (1, 'x'), (2, 'y')`;
    await teach(sql);
    const before = await recycle(sql);
    warms.length = 0;
    // The first opens the new connection (its `initial`); the rest queue behind it.
    const qs = Array.from({ length: 6 }, (_, i) => sql`select ${i}::int as i, pg_backend_pid() as p`);
    const got = await within(Promise.all(qs), 5_000, 'a queued read');
    expect(got.map((r: any) => r[0]?.i)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(got.every((r: any) => r[0].p !== before)).toBe(true); // a new connection
    expect(warms.length).toBeGreaterThan(0);                      // and it warmed, padded
    expect(warms[0]!.pad).toBeGreaterThan(0);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 20_000);

run('a transaction queued behind a warming connection ends, with every statement answered by its own reply', async () => {
  const warms: Warm[] = [];
  const sql = client(warms);
  try {
    await admin!`truncate warm_drain_probe`;
    await admin!`insert into warm_drain_probe (id, v) values (1, 'x'), (2, 'y')`;
    await teach(sql);
    await recycle(sql);
    warms.length = 0;
    const read = sql`select ${7}::int as seven`;
    // Shaped like the stalled prod transactions: a statement, then a pipelined batch.
    const tx = sql.begin(async (t) => {
      const [first] = await t`select v from warm_drain_probe where id = ${1} for update`;
      const batch = await Promise.all([
        t`update warm_drain_probe set v = ${'z'} where id = ${1} returning v`,
        t`select ${42}::int as answer`,
        t`select count(*)::int as n from warm_drain_probe where v = ${'y'}`,
      ]);
      return { first: first?.v, updated: batch[0][0]?.v, answer: batch[1][0]?.answer, n: batch[2][0]?.n };
    });
    const [r, t] = await within(Promise.all([read, tx]), 5_000, 'the transaction');
    expect(r[0]?.seven).toBe(7);
    expect(t).toEqual({ first: 'x', updated: 'z', answer: 42, n: 1 });
    expect((await admin!`select v from warm_drain_probe where id = 1`)[0]!.v).toBe('z'); // committed
    const [{ n }] = await admin!`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and state like 'idle in transaction%' and query like '%warm_drain_probe%'`;
    expect(n).toBe(0);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 20_000);
