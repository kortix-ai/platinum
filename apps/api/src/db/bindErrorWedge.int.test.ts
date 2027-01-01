import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';

// patches/postgres@3.4.9.patch: a value the driver cannot serialize for its
// parameter's type ('not a date' for a timestamptz) fails that statement and
// nothing else. It used to fail while the statement was already queued as sent
// with none of it written, so the replies of the statements behind it were
// matched to the wrong statement and the transaction never finished: its
// backend sat idle in transaction, holding its locks, until something killed it.
// A statement new to its connection serializes its values once the server has
// described their types; that path must fail the same way.

const url = process.env.DATABASE_URL;
let admin: ReturnType<typeof postgres> | undefined;

beforeAll(async () => {
  if (!url) return;
  admin = postgres(url, { max: 1, ssl: false, onnotice: () => {} });
  await admin`drop table if exists bind_wedge`;
  await admin`create table bind_wedge (id int primary key, at timestamptz)`;
});

afterAll(async () => {
  if (!admin) return;
  await admin`drop table if exists bind_wedge`;
  await admin.end({ timeout: 2 });
});

const run = url ? test : test.skip;
const app = 'bind-wedge-test';
const client = () => postgres(url!, { max: 1, ssl: false, prepare: true, onnotice: () => {}, connection: { application_name: app } as any });

// A statement in flight ahead of the bad one, the bad one, and one behind it.
const tx = (sql: ReturnType<typeof postgres>, id: number, at: unknown) => sql.begin((t) => Promise.allSettled([
  t`select pg_sleep(0.1)`,
  t`insert into bind_wedge (id, at) values (${id}, ${at as string})`,
  t`select ${'after-' + id}::text as v`,
]));

const within = <T>(p: Promise<T>, ms: number) => Promise.race([
  p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms)),
]);

async function idleInTx(): Promise<number> {
  const [{ n }] = await admin!`select count(*)::int as n from pg_stat_activity where application_name = ${app} and state like 'idle in transaction%'`;
  return n;
}

async function check(sql: ReturnType<typeof postgres>, id: number) {
  // The transaction fails with the statement's own error and rolls back.
  const err = await within(tx(sql, id, 'not a date').then(() => null, (e: Error) => e), 5_000);
  expect(err).toBeInstanceOf(RangeError);
  // The backend is not left in the transaction, the connection answers, and nothing was written.
  expect(await idleInTx()).toBe(0);
  const [{ v }] = await within(sql`select ${'next'}::text as v`, 5_000);
  expect(v).toBe('next');
  expect((await admin!`select count(*)::int as n from bind_wedge where id = ${id}`)[0].n).toBe(0);
}

run('a value that cannot be serialized fails its statement and ends the transaction (statement prepared on the connection)', async () => {
  const sql = client();
  try {
    await tx(sql, 1, '2026-01-01Z'); // prepares every statement on this connection
    await check(sql, 2);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);

run('a value that cannot be serialized fails its statement and ends the transaction (statement new to the connection)', async () => {
  const sql = client();
  try {
    await check(sql, 3);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 30_000);
