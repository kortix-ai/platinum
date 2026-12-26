// A real telemetry store for a test file: a database of its own on the ClickHouse server PT_INT_TELEMETRY_URL names
// (http://user:password@host:port, a user who may make users), with the real clickhouse/ files applied the way a
// deploy applies them. Without that variable `storeTest` skips; CI's api-int job sets it.
//
//   let store: TestStore;
//   beforeAll(async () => { if (haveStore) store = await testStore(); });
//   afterAll(() => store?.stop());
//   storeTest('...', async () => { await store.insert('logs', [...]); const rows = await query(org, 'name', {...}); });
import { test } from 'bun:test';
import { statement } from './http';
import { migrateStore } from './migrate';
import { type Kind, type RowOf, TABLES } from './rows';

const SERVER = process.env.PT_INT_TELEMETRY_URL ?? '';
export const haveStore = !!SERVER;
export const storeTest = haveStore ? test : ((name: string, _fn?: unknown, _ms?: number) => test.skip(`SKIP: PT_INT_TELEMETRY_URL not set: ${name}`, () => {})) as typeof test;

export type TestStore = {
  database: string; ownerUrl: string; readUrl: string; writeUrl: string;
  /** The role of the read login, and of the write login: what a policy or a right is given to. */
  reader: string; writer: string;
  /** Any SQL as the owner, who sees every org. Returns the answer's text; `rows` parses it. */
  owner(sql: string): Promise<string>;
  rows<T = any>(sql: string): Promise<T[]>;
  /** Rows as the shipping process inserts them: the write login, one insert. */
  insert<K extends Kind>(kind: K, rows: readonly (RowOf[K] & { writer?: string; flush?: number; row?: number; ingested_at?: string })[]): Promise<void>;
  stop(): Promise<void>;
};

/** Makes the store and points PT_TELEMETRY_READ_URL and PT_TELEMETRY_WRITE_URL of this process at it. */
export async function testStore(o: { region?: string } = {}): Promise<TestStore> {
  const database = `t_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const url = (user?: string) => {
    const u = new URL(SERVER); u.pathname = `/${database}`;
    if (user) { u.username = user; u.password = crypto.randomUUID(); }
    return u.href;
  };
  const ownerUrl = url(), readUrl = url(`${database}_read`), writeUrl = url(`${database}_write`);
  await migrateStore({ ownerUrl, readUrl, writeUrl, region: o.region ?? '' });
  const before = { read: process.env.PT_TELEMETRY_READ_URL, write: process.env.PT_TELEMETRY_WRITE_URL };
  process.env.PT_TELEMETRY_READ_URL = readUrl; process.env.PT_TELEMETRY_WRITE_URL = writeUrl;
  const owner = (sql: string) => statement(ownerUrl, sql, { timeoutMs: 30_000 });
  return {
    database, ownerUrl, readUrl, writeUrl, owner, reader: `${database}_reader`, writer: `${database}_writer`,
    rows: async (sql) => (await owner(`${sql} FORMAT JSONEachRow`)).split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    insert: async (kind, rows) => {
      await statement(writeUrl, `INSERT INTO ${TABLES[kind]} FORMAT JSONEachRow`, {
        body: rows.map((r) => JSON.stringify(r)).join('\n'), settings: { date_time_input_format: 'best_effort', async_insert: 0 }, timeoutMs: 30_000,
      });
    },
    stop: async () => {
      for (const [k, v] of [['PT_TELEMETRY_READ_URL', before.read], ['PT_TELEMETRY_WRITE_URL', before.write]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      const policies = (await owner(`SELECT concat(short_name, ' ON ', if(table = '', concat(currentDatabase(), '.*'), table)) FROM system.row_policies WHERE database = currentDatabase() FORMAT TSVRaw`)).split('\n').filter(Boolean);
      for (const p of policies) await owner(`DROP ROW POLICY IF EXISTS ${p}`);
      await owner(`DROP USER IF EXISTS ${database}_read, ${database}_write`);
      await owner(`DROP ROLE IF EXISTS ${database}_reader, ${database}_writer`);
      await owner(`DROP DATABASE IF EXISTS ${database}`);
    },
  };
}
