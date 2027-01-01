import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';

// patches/postgres@3.4.9.patch, described types: a parameterized statement a
// connection has not prepared waits a round trip for its parameter types, and
// every statement behind it in a transaction then goes out one round trip at a
// time. Once any connection of the client has described it, a new connection
// sends Parse, Describe, Bind and Execute together. Proven through a proxy that
// counts the client's writes (its round trips), with connections recycled by a
// 1 s idle_timeout inside one client.

const url = process.env.DATABASE_URL;
let server: { port: number; stop(closeActive?: boolean): void } | undefined;
let proxied = '';
let admin: ReturnType<typeof postgres> | undefined;
let writes = 0;

type Up = Awaited<ReturnType<typeof Bun.connect>>;

beforeAll(async () => {
  if (!url) return;
  const target = new URL(url);
  server = Bun.listen<{ upstream?: Up; pending: Uint8Array[] }>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      async open(client) {
        client.data = { pending: [] };
        client.data.upstream = await Bun.connect({
          hostname: target.hostname,
          port: Number(target.port || 5432),
          socket: {
            data(_up, chunk) { const copy = new Uint8Array(chunk); setTimeout(() => client.write(copy), 5); },
            close() { client.end(); },
            error() { client.end(); },
          },
        });
        for (const p of client.data.pending) client.data.upstream.write(p);
        client.data.pending = [];
      },
      data(client, chunk) {
        writes++;
        const copy = new Uint8Array(chunk);
        if (client.data.upstream) client.data.upstream.write(copy);
        else client.data.pending.push(copy);
      },
      close(client) { client.data.upstream?.end(); },
      error(client) { client.data.upstream?.end(); },
    },
  });
  const u = new URL(url);
  u.hostname = '127.0.0.1';
  u.port = String(server.port);
  proxied = u.toString();
  admin = postgres(url, { max: 1, ssl: false, onnotice: () => {} });
  await admin`drop table if exists described_probe`;
  await admin`create table described_probe (id int primary key, v text, doc jsonb, tags text[], at timestamptz, ok boolean, big bigint, n numeric)`;
});

afterAll(async () => {
  if (!admin) return;
  await admin`drop table if exists described_probe`;
  await admin.end({ timeout: 2 });
  server?.stop(true);
});

const run = url ? test : test.skip;

const client = () => postgres(proxied, { max: 1, ssl: false, prepare: true, idle_timeout: 1, onnotice: () => {} });
const pid = async (sql: ReturnType<typeof postgres>) => (await sql`select pg_backend_pid() as p`)[0].p as number;
async function recycle(sql: ReturnType<typeof postgres>, before: number) {
  await Bun.sleep(1500);
  expect(await pid(sql)).not.toBe(before);
}
async function sends(work: () => Promise<unknown>): Promise<number> {
  const n0 = writes;
  await work();
  return writes - n0;
}

// Shaped like a create's mount pass: a setting, a lock, reads and writes, all
// sent before anything is awaited.
async function mountTx(sql: ReturnType<typeof postgres>, id: number) {
  return sql.begin(async (tx) => {
    const sent = [
      tx`select current_setting('lock_timeout') as v, set_config('lock_timeout', ${'2000ms'}, true)`,
      tx`insert into described_probe (id, v) values (${id}, ${'v' + id})`,
      tx`select pg_advisory_xact_lock_shared(hashtext(${'rootvol:' + id}))`,
      tx`select count(*)::int as n from described_probe where id <= ${id} and v is not null`,
      tx`update described_probe set v = ${'w' + id} where id = ${id} and v <> ${'never'}`,
      tx`select v from described_probe where id = ${id}`,
      tx`select set_config('lock_timeout', ${'0'}, true)`,
    ];
    return Promise.all(sent);
  });
}

run('a new connection runs a transaction of statements described elsewhere pipelined', async () => {
  await admin!`truncate described_probe`;
  const timeOn = async (described: boolean) => {
    const sql = client();
    if (!described) (sql as any).options.shared.described = null;
    try {
      const first = await pid(sql);
      await mountTx(sql, described ? 1 : 11); // describes everything on connection 1
      await recycle(sql, first); // connection 2 has prepared nothing
      let out: any;
      const rt = await sends(async () => { out = await mountTx(sql, described ? 2 : 12); });
      return { rt, out };
    } finally {
      await sql.end({ timeout: 2 });
    }
  };
  const stock = await timeOn(false);
  const fast = await timeOn(true);
  // Stock: each of the 7 parameterized statements describes first.
  expect(stock.rt).toBeGreaterThan(10);
  // Described: BEGIN rides with the body, the body pipelines, then COMMIT.
  expect(fast.rt).toBeLessThan(4);
  expect(fast.out[5]).toEqual([{ v: 'w2' }]);
  expect(stock.out[5]).toEqual([{ v: 'w12' }]);
  expect(fast.out[3][0].n).toBe(2);
}, 30_000);

// The other half (index.js begin, the reserved drain): statements queued behind
// one that had to describe all go out on its reply, not one per round trip.
run('statements queued behind a describe in a transaction go out together on its reply', async () => {
  await admin!`truncate described_probe`;
  const sql = client();
  try {
    const tx = (id: number, tag: string) => sql.begin(async (t) => {
      // Never seen by this client: it describes first, and the rest queue behind it.
      void t.unsafe(`select $1::int as cold_${tag}`, [id], { prepare: true }).catch(() => {});
      return Promise.all([
        t`insert into described_probe (id, v) values (${id}, ${'v' + id})`,
        t`select pg_advisory_xact_lock_shared(hashtext(${'rootvol:' + id}))`,
        t`select count(*)::int as n from described_probe where id <= ${id}`,
        t`update described_probe set v = ${'w' + id} where id = ${id}`,
        t`select v from described_probe where id = ${id}`,
        t`select ${id}::int + ${1}::int as next`,
      ]);
    });
    await tx(1, 'a'); // the six are described and prepared on this connection
    let out: any;
    const rt = await sends(async () => { out = await tx(2, 'b'); });
    // BEGIN + the cold one's describe, its execute with the six behind it, COMMIT.
    // Stock: one round trip for each of the six as well.
    expect(rt).toBeLessThan(6);
    expect(out[4]).toEqual([{ v: 'w2' }]);
    expect(out[2][0].n).toBe(2);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

run('a statement sent with remembered types binds every value exactly like a described one', async () => {
  await admin!`truncate described_probe`;
  const sql = client();
  try {
    const doc = { a: 1, nested: { b: [1, 'two'] } };
    const at = new Date('2026-11-07T10:00:00.000Z');
    const write = (id: number) => sql`
      insert into described_probe (id, v, doc, tags, at, ok, big, n)
      values (${id}, ${'v' + id}, ${sql.json(doc)}, ${['x', 'y']}, ${at}, ${true}, ${9007199254740993n as any}, ${'1.50'})`;
    const read = (id: number) => sql`select v, doc, tags, at, ok, big, n from described_probe where id = ${id}`;
    // Parameters the server types from context, passed as strings and numbers.
    const loose = (id: number) => sql`select ${id} + 1 as next, ${'7'}::int * 2 as dbl, ${'t'}::boolean as b, now() > ${'2000-01-01'} as later`;
    const first = await pid(sql);
    await write(1);
    const [cold] = await read(1);
    const [coldLoose] = await loose(1);
    await recycle(sql, first);
    expect((sql as any).options.shared.described.size).toBeGreaterThan(0);
    await write(2);
    const [fast] = await read(2);
    const [fastLoose] = await loose(1);
    expect(fast.v).toBe('v2');
    expect({ ...fast, v: null }).toEqual({ ...cold, v: null });
    expect(fast.doc).toEqual(doc);
    expect(fast.tags).toEqual(['x', 'y']);
    expect(fast.at.toISOString()).toBe(at.toISOString());
    expect(fastLoose).toEqual(coldLoose);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

run('a statement past warm-on-open\'s size limits is not remembered', async () => {
  const sql = client();
  try {
    const pad = `/* ${'x'.repeat(17_000)} */`;
    await sql.unsafe(`select $1::int as big ${pad}`, [1], { prepare: true });
    await sql`select ${1}::int as small`;
    const keys = [...(sql as any).options.shared.described.keys()] as string[];
    expect(keys.some((k) => k.includes('as small'))).toBe(true);
    expect(keys.some((k) => k.includes('as big'))).toBe(false);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

run('a statement whose remembered types went stale fails once, then describes afresh', async () => {
  await admin!`drop table if exists described_drift`;
  await admin!`create table described_drift (id int primary key, v int)`;
  const sql = client();
  try {
    const put = (v: string) => sql`insert into described_drift (id, v) values (${Number(v)}, ${v}) on conflict (id) do update set v = excluded.v`;
    const first = await pid(sql);
    await put('1'); // v is described as int4
    // A column type change the expand-only rule forbids, made anyway.
    await admin!`alter table described_drift alter column v type jsonb using to_jsonb(v)`;
    await recycle(sql, first);
    // Sent as int4 into jsonb. (Awaited here: a driver query runs when it is awaited.)
    const stale = await put('2').then(() => null, (e: Error) => e);
    expect(stale?.message).toContain('jsonb');
    await recycle(sql, await pid(sql));
    await put('3'); // described again: jsonb, so the string is bound as JSON
    expect([...await admin!`select v from described_drift where id = 3`]).toEqual([{ v: '3' }]);
  } finally {
    await sql.end({ timeout: 2 });
    await admin!`drop table if exists described_drift`;
  }
}, 30_000);
