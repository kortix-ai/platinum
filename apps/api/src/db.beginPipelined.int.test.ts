import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';

// patches/postgres@3.4.9.patch: BEGIN goes out with the transaction's
// first statements instead of a round trip ahead of them. Proven through a
// proxy that delays everything the server sends by DELAY_MS: a transaction of
// one statement then takes two round trips (statement + COMMIT), not three.
// BEGIN and the statements written before its reply share one Sync, so a
// refused BEGIN runs none of them (the tests at the end).

const url = process.env.DATABASE_URL;
const DELAY_MS = 60;

let server: { port: number; stop(closeActive?: boolean): void } | undefined;
let sql: ReturnType<typeof postgres> | undefined;

beforeAll(async () => {
  if (!url) return;
  const target = new URL(url);
  // TCP proxy: client bytes pass straight through, server bytes wait DELAY_MS.
  const listener = Bun.listen<{ upstream?: Awaited<ReturnType<typeof Bun.connect>>; pending: Uint8Array[] }>({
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
  const proxied = new URL(url);
  proxied.hostname = '127.0.0.1';
  proxied.port = String(listener.port);
  sql = postgres(proxied.toString(), { max: 4, prepare: false, ssl: false, onnotice: () => {} });
  await sql`select 1`; // connect outside the timed window
  await sql`create table if not exists begin_pipelined_probe (id int primary key, v text)`;
  await sql`truncate begin_pipelined_probe`;
});

afterAll(async () => {
  if (!sql) return;
  await sql`drop table if exists begin_pipelined_probe`;
  await sql.end({ timeout: 2 });
  server?.stop(true);
});

const run = url ? test : test.skip;

run('a one-statement transaction costs two round trips, not three', async () => {
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    await sql!.begin(async (tx) => { await tx`select 1`; });
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const median = times[2];
  // Three round trips would be >= 180 ms; two are ~120 ms plus local overhead.
  expect(median).toBeLessThan(2.6 * DELAY_MS);
  expect(median).toBeGreaterThanOrEqual(2 * DELAY_MS - 5);
});

run('the pipelined transaction still commits, and still rolls back on an error', async () => {
  await sql!.begin(async (tx) => {
    await tx`insert into begin_pipelined_probe (id, v) values (1, 'kept')`;
  });
  await expect(sql!.begin(async (tx) => {
    await tx`insert into begin_pipelined_probe (id, v) values (2, 'rolled back')`;
    await tx`insert into begin_pipelined_probe (id, v) values (1, 'duplicate')`; // 23505
  })).rejects.toThrow();
  const rows = await sql!`select id, v from begin_pipelined_probe order by id`;
  expect(rows.map((r) => [r.id, r.v])).toEqual([[1, 'kept']]);
});

run('statements issued together in the body still pipeline, and run inside the transaction', async () => {
  const [[a], [b], [txid]] = await sql!.begin(async (tx) => Promise.all([
    tx`select txid_current() as x`,
    tx`select txid_current() as x`,
    tx`select txid_current_if_assigned() as x`,
  ]));
  expect(a.x).toBe(b.x); // one transaction, not three autocommits
  expect(txid.x).toBe(a.x);
});

run('a transaction with options pipelines its BEGIN too, and the options hold', async () => {
  // The median of five, as the first test: one run read 159.5 ms against the 156 ms bound on a CI runner
  // (2026-11-16, #3479 api-int), a single slow round trip, where three round trips would be >= 180 ms.
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const [{ level }] = await sql!.begin('isolation level serializable', async (tx) =>
      tx`select current_setting('transaction_isolation') as level`);
    times.push(performance.now() - t0);
    expect(level).toBe('serializable');
  }
  times.sort((a, b) => a - b);
  expect(times[2]).toBeLessThan(2.6 * DELAY_MS); // statement + COMMIT
});

run('savepoints inside a pipelined transaction behave as before', async () => {
  await sql!`truncate begin_pipelined_probe`;
  await sql!.begin(async (tx) => {
    await tx`insert into begin_pipelined_probe (id, v) values (10, 'outer')`;
    await tx.savepoint(async (sp) => {
      await sp`insert into begin_pipelined_probe (id, v) values (11, 'inner')`;
    }).catch(() => {});
    await tx.savepoint(async (sp) => {
      await sp`insert into begin_pipelined_probe (id, v) values (10, 'dup')`;
    }).catch(() => {});
  });
  const rows = await sql!`select id from begin_pipelined_probe order by id`;
  expect(rows.map((r) => r.id)).toEqual([10, 11]);
});

// The bug the first version of the patch had (#2376 CI, 2026-10-31): BEGIN's
// onexecute returned the connection, the pool took that as "busy, more work
// welcome" and pipelined OTHER transactions' BEGINs onto the same backend, so
// they ran as one transaction and every advisory lock was re-entrant. Many
// transactions through a 2-connection pool, each a locked read-modify-write:
// any two sharing a backend lose an increment.
run('concurrent transactions never share a backend: a locked read-modify-write loses nothing', async () => {
  const small = postgres(url!, { max: 2, prepare: false, ssl: false, onnotice: () => {} });
  try {
    await small`create table if not exists begin_pipelined_counter (id int primary key, n int not null)`;
    await small`insert into begin_pipelined_counter (id, n) values (1, 0) on conflict (id) do update set n = 0`;
    const N = 40;
    await Promise.all(Array.from({ length: N }, () => small.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(424242)`;
      const [{ n }] = await tx`select n from begin_pipelined_counter where id = 1`;
      await tx`select pg_sleep(0.002)`;
      await tx`update begin_pipelined_counter set n = ${n + 1} where id = 1`;
      const [{ pid }] = await tx`select pg_backend_pid() as pid`;
      const [{ open }] = await tx`select count(*)::int as open from pg_stat_activity where pid = ${pid} and xact_start is not null`;
      expect(open).toBe(1);
    })));
    const [{ n }] = await small`select n from begin_pipelined_counter where id = 1`;
    expect(n).toBe(N);
  } finally {
    await small`drop table if exists begin_pipelined_counter`;
    await small.end({ timeout: 2 });
  }
});

// A first statement that needs a describe round trip (parameterized, not yet
// prepared on the connection) stops the pipeline: everything after it queues,
// so statements issued together still run in issue order. One connection, so
// transactions also queue behind each other.
run('a first statement needing a describe round trip keeps every statement in order', async () => {
  const one = postgres(url!, { max: 1, prepare: true, ssl: false, onnotice: () => {} });
  try {
    await one`create table if not exists begin_pipelined_order (id serial primary key, tx int not null, step int not null)`;
    await one`truncate begin_pipelined_order`;
    const results = await Promise.all(Array.from({ length: 6 }, (_, t) => one.begin(async (tx) => {
      // A statement text this connection has never prepared: describe first.
      const first = tx.unsafe(`select $1::int as v /* describe ${t} ${Date.now()} */`, [t]);
      const steps = [1, 2, 3].map((step) => tx`insert into begin_pipelined_order (tx, step) values (${t}, ${step}) returning id`);
      const [[{ v }], ...ids] = await Promise.all([first, ...steps]);
      return { t, v, ids: ids.map((r) => r[0].id as number) };
    })));
    for (const r of results) {
      expect(r.v).toBe(r.t);
      expect(r.ids).toEqual([...r.ids].sort((a, b) => a - b)); // issue order = execution order
    }
    const rows = await one`select tx, step from begin_pipelined_order order by id`;
    expect(rows.length).toBe(18);
    // One connection: each transaction's three steps are contiguous and in order.
    for (let i = 0; i < rows.length; i += 3) {
      expect(rows.slice(i, i + 3).map((r) => r.step)).toEqual([1, 2, 3]);
      expect(new Set(rows.slice(i, i + 3).map((r) => r.tx)).size).toBe(1);
    }
  } finally {
    await one`drop table if exists begin_pipelined_order`;
    await one.end({ timeout: 2 });
  }
});

// The pipelined first statement fails: the transaction rolls back, and the
// same (only) connection serves the next transaction on a clean session, not
// one stuck in "current transaction is aborted".
run('an error in the pipelined first statement rolls back and leaves the connection clean', async () => {
  const one = postgres(url!, { max: 1, prepare: false, ssl: false, onnotice: () => {} });
  try {
    await one`create table if not exists begin_pipelined_clean (id int primary key)`;
    await one`truncate begin_pipelined_clean`;
    const [{ pid: before }] = await one`select pg_backend_pid() as pid`;
    await expect(one.begin(async (tx) => Promise.all([
      tx`select 1 / 0`,
      tx`insert into begin_pipelined_clean (id) values (1)`,
    ]))).rejects.toThrow();
    const [{ pid: after }] = await one`select pg_backend_pid() as pid`;
    expect(after).toBe(before); // same connection reused
    const [state] = await one.begin(async (tx) => tx`
      select txid_current_if_assigned() as assigned, (select count(*)::int from begin_pipelined_clean) as rows`);
    expect(state.assigned).toBeNull(); // a fresh transaction, nothing left open
    expect(state.rows).toBe(0); // the failed transaction's insert was rolled back
    const [{ ok }] = await one`select 1 as ok`;
    expect(ok).toBe(1);
  } finally {
    await one`drop table if exists begin_pipelined_clean`;
    await one.end({ timeout: 2 });
  }
});

// A client-side proxy that records every frontend message and can corrupt the
// next BEGIN on its way to the server (`begin` -> `bXgin`, a syntax error), so
// the server really refuses a plain BEGIN with statements pipelined behind it.
// With `holdForCopyIn` it holds what the server sends until a CopyInResponse
// is among it, then hands it all over in one write: BEGIN's reply and the
// CopyInResponse arrive in one read.
type Msg = { type: string; text?: string };
async function recordingProxy() {
  const target = new URL(url!);
  const state = { corruptNextBegin: false, holdForCopyIn: false, msgs: [] as Msg[] };
  const listener = Bun.listen<{ upstream?: Awaited<ReturnType<typeof Bun.connect>>; pending: Uint8Array[]; buf: Buffer; started: boolean }>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      async open(client) {
        client.data = { pending: [], buf: Buffer.alloc(0), started: false };
        let sbuf = Buffer.alloc(0); // the server stream past its last whole message
        let held: Buffer[] = [];
        client.data.upstream = await Bun.connect({
          hostname: target.hostname,
          port: Number(target.port || 5432),
          socket: {
            data(_up, chunk) {
              const copy = Buffer.from(chunk);
              let b = Buffer.concat([sbuf, copy]);
              let copyIn = false;
              while (b.length >= 5 && b.length >= 1 + b.readInt32BE(1)) {
                copyIn ||= b[0] === 0x47; // 'G'
                b = b.subarray(1 + b.readInt32BE(1));
              }
              sbuf = Buffer.from(b);
              if (!state.holdForCopyIn) return void client.write(new Uint8Array(copy));
              held.push(copy);
              if (!copyIn) return;
              state.holdForCopyIn = false;
              client.write(new Uint8Array(Buffer.concat(held)));
              held = [];
            },
            close() { client.end(); },
            error() { client.end(); },
          },
        });
        for (const p of client.data.pending) client.data.upstream.write(p);
        client.data.pending = [];
      },
      data(client, chunk) {
        const copy = Buffer.from(chunk);
        if (state.corruptNextBegin) {
          const at = copy.indexOf('begin\0');
          if (at !== -1) { copy[at + 1] = 0x58; state.corruptNextBegin = false; }
        }
        // Parse the frontend stream (the startup message has no type byte).
        let b = Buffer.concat([client.data.buf, copy]);
        if (!client.data.started && b.length >= 4) {
          const len = b.readInt32BE(0);
          if (b.length >= len) { b = b.subarray(len); client.data.started = true; }
        }
        while (client.data.started && b.length >= 5) {
          const len = b.readInt32BE(1);
          if (b.length < 1 + len) break;
          const type = String.fromCharCode(b[0]);
          const body = b.subarray(5, 1 + len);
          const text = type === 'Q' ? body.toString('utf8', 0, body.indexOf(0))
            : type === 'P' ? body.toString('utf8', body.indexOf(0) + 1, body.indexOf(0, body.indexOf(0) + 1))
            : undefined;
          state.msgs.push({ type, text });
          b = b.subarray(1 + len);
        }
        client.data.buf = Buffer.from(b);
        if (client.data.upstream) client.data.upstream.write(new Uint8Array(copy));
        else client.data.pending.push(new Uint8Array(copy));
      },
      close(client) { client.data.upstream?.end(); },
      error(client) { client.data.upstream?.end(); },
    },
  });
  const proxied = new URL(url!);
  proxied.hostname = '127.0.0.1';
  proxied.port = String(listener.port);
  return { state, url: proxied.toString(), stop: () => listener.stop(true) };
}

// The order on the wire comes from the transaction's own send queue: BEGIN,
// then each statement in the order the body issued it, every one ending in
// Flush, and a single Sync for all of them once BEGIN's reply is in.
run('BEGIN and the statements behind it go out in issue order under one Sync', async () => {
  const proxy = await recordingProxy();
  const c = postgres(proxy.url, { max: 1, prepare: false, ssl: false, onnotice: () => {} });
  try {
    await c`select 1`;
    proxy.state.msgs.length = 0;
    await c.begin(async (tx) => Promise.all([
      tx`select 'one' as v`,
      tx`select 'two' as v`,
      tx`select 'three' as v`,
    ]));
    const seq = proxy.state.msgs.map((m) => (m.type === 'P' ? `P:${m.text}` : m.type)).join(' ');
    expect(seq).toBe([
      'P:begin D B E H',
      "P:select 'one' as v D B E H",
      "P:select 'two' as v D B E H",
      "P:select 'three' as v D B E H",
      'S',
      'P:commit D B E S',
    ].join(' '));
  } finally {
    await c.end({ timeout: 2 });
    proxy.stop();
  }
});

// The server refuses BEGIN: nothing pipelined behind it may run, not in
// autocommit and not anywhere else, and the body's later statements must not
// run either. Before the shared Sync, a refused BEGIN was its own simple query
// and every statement behind it ran and committed on its own.
for (const prepare of [false, true]) {
  run(`a refused BEGIN runs none of the statements behind it (prepare: ${prepare})`, async () => {
    const proxy = await recordingProxy();
    const c = postgres(proxy.url, { max: 1, prepare, ssl: false, onnotice: () => {} });
    try {
      await c`create table if not exists begin_pipelined_refused (id int primary key)`;
      await c`truncate begin_pipelined_refused`;
      // Warm one parameterized insert so prepare: true pipelines a prepared
      // statement (Bind/Execute) as well as a cold one (Parse/Describe first).
      await c`insert into begin_pipelined_refused (id) values (${0})`;
      await c`delete from begin_pipelined_refused`;
      const [{ pid: before }] = await c`select pg_backend_pid() as pid`;

      proxy.state.corruptNextBegin = true;
      const settled: string[] = [];
      const note = (name: string) => (p: Promise<unknown>) => p.then(() => settled.push(`${name}:ok`), (e) => settled.push(`${name}:${e.code}`));
      let body: Promise<unknown> | undefined;
      const err = await c.begin((tx) => (body = (async () => {
        await Promise.all([
          note('warm')(tx`insert into begin_pipelined_refused (id) values (${1})`),
          note('simple')(tx.unsafe('insert into begin_pipelined_refused (id) values (2)')),
          note('plain')(tx`insert into begin_pipelined_refused (id) values (3)`),
          note('cold')(tx`insert into begin_pipelined_refused (id) select ${4}::int`),
        ]);
        // Issued after BEGIN's reply: must not run outside the transaction.
        await note('later')(tx`insert into begin_pipelined_refused (id) values (5)`);
      })())).then(() => null, (e) => e);
      await body; // begin() rejects with BEGIN's error before the body has finished
      expect(proxy.state.corruptNextBegin).toBe(false); // the BEGIN was corrupted
      expect(err?.code).toBe('42601'); // the BEGIN's own syntax error
      expect(settled.sort()).toEqual(['cold:42601', 'later:42601', 'plain:42601', 'simple:42601', 'warm:42601']);

      const rows = await c`select id from begin_pipelined_refused`;
      expect(rows.length).toBe(0);
      const [{ pid: after }] = await c`select pg_backend_pid() as pid`;
      expect(after).toBe(before); // the connection survived, clean
      const [state] = await c.begin(async (tx) => tx`select txid_current_if_assigned() as assigned, ${7}::int as v`);
      expect(state.assigned).toBeNull();
      expect(state.v).toBe(7);
    } finally {
      await c`drop table if exists begin_pipelined_refused`;
      await c.end({ timeout: 2 });
      proxy.stop();
    }
  });
}

run('a refused BEGIN with options runs nothing behind it', async () => {
  await sql!`truncate begin_pipelined_probe`;
  const err = await sql!.begin('isolation level bogus', async (tx) => {
    await Promise.all([
      tx`insert into begin_pipelined_probe (id, v) values (20, 'a')`,
      tx`insert into begin_pipelined_probe (id, v) values (21, 'b')`,
    ]);
  }).then(() => null, (e) => e);
  expect(err?.code).toBe('42601');
  const rows = await sql!`select id from begin_pipelined_probe`;
  expect(rows.length).toBe(0);
});

// A statement in the group fails: the ones behind it in the group fail too
// and the transaction rolls back whole, including a simple query between them.
run('a failure inside the group fails the rest of it and rolls back whole', async () => {
  await sql!`truncate begin_pipelined_probe`;
  const settled: string[] = [];
  const note = (name: string) => (p: Promise<unknown>) => p.then(() => settled.push(`${name}:ok`), (e) => settled.push(`${name}:${e.code}`));
  await expect(sql!.begin(async (tx) => Promise.all([
    note('a')(tx`insert into begin_pipelined_probe (id, v) values (30, 'a')`),
    note('b')(tx.unsafe(`insert into begin_pipelined_probe (id, v) values (31, 'b')`)),
    note('c')(tx`insert into begin_pipelined_probe (id, v) values (30, 'dup')`),
    note('d')(tx`insert into begin_pipelined_probe (id, v) values (32, 'd')`),
  ]).then(() => { throw new Error('body saw no error'); }))).rejects.toThrow();
  expect(settled).toEqual(['a:ok', 'b:ok', 'c:23505', 'd:23505']);
  const rows = await sql!`select id from begin_pipelined_probe`;
  expect(rows.length).toBe(0);
});

// A grouped statement is not retried, but a plan a migration made stale
// (0A000 "cached plan must not change result type") is still dropped, so the
// next transaction prepares it afresh instead of failing until the
// connection is recycled.
run('a stale prepared plan as the first statement recovers after a migration', async () => {
  const one = postgres(url!, { max: 1, prepare: true, ssl: false, onnotice: () => {} });
  try {
    await one`drop table if exists begin_pipelined_stale`;
    await one`create table begin_pipelined_stale (id int primary key, a int)`;
    await one`insert into begin_pipelined_stale values (1, 1)`;
    await one.begin((tx) => tx`select * from begin_pipelined_stale where id = ${1}`); // prepared on this connection
    await sql!`alter table begin_pipelined_stale add column b int`; // another connection migrates
    let fails = 0;
    for (let i = 0; i < 5; i++) await one.begin((tx) => tx`select * from begin_pipelined_stale where id = ${1}`).catch(() => fails++);
    expect(fails).toBeLessThanOrEqual(1); // the stale plan costs one failure, as without the group
    const [row] = await one.begin((tx) => tx`select * from begin_pipelined_stale where id = ${1}`);
    expect(Object.keys(row).sort()).toEqual(['a', 'b', 'id']);
  } finally {
    await one`drop table if exists begin_pipelined_stale`;
    await one.end({ timeout: 2 });
  }
});

// COPY FROM STDIN as a grouped statement: the server ignores the group's
// Sync while in copy-in mode, so the copy's end carries one of its own.
run('a COPY FROM STDIN right behind BEGIN completes and the transaction commits', async () => {
  const one = postgres(url!, { max: 1, ssl: false, onnotice: () => {} });
  try {
    await one`create table if not exists begin_pipelined_copy (id int primary key, v text)`;
    await one`truncate begin_pipelined_copy`;
    const done = one.begin(async (tx) => {
      const w = await tx`copy begin_pipelined_copy (id, v) from stdin`.writable();
      w.write('1\tcopied\n');
      w.end();
      await new Promise((res, rej) => { w.on('finish', res); w.on('error', rej); });
      const [{ n }] = await tx`select count(*)::int as n from begin_pipelined_copy`;
      return n;
    });
    const n = await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('copy wedged the connection')), 3000))]);
    expect(n).toBe(1);
    const rows = await one`select id, v from begin_pipelined_copy`;
    expect(rows.map((r) => [r.id, r.v])).toEqual([[1, 'copied']]);
  } finally {
    await one`drop table if exists begin_pipelined_copy`;
    await one.end({ timeout: 2 });
  }
});

// BEGIN's reply and the CopyInResponse in one read: the group's Sync is still
// unsent when the copy's bytes go out. It must go out ahead of them, where
// copy-in mode ignores it; behind CopyDone it is one ReadyForQuery too many and
// the next statement resolves with the COPY's reply instead of its own.
run('a COPY whose CopyInResponse lands with BEGIN\'s reply keeps every result its own', async () => {
  for (const prepare of [false, true]) {
    const proxy = await recordingProxy();
    const one = postgres(proxy.url, { max: 1, prepare, ssl: false, onnotice: () => {} });
    try {
      await one`create table if not exists begin_pipelined_copy2 (id int primary key, v text)`;
      await one`truncate begin_pipelined_copy2`;
      for (let i = 0; i < 3; i++) {
        proxy.state.msgs.length = 0;
        proxy.state.holdForCopyIn = true;
        const done = one.begin(async (tx) => {
          const w = await tx`copy begin_pipelined_copy2 (id, v) from stdin`.writable();
          w.write(`${i}\tcopied\n`);
          w.end();
          await new Promise((res, rej) => { w.on('finish', res); w.on('error', rej); });
          const [{ n }] = await tx`select count(*)::int as n from begin_pipelined_copy2`;
          const [{ v }] = await tx`select ${i + 100}::int as v`;
          return [n, v];
        });
        const got = await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('copy wedged the connection')), 3000))]);
        expect(got).toEqual([i + 1, i + 100]);
        const copy = proxy.state.msgs.slice(proxy.state.msgs.findIndex((m) => m.type === 'Q'));
        // The group's Sync before the copy's data, then CopyDone and the copy's own Sync.
        expect(copy.map((m) => m.type).slice(0, 5).join(' ')).toBe('Q S d c S');
        const [{ z }] = await one`select ${-i - 1}::int as z`;
        expect(z).toBe(-i - 1);
      }
    } finally {
      await one`drop table if exists begin_pipelined_copy2`;
      await one.end({ timeout: 2 });
      proxy.stop();
    }
  }
});

// The transaction's backend dies mid-body: the body's next statement must
// fail, not run in autocommit on the connection the pool reconnects.
run('after its connection is killed, the body runs nothing more', async () => {
  const one = postgres(url!, { max: 1, ssl: false, onnotice: () => {} });
  try {
    await one`create table if not exists begin_pipelined_killed (id int primary key)`;
    await one`truncate begin_pipelined_killed`;
    let body: Promise<unknown> | undefined;
    let late: unknown = 'not run';
    await one.begin((tx) => (body = (async () => {
      const [{ pid }] = await tx`select pg_backend_pid() as pid`;
      await sql!`select pg_terminate_backend(${pid})`;
      await new Promise((r) => setTimeout(r, 200 + DELAY_MS)); // the close reaches the driver
      late = await tx`insert into begin_pipelined_killed (id) values (1)`.then(() => 'ran', (e) => e);
    })())).catch(() => {});
    await body?.catch(() => {});
    expect(late).toBeInstanceOf(Error);
    const rows = await one`select id from begin_pipelined_killed`;
    expect(rows.length).toBe(0);
  } finally {
    await one`drop table if exists begin_pipelined_killed`;
    await one.end({ timeout: 2 });
  }
});
