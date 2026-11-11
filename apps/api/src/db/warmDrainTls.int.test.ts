import { afterAll, beforeAll, expect, test } from 'bun:test';
import net from 'node:net';
import postgres from 'postgres';

// patches/postgres@3.4.9.patch, drain(): a socket drain must not hand a connection
// that is still warming up to the pool.
//
// On prod the control plane reaches Postgres over TLS, and Bun's TLS socket
// reports backpressure from a 64 KiB write: write() returns false and 'drain'
// fires a tick later, before the server has answered. Every new connection
// sends its warm-up (Parse + Describe + Sync for up to 64 statements) in one
// write ahead of `initial`, the query that opened it, so 'drain' fires while
// it is warming. Stock drain() is `!query && onopen(connection)`, and `query`
// is null during the warm-up: with requests queued (a busy pool) onopen
// writes them behind the warm-up. The warm-up's last ReadyForQuery then
// resolves the first of them with an EMPTY result and every later reply goes
// to the statement before it: reads return another read's rows. If that
// socket dies during the warm-up, the statements it had sent stay in `sent`
// and the reconnected socket's first reply leaves the connection waiting on
// one of them for good: idle at the server, busy in the pool, past
// max_lifetime. Prod 2026-11-10 18:02-19:39: 21 request-pool connections
// wedged that way, each idle for exactly its age; the pool ran on a handful
// and GET /v1/sandboxes/:id p50 reached 23 s while the database sat idle.
//
// The plain TCP sockets of CI and Dev take ~1 MiB before they push back, so
// nothing here showed it. These tests connect over real TCP to a real Postgres
// and make the socket's write() behave the way Bun's TLS socket does.

const url = process.env.DATABASE_URL;
const run = url ? test : test.skip;
const TLS_LIKE_BACKPRESSURE = 64 * 1024;

let admin: ReturnType<typeof postgres> | undefined;

beforeAll(async () => {
  if (!url) return;
  admin = postgres(url, { max: 1, ssl: false, onnotice: () => {} });
  await admin`create table if not exists warm_tls_probe (id int primary key, v text)`;
  await admin`truncate warm_tls_probe`;
  await admin`insert into warm_tls_probe (id, v) values (1, 'one'), (2, 'two'), (3, 'three')`;
});

afterAll(async () => {
  if (!admin) return;
  await admin`drop table if exists warm_tls_probe`;
  await admin.end({ timeout: 2 });
});

type Sock = net.Socket & { ptKill?: boolean };

/**
 * A connected TCP socket to the test database whose write() reports
 * backpressure like Bun's TLS socket: false from 64 KiB, 'drain' a tick later.
 * `dieOnWarm`: the next warm-up never reaches the server: from that write on
 * the socket takes bytes and delivers none, reports backpressure (as Bun's TLS
 * socket would for a write that size), and closes 20 ms later. A 3 ms timer on
 * a socket that did deliver lost the race to CI's local Postgres, which had
 * answered the whole warm-up by then.
 */
function tlsLike(state: { dieOnWarm: boolean; sockets: number }) {
  const u = new URL(url!);
  return () => new Promise<Sock>((resolve, reject) => {
    const s = net.connect(Number(u.port || 5432), u.hostname) as Sock;
    s.once('error', reject);
    s.once('connect', () => {
      state.sockets++;
      const write = s.write.bind(s) as (b: any, ...a: any[]) => boolean;
      (s as any).write = (buf: any, ...rest: any[]) => {
        const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
        if (state.dieOnWarm && b.includes('SET lock_timeout')) {
          state.dieOnWarm = false;
          (s as any).ptDying = true;
          setImmediate(() => s.emit('drain'));
          setTimeout(() => s.destroy(), 20);
          return false;
        }
        if ((s as any).ptDying) return true;   // the dying socket swallows what is written to it
        const ok = write(b, ...rest);
        if (b.length >= TLS_LIKE_BACKPRESSURE) {
          setImmediate(() => s.emit('drain'));
          return false;
        }
        return ok;
      };
      resolve(s);
    });
  });
}

function client(state: { dieOnWarm: boolean; sockets: number }, warms: unknown[]) {
  const sql = postgres(url!, {
    max: 1, ssl: false, prepare: true, idle_timeout: 1, max_lifetime: 3, onnotice: () => {},
    socket: tlsLike(state) as any,
    // The pad rides the warm-up's first statement: with it the warm-up write is
    // over 64 KiB whatever the statements are, as prod's 64-statement batches are.
    warm_statements: 64, warm_min_per_min: 0, warm_pad_bytes: TLS_LIKE_BACKPRESSURE, onwarm: (s: unknown) => warms.push(s),
  } as any);
  (sql as any).options.shared.described = null;
  return sql;
}

const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, Bun.sleep(ms).then(() => { throw new Error(`${what}: no answer in ${ms} ms`); })]);

const read = (sql: ReturnType<typeof postgres>, id: number) => sql`select v from warm_tls_probe where id = ${id}`.then((r: any) => r[0]?.v ?? '(empty)');

/** Statements the client has used, so a new connection warms them; then the connection closes (1 s idle). */
async function teachAndRecycle(sql: ReturnType<typeof postgres>) {
  for (let i = 0; i < 3; i++) {
    await read(sql, 1);
    await sql`select ${'t'}::text as t, ${2}::int as n`;
    await sql.begin(async (tx) => { await tx`select v from warm_tls_probe where id = ${2} for update`; });
  }
  await Bun.sleep(1_500);
}

run('reads queued behind a warming connection each get their own row', async () => {
  const state = { dieOnWarm: false, sockets: 0 };
  const warms: unknown[] = [];
  const sql = client(state, warms);
  try {
    await teachAndRecycle(sql);
    warms.length = 0;
    // The first opens the new connection (its `initial`); the rest queue behind it.
    const got = await within(Promise.all([read(sql, 1), read(sql, 2), read(sql, 3), read(sql, 1)]), 5_000, 'a queued read');
    expect(got).toEqual(['one', 'two', 'three', 'one']);
    expect(warms.length).toBeGreaterThan(0); // the connection did warm, past 64 KiB
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 20_000);

run('a transaction queued behind a warming connection answers each statement with its own reply', async () => {
  const state = { dieOnWarm: false, sockets: 0 };
  const sql = client(state, []);
  try {
    await teachAndRecycle(sql);
    const first = read(sql, 3);
    const tx = sql.begin(async (t) => {
      const [a] = await t`select v from warm_tls_probe where id = ${1} for update`;
      const [b, c] = await Promise.all([read(t as any, 2), t`select ${42}::int as answer`]);
      return [a?.v, b, (c as any)[0]?.answer];
    });
    const [r, t] = await within(Promise.all([first, tx]), 5_000, 'the transaction');
    expect(r).toBe('three');
    expect(t).toEqual(['one', 'two', 42]);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 20_000);

run('a socket that dies during the warm-up leaves no statement waiting forever', async () => {
  const state = { dieOnWarm: false, sockets: 0 };
  const sql = client(state, []);
  try {
    await teachAndRecycle(sql);
    state.dieOnWarm = true;   // the next connection's warm-up socket closes before any answer
    const reads = [read(sql, 1), read(sql, 2), read(sql, 3)].map((p) => p.then((v) => v, (e: any) => `error:${e?.code ?? e?.message ?? e}`));
    // Every read settles (its own row, or an error it can retry), well inside max_lifetime + slack.
    const got = await within(Promise.all(reads), 8_000, 'a read sent on the dead socket');
    for (const [i, v] of got.entries()) {
      if (!String(v).startsWith('error:')) expect(v).toBe(['one', 'two', 'three'][i]);
    }
    // And the pool still serves: the connection was not left counted busy.
    expect(await within(read(sql, 2), 5_000, 'a read after the dead socket')).toBe('two');
    expect(state.sockets).toBeGreaterThanOrEqual(3); // learn, the dead one, the replacement
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);
