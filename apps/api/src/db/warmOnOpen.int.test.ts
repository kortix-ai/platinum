import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';
import { applyWarmCap, armWarm, pinWarm, seedWarm, warmEntries, warmPinned } from './warmOnOpen';

// patches/postgres@3.4.9.patch, warm on open: a new connection prepares the
// statements its client used recently before it runs its first query, so a
// rare route does not pay a describe round trip per statement on whichever
// connection it lands on. Proven through a proxy that delays every server byte
// by DELAY_MS, with connections recycled by a 1 s idle_timeout inside one
// client (the remembered set lives on the client, not the connection).

const url = process.env.DATABASE_URL;
const DELAY_MS = 30;

type Up = Awaited<ReturnType<typeof Bun.connect>>;
let server: { port: number; stop(closeActive?: boolean): void } | undefined;
let proxied = '';
let admin: ReturnType<typeof postgres> | undefined;
// Set by a test: called with every client chunk; return 'end' or 'reset' to kill that socket.
let onClientBytes: ((chunk: Uint8Array) => 'end' | 'reset' | void) | null = null;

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
        const verdict = onClientBytes?.(copy);
        if (verdict) {
          client.data.upstream?.end();
          verdict === 'reset' ? client.terminate() : client.end();
          return;
        }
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
  await admin`create table if not exists warm_probe (id int primary key, v text, doc jsonb, tags text[], at timestamptz, ok boolean, big bigint)`;
  await admin`create table if not exists warm_doomed (id int primary key)`;
});

afterAll(async () => {
  if (!admin) return;
  await admin`drop table if exists warm_probe`;
  await admin`drop table if exists warm_doomed`;
  await admin.end({ timeout: 2 });
  server?.stop(true);
});

const run = url ? test : test.skip;

type Warm = { eligible: number; sent: number; ok: number; failed: number; ms: number };
// Described types (describedTypes.int.test.ts) also take the describe round
// trips out of a cold connection; off where a test measures warm-up alone.
const noDescribed = <T>(sql: T): T => { (sql as any).options.shared.described = null; return sql; };

function client(warm: number, warms: Warm[] = []) {
  const sql = postgres(proxied, {
    max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {},
    warm_statements: warm, warm_min_per_min: 0, onwarm: (s: Warm) => warms.push(s),
  } as any);
  return noDescribed(sql);
}

// Shaped like vol/rootVolume.ts assertSingleWriter: a lock, a row lock, four
// parameterized reads and an update, all sent before anything is awaited.
async function writerTx(sql: ReturnType<typeof postgres>, tag: string) {
  await sql.begin(async (tx) => {
    const sent: Promise<unknown>[] = [];
    const send = (q: any) => { sent.push(q); q.catch(() => {}); return q; };
    send(tx`select pg_advisory_xact_lock(hashtext(${'warm:' + tag}))`);
    send(tx`select 1 from warm_probe where id in (${1}, ${2}) order by id for no key update`);
    send(tx`select v from warm_probe where id = ${1}`);
    send(tx`select id, v from warm_probe where id = ${2} and v is not null`);
    send(tx`select count(*) from warm_probe where v = ${'x'}`);
    send(tx`select max(id) from warm_probe where id > ${0}`);
    send(tx`update warm_probe set v = ${'y'} where id = ${2} and v <> ${'never'}`);
    await Promise.all(sent);
  });
}

async function pid(sql: ReturnType<typeof postgres>): Promise<number> {
  const [{ p }] = await sql`select pg_backend_pid() as p`;
  return p;
}

// How many times `work` sent to the server, which is its round trips. It reads the wire and not the
// clock: elapsed time over DELAY_MS read 5.8 for 3 on a busy CI runner and failed a PR that had not
// touched this code.
async function sends(work: () => Promise<unknown>): Promise<number> {
  let n = 0;
  onClientBytes = () => { n++; };
  try {
    await work();
  } finally {
    onClientBytes = null;
  }
  return n;
}

// The client's single connection closes after 1 s idle; the next query opens a new one.
async function recycle(sql: ReturnType<typeof postgres>, before: number) {
  await Bun.sleep(1500);
  const after = await pid(sql);
  expect(after).not.toBe(before);
}

async function seed() {
  await admin!`truncate warm_probe`;
  await admin!`insert into warm_probe (id, v) values (1, 'x'), (2, 'y')`;
}

// The TCP window primer: warm_pad_bytes of comment ride the warm-up's first SET,
// so a new socket's window opens before it serves anyone (prod 2026-11-08: a
// 180 KB statement took 51-77 ms on a fresh connection, 14-19 after one like it).
run('the warm-up carries the TCP window primer: a padded SET the server accepts, before the first query', async () => {
  await seed();
  const opened = async (pad: number) => {
    const warms: (Warm & { pad?: number })[] = [];
    const sql = noDescribed(postgres(proxied, {
      max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {},
      warm_statements: 256, warm_min_per_min: 0, warm_pad_bytes: pad, onwarm: (s: Warm) => warms.push(s),
    } as any));
    try {
      await writerTx(sql, `pad${pad}`);              // the client learns what to warm
      const before = await pid(sql);
      await Bun.sleep(1500);                           // idle_timeout recycles the connection
      const chunks: Uint8Array[] = [];
      onClientBytes = (chunk) => { chunks.push(chunk); };
      let after = 0;
      try { after = await pid(sql); } finally { onClientBytes = null; }
      expect(after).not.toBe(before);
      await writerTx(sql, `pad${pad}-after`);        // and the warmed connection still serves a transaction
      return { wire: Buffer.concat(chunks).toString('utf8'), warm: warms.at(-1)! };
    } finally {
      await sql.end({ timeout: 2 });
    }
  };
  const off = await opened(0);
  const on = await opened(64 * 1024);
  expect(off.warm).toMatchObject({ pad: 0, failed: 0 });
  // ' /*' + 64 KiB + '*/': accepted by the server, and every warmed statement still prepared.
  expect(on.warm).toMatchObject({ pad: 64 * 1024 + 5, failed: 0 });
  expect(on.warm.ok).toBe(on.warm.sent);
  expect(on.warm.sent).toBeGreaterThan(0);
  // Inspect the actual SET sent before the first query. Total traffic also
  // includes generated statement names, whose lengths differ between clients;
  // subtracting those totals intermittently undercounts a complete primer.
  const primer = ' /*' + 'x'.repeat(64 * 1024) + '*/';
  expect(off.wire).not.toContain(primer);
  expect(on.wire).toContain('SET lock_timeout = 5' + primer + '\0');
}, 30_000); // two recycles through a proxy delaying every server byte 30 ms, 1.5 s idle each: past bun's 5 s
            // default on a loaded runner (Dev deploy-cp 42475428220 at 65bc6de94)

run('a recycled connection runs a rare transaction at warm speed, not ~2 round trips per statement', async () => {
  await seed();
  const timeOnNewConnection = async (warm: number) => {
    const warms: Warm[] = [];
    const sql = client(warm, warms);
    try {
      const first = await pid(sql);
      await writerTx(sql, 'a'); // runs (and is remembered) on connection 1
      await recycle(sql, first); // connection 2 is open and idle, warm-up done
      return { rt: await sends(() => writerTx(sql, 'b')), warms };
    } finally {
      await sql.end({ timeout: 2 });
    }
  };
  const cold = await timeOnNewConnection(0);
  const warm = await timeOnNewConnection(256);
  // Stock: each of the 7 parameterized statements describes first (~20 round trips).
  expect(cold.rt).toBeGreaterThan(10);
  // Warm: BEGIN rides with the body, the body pipelines, then COMMIT.
  expect(warm.rt).toBeLessThan(4);
  expect(cold.warms).toEqual([]);
  expect(warm.warms.length).toBe(1);
  expect(warm.warms[0].failed).toBe(0);
  expect(warm.warms[0].ok).toBeGreaterThanOrEqual(7);
}, 30_000);

// A RARE TENANT'S CREATE PATH. Kortix's mounted creates ran about 0.5 a minute
// on prod 2026-11-07, under the default rate floor of 1 a minute, so their
// pinned statements were never warmed and wm_insert paid ~200 ms on every
// recycled connection. A pinned statement used once is warmed; an unpinned one
// used once is not, which keeps the server memory cap for everything else.
run('a pinned transaction used once runs warm on a recycled connection; an unpinned one stays cold', async () => {
  await seed();
  const onNewConnection = async (pinned: boolean) => {
    const sql = noDescribed(postgres(proxied, {
      max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {},
      warm_statements: 256, warm_pinned: warmPinned,   // the default warm_min_per_min: 1 a minute
    } as any));
    try {
      const first = await pid(sql);
      if (pinned) await pinWarm(() => writerTx(sql, 'p'));
      else await writerTx(sql, 'u');
      await recycle(sql, first);
      return await sends(() => writerTx(sql, 'q'));
    } finally {
      await sql.end({ timeout: 2 });
    }
  };
  expect(await onNewConnection(false)).toBeGreaterThan(10);
  expect(await onNewConnection(true)).toBeLessThan(4);
}, 30_000);

// The rule lives twice: the driver's warmList decides what a connection warms,
// and warmEntries/seedWarm decide what survives a swap. A rare pinned statement
// must pass both, or a swap drops what the driver would have warmed.
run('a rare pinned transaction survives a swap: the seeded client runs it warm on its first connection', async () => {
  await seed();
  const opts = { max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {}, warm_statements: 256, warm_pinned: warmPinned } as any;
  const old = postgres(proxied, opts);   // the default warm_min_per_min: 1 a minute
  let entries: ReturnType<typeof warmEntries>;
  try {
    await pinWarm(() => writerTx(old, 'p'));   // once: under the rate floor
    entries = warmEntries(old);
  } finally {
    await old.end({ timeout: 2 });
  }
  expect(entries.length).toBeGreaterThanOrEqual(7);
  expect(entries.every((e) => e.pin)).toBe(true);
  const sql = postgres(proxied, opts);
  try {
    expect(seedWarm(sql as any, entries)).toBe(entries.length);
    await pid(sql);   // the first connection opens, and warms, here
    expect(await sends(() => writerTx(sql, 'q'))).toBeLessThan(4);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

run('a warmed statement binds jsonb, arrays, timestamps, booleans and bigints exactly like a cold one', async () => {
  await seed();
  const sql = client(256);
  try {
    const doc = { a: 1, nested: { b: [1, 'two'] } };
    const at = new Date('2026-10-31T10:00:00.000Z');
    const write = (id: number) => sql`
      insert into warm_probe (id, v, doc, tags, at, ok, big)
      values (${id}, ${'v' + id}, ${sql.json(doc)}, ${['x', 'y']}, ${at}, ${true}, ${9007199254740993n as any})`;
    const read = (id: number) => sql`select v, doc, tags, at, ok, big from warm_probe where id = ${id}`;
    const first = await pid(sql);
    await write(10);
    const [cold] = await read(10);
    await recycle(sql, first);
    await write(11);
    const [warm] = await read(11);
    expect(warm.v).toBe('v11');
    expect({ ...warm, v: null }).toEqual({ ...cold, v: null });
    expect(warm.doc).toEqual(doc);
    expect(warm.at.toISOString()).toBe(at.toISOString());
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

// THE REGISTRY ACROSS A RESTART (warmOnOpen.ts). A new process used to start
// with an empty registry, so the connections a blue-green swap opens all at once
// warmed nothing and served creates cold for one connection lifetime (prod
// 2026-11-05 07:03:47: eligible=1-2 on 15 new connections, create p50 x2 for
// 10-15 min). Seeded from the previous process's registry, the FIRST
// connection is already warm.
run('a client seeded from another client\'s registry runs the rare transaction warm on its first connection', async () => {
  await seed();
  await admin!`create table if not exists warm_doomed (id int primary key)`;
  // The outgoing process: it ran the transaction, so its registry holds it.
  const old = client(256);
  let entries: ReturnType<typeof warmEntries>;
  try {
    await writerTx(old, 'p');
    await old`select id from warm_doomed where id = ${1}`;
    entries = warmEntries(old);
  } finally {
    await old.end({ timeout: 2 });
  }
  expect(entries.length).toBeGreaterThanOrEqual(8);
  await admin!`drop table warm_doomed`; // the new release's migration dropped a table the old one read

  const firstConnection = async (seeded: boolean) => {
    const warms: Warm[] = [];
    const sql = client(256, warms);
    try {
      const added = seeded ? seedWarm(sql as any, entries) : 0;
      await pid(sql); // the pool's first connection opens (and warms) here
      return { rt: await sends(() => writerTx(sql, seeded ? 'q' : 'r')), warms, added };
    } finally {
      await sql.end({ timeout: 2 });
    }
  };
  const cold = await firstConnection(false);
  const warm = await firstConnection(true);
  console.log(`[warm-seed] first connection: empty registry ${cold.rt} RT, seeded ${warm.rt} RT `
    + `(warm-up ok=${warm.warms[0]?.ok} failed=${warm.warms[0]?.failed}, ${DELAY_MS} ms per server reply)`);
  expect(cold.warms).toEqual([]); // an empty registry: nothing to warm, as before
  expect(cold.rt).toBeGreaterThan(10);
  expect(warm.added).toBe(entries.length);
  expect(warm.warms.length).toBe(1);
  expect(warm.warms[0].failed).toBe(1); // only the statement on the dropped table
  expect(warm.warms[0].ok).toBeGreaterThanOrEqual(7);
  expect(warm.rt).toBeLessThan(4);
  await admin!`create table if not exists warm_doomed (id int primary key)`;
}, 30_000);

run('a statement that no longer parses fails alone; the rest of the batch is warm and the connection serves', async () => {
  await seed();
  await admin!`create table if not exists warm_doomed (id int primary key)`;
  const warms: Warm[] = [];
  const sql = client(256, warms);
  try {
    const first = await pid(sql);
    await sql`select id from warm_doomed where id = ${1}`;
    await writerTx(sql, 'c');
    await admin!`drop table warm_doomed`; // a migration between the two connections
    await recycle(sql, first);
    expect(warms.length).toBe(1);
    expect(warms[0].failed).toBe(1);
    expect(warms[0].ok).toBeGreaterThanOrEqual(7);
    expect(await sends(() => writerTx(sql, 'd'))).toBeLessThan(4);
    // A postgres.js query runs when its own then() is called; settle it explicitly.
    const err = await sql`select id from warm_doomed where id = ${1}`.then(() => null, (e: Error) => e);
    expect(String(err?.message)).toMatch(/warm_doomed/);
  } finally {
    await sql.end({ timeout: 2 });
    await admin!`create table if not exists warm_doomed (id int primary key)`;
  }
}, 30_000);

run('a Parse queued behind a migration lock gives up after lock_timeout instead of holding the connection', async () => {
  await seed();
  const warms: Warm[] = [];
  const sql = client(256, warms);
  const locker = postgres(url!, { max: 1, ssl: false, onnotice: () => {} });
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  try {
    const first = await pid(sql);
    await sql`select id from warm_doomed where id = ${1}`;
    // An ALTER-style lock on warm_doomed, held until released.
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const lockTx = locker.begin(async (tx) => {
      await tx`lock table warm_doomed in access exclusive mode`;
      locked();
      await held;
    });
    await isLocked;
    await Bun.sleep(1500); // connection 1 closes idle
    const t0 = performance.now();
    const [{ p }] = await sql`select pg_backend_pid() as p`; // opens connection 2, which warms
    const ms = performance.now() - t0;
    expect(p).not.toBe(first);
    expect(warms.length).toBe(1);
    expect(warms[0].failed).toBe(1); // only the statement on the locked table
    // Startup + type fetch + warm-up + the query: a handful of round trips, not a lock wait.
    expect(ms).toBeLessThan(15 * DELAY_MS + 500);
    release();
    await lockTx;
    // The session's lock_timeout is back to its default after the warm-up.
    const [{ lt }] = await sql`select current_setting('lock_timeout') as lt`;
    expect(lt).toBe('0');
  } finally {
    release?.();
    await locker.end({ timeout: 2 });
    await sql.end({ timeout: 2 });
  }
}, 30_000);

for (const how of ['end', 'reset'] as const) {
  run(`a socket that dies during the warm-up (${how}) reconnects and runs the first query exactly once`, async () => {
    await seed();
    const warms: Warm[] = [];
    const sql = client(256, warms);
    try {
      const first = await pid(sql);
      await writerTx(sql, 'e');
      await sql`insert into warm_probe (id, v) values (${100}, ${'seed'})`;
      await Bun.sleep(1500); // connection 1 closes idle
      let killed = 0;
      onClientBytes = (chunk) => {
        // The warm-up batch opens with a simple-query SET lock_timeout.
        if (killed === 0 && Buffer.from(chunk).includes('SET lock_timeout')) { killed++; return how; }
      };
      // A write as the query that opens the connection: it must run once, on the next socket.
      const [row] = await sql`insert into warm_probe (id, v) values (${101}, ${'once'}) returning id`;
      onClientBytes = null;
      expect(killed).toBe(1);
      expect(row.id).toBe(101);
      const [{ n }] = await admin!`select count(*)::int as n from warm_probe where id = 101`;
      expect(n).toBe(1);
      expect(await pid(sql)).not.toBe(first);
      // The socket after a failed warm-up skips it once, so warm-ups cannot loop.
      expect(warms.length).toBe(0);
    } finally {
      onClientBytes = null;
      await sql.end({ timeout: 2 });
    }
  }, 30_000);
}

run('pipelined transactions on warmed connections never share a backend: a locked read-modify-write loses nothing', async () => {
  // Bursts through a 4-connection pool with 1 s idle closes between them, so
  // every burst opens connections that warm up while other work is queued.
  const warms: Warm[] = [];
  const small = postgres(url!, {
    max: 4, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {},
    warm_statements: 256, warm_min_per_min: 0, onwarm: (s: Warm) => warms.push(s),
  } as any);
  try {
    await small`create table if not exists warm_counter (id int primary key, n int not null, doc jsonb)`;
    await small`insert into warm_counter (id, n, doc) values (1, 0, '{}') on conflict (id) do update set n = 0, doc = '{}'`;
    const ROUNDS = 6, PER = 30;
    const round = (r: number) => Promise.all(Array.from({ length: PER }, (_, k) => small.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${424243})`;
      const [{ n }] = await tx`select n from warm_counter where id = ${1}`;
      await tx`update warm_counter set n = ${n + 1}, doc = ${small.json({ r, k })} where id = ${1}`;
      const [{ d }] = await tx`select doc->>'k' as d from warm_counter where id = ${1} and n = ${n + 1}`;
      expect(d).toBe(String(k)); // read our own write, in our own transaction
    })));
    for (let r = 0; r < ROUNDS; r++) {
      await round(r);
      await Bun.sleep(1200); // all four close idle; the next burst opens warmed ones
    }
    const [{ n }] = await small`select n from warm_counter where id = ${1}`;
    expect(n).toBe(ROUNDS * PER);
    expect(warms.length).toBeGreaterThan(ROUNDS - 1);
    expect(warms.every((w) => w.failed === 0)).toBe(true);
  } finally {
    await small`drop table if exists warm_counter`;
    await small.end({ timeout: 2 });
  }
}, 30_000);

run('by default only statements in steady use are warmed: one used once is not', async () => {
  await seed();
  const warms: Warm[] = [];
  const sql = postgres(proxied, {
    max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {},
    warm_statements: 256, onwarm: (s: Warm) => warms.push(s),
  } as any);
  try {
    const first = await pid(sql);
    await sql`select v from warm_probe where id = ${1}`; // once
    for (let i = 0; i < 12; i++) await sql`select id from warm_probe where v = ${'x'}`; // ~1 min of use at 1/min, at once
    await recycle(sql, first);
    expect(warms.length).toBe(1);
    expect(warms[0].sent).toBe(1); // the twelve-times statement only
    expect(warms[0].eligible).toBe(1);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

run('an armed pool warms only while the live cap (limits.db_warm_on_open) is open', async () => {
  await seed();
  const warms: Warm[] = [];
  const sql = armWarm(client(256, warms));
  try {
    let p = await pid(sql);
    for (let i = 0; i < 3; i++) await sql`select v from warm_probe where id = ${1}`;
    await recycle(sql, p);
    expect(warms.length).toBe(0); // armed, cap never applied: what a script importing db/client does
    p = await pid(sql);
    applyWarmCap(128);
    await recycle(sql, p);
    expect(warms.length).toBe(1); // opened
    expect(warms[0].ok).toBeGreaterThanOrEqual(1);
    p = await pid(sql);
    applyWarmCap(0);
    await recycle(sql, p);
    expect(warms.length).toBe(1); // closed again: the next connection did not warm
  } finally {
    applyWarmCap(0);
    await sql.end({ timeout: 2 });
  }
}, 30_000);

// Ranking (prod 2026-10-31: 296-322 statements eligible, the top 32 by use were
// polls and heartbeats every connection prepares within seconds anyway).
/** What the warm-up prepared on this session, read from the server (max: 1, so it is the warmed one).
 *  Deterministic where a round-trip count is not: CI 2026-11-03 measured a warmed first run at
 *  1.66 round trips against a 1.6 bound (30 ms per round trip leaves ~18 ms for runner jitter). */
async function preparedOn(sql: ReturnType<typeof postgres>, like: string): Promise<boolean> {
  const [r] = await sql.unsafe(`select count(*)::int as n from pg_prepared_statements where statement like $1`, [`%${like}%`]) as any[];
  return Number(r?.n ?? 0) > 0;
}

run('a statement used above warm_max_per_min is left to warm itself; one inside the band is warmed', async () => {
  await seed();
  const warms: Warm[] = [];
  const sql = postgres(proxied, {
    max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {},
    warm_statements: 256, warm_min_per_min: 0, warm_max_per_min: 1, // band: score <= ~7.2
    onwarm: (s: Warm) => warms.push(s),
  } as any);
  try {
    const p = await pid(sql);
    for (let i = 0; i < 20; i++) await sql`select v from warm_probe where id = ${1}`; // hot: above the band
    for (let i = 0; i < 2; i++) await sql`select id from warm_probe where v = ${'x'}`; // in the band
    await recycle(sql, p);
    expect(warms.length).toBe(1);
    expect(warms[0].eligible).toBe(1);
    expect(warms[0].sent).toBe(1);
    // The band statement is prepared on the new session; the hot one is not.
    expect(await preparedOn(sql, 'select id from warm_probe where v = $1')).toBe(true);
    expect(await preparedOn(sql, 'select v from warm_probe where id = $1')).toBe(false);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

// More transaction statements are in use than the cap holds, so the order among
// them decides which stay warm. By the last few minutes' use, a pause in one
// tenant's traffic dropped the create's statements (prod 2026-11-06 02:40:
// same-org create 500 -> 650 ms, all of it inside the transaction).
run('with a tight cap, the transaction statement used most over hours beats one busy for a few minutes', async () => {
  await seed();
  const warms: Warm[] = [];
  const sql = postgres(proxied, {
    max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {},
    warm_statements: 1, warm_min_per_min: 0, onwarm: (s: Warm) => warms.push(s),
  } as any);
  try {
    const p = await pid(sql);
    await sql.begin(async (tx) => {
      await tx`select id from warm_probe where v = ${'steady'}`;
      await tx`select v from warm_probe where id = ${1}`;
    });
    const entry = (like: string) => [...(sql as any).options.warm.seen.values()].find((e: any) => e.string.includes(like));
    Object.assign(entry('where v = $1'), { n: 8, rank: 400 }); // quiet now, the create's insert
    Object.assign(entry('where id = $1'), { n: 40, rank: 40 }); // a burst in the last minutes
    await recycle(sql, p);
    expect(warms.length).toBe(1);
    expect(warms[0].sent).toBe(1);
    expect(warms[0].eligible).toBe(2);
    expect(await preparedOn(sql, 'select id from warm_probe where v = $1')).toBe(true);
    expect(await preparedOn(sql, 'select v from warm_probe where id = $1')).toBe(false);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

// The same night's second lesson: the commit path outranked the create on the
// slow count too, so what a person waits on is pinned, not ranked.
run('with a tight cap, a statement run for a person beats a transaction statement used far more', async () => {
  await seed();
  const warms: Warm[] = [];
  const sql = postgres(proxied, {
    max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {},
    warm_statements: 1, warm_min_per_min: 0, warm_pinned: warmPinned, onwarm: (s: Warm) => warms.push(s),
  } as any);
  try {
    const p = await pid(sql);
    for (let i = 0; i < 12; i++) {
      await sql.begin(async (tx) => { await tx`select v from warm_probe where id = ${1}`; }); // the busy path
    }
    await pinWarm(() => sql.begin(async (tx) => {
      // Pipelined like the spawn transaction's reads: the mark must survive the queue.
      await Promise.all([tx`select id from warm_probe where v = ${'pinned'}`, tx`select 1 from warm_probe where id = ${2}`]);
    }));
    const pinned = [...(sql as any).options.warm.seen.values()].filter((e: any) => e.pin).map((e: any) => e.string);
    expect(pinned.length).toBe(2);
    await recycle(sql, p);
    expect(warms[0].sent).toBe(1);
    expect(await preparedOn(sql, 'select v from warm_probe where id = $1')).toBe(false);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

run('the long-run rank keeps counting while the use rate decays', async () => {
  await seed();
  const sql = postgres(proxied, {
    max: 1, ssl: false, prepare: true, onnotice: () => {}, warm_statements: 8, warm_min_per_min: 0,
  } as any);
  try {
    const warm = (sql as any).options.warm;
    warm.half_life_ms = 1; // the rate forgets between statements; the rank must not
    for (let i = 0; i < 6; i++) await sql`select v from warm_probe where id = ${1}`;
    const e = [...warm.seen.values()].find((x: any) => x.string.includes('where id = $1')) as any;
    expect(e.n).toBeLessThan(2);
    expect(e.rank).toBeGreaterThan(5);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

run('with a tight cap, a statement run inside a transaction is warmed before a busier one outside', async () => {
  await seed();
  const warms: Warm[] = [];
  const sql = postgres(proxied, {
    max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {},
    warm_statements: 1, warm_min_per_min: 0, onwarm: (s: Warm) => warms.push(s),
  } as any);
  try {
    const p = await pid(sql);
    for (let i = 0; i < 10; i++) await sql`select v from warm_probe where id = ${1}`; // outside, busier
    await sql.begin(async (tx) => { await tx`select id from warm_probe where v = ${'y'}`; }); // inside, once
    await recycle(sql, p);
    expect(warms.length).toBe(1);
    expect(warms[0].sent).toBe(1);
    expect(warms[0].eligible).toBe(2);
    // The transaction's statement is prepared on the new session; the busier one is not.
    expect(await preparedOn(sql, 'select id from warm_probe where v = $1')).toBe(true);
    expect(await preparedOn(sql, 'select v from warm_probe where id = $1')).toBe(false);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);
