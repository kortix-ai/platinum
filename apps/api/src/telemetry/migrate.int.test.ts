// The schema step against a real ClickHouse: whole after any number of runs, and never recorded when it is not.
import { afterAll, beforeAll, expect } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statement } from './http';
import { SCHEMA_DIR, type MigrateOptions, migrateStore, schemaFiles } from './migrate';
import { selfTest } from './selfTest';
import { type TestStore, haveStore, storeTest, testStore } from './testStore';

let store: TestStore, o: MigrateOptions;
beforeAll(async () => {
  if (!haveStore) return;
  store = await testStore({ region: 'mars-1' });
  o = { ownerUrl: store.ownerUrl, readUrl: store.readUrl, writeUrl: store.writeUrl, region: 'mars-1' };
});
afterAll(() => store?.stop());

const newest = schemaFiles().length;
const versions = () => store.owner('SELECT version FROM schema_version FINAL ORDER BY version FORMAT TSVRaw').then((t) => t.trim().split('\n').map(Number));
const shape = () => store.owner(`SELECT (SELECT groupArray((name, create_table_query)) FROM (SELECT * FROM system.tables WHERE database = currentDatabase() ORDER BY name)), (SELECT groupArray((short_name, table)) FROM (SELECT * FROM system.row_policies WHERE database = currentDatabase() ORDER BY name)), (SELECT sum(total_rows) FROM system.tables WHERE database = currentDatabase() AND name != 'schema_version') FORMAT TSVRaw`);
/** A copy of the files with one more at the end. */
const withFile = (sql: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'telemetry-'));
  cpSync(SCHEMA_DIR, dir, { recursive: true });
  const name = `${String(newest + 1).padStart(4, '0')}_more.sql`;
  writeFileSync(join(dir, name), sql);
  return { dir, name, [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
};
const MORE = `CREATE TABLE IF NOT EXISTS app_more (org_id String, app_id String, ts DateTime('UTC')) ENGINE = MergeTree PARTITION BY toDate(ts) ORDER BY org_id;
GRANT SELECT ON app_more TO telemetry_reader;
GRANT INSERT ON app_more TO telemetry_writer;
`;
const POLICY = `CREATE ROW POLICY IF NOT EXISTS one_org ON app_more USING org_id = getSetting('SQL_org_id') TO telemetry_reader;\n`;

storeTest('a second run, and two at once, change nothing', async () => {
  const before = await shape();
  expect(await migrateStore(o)).toEqual([]);
  await Promise.all([migrateStore(o), migrateStore(o)]);
  expect(await shape()).toBe(before);
  expect(await versions()).toEqual([0, ...schemaFiles().map((f) => f.version)]);
});

storeTest('two first runs at once make one store', async () => {
  const other = await testStore();
  try {
    await other.owner(`DROP TABLE schema_version`);
    const again = { ownerUrl: other.ownerUrl, readUrl: other.readUrl, writeUrl: other.writeUrl, region: '' };
    await Promise.all([migrateStore(again), migrateStore(again)]);
    expect((await selfTest(other.readUrl)).ok).toBe(true);
  } finally { await other.stop(); }
});

storeTest('a file that leaves a table open to every org is not recorded, and is finished once it is right', async () => {
  using bad = withFile(MORE);
  await expect(migrateStore({ ...o, dir: bad.dir })).rejects.toThrow(/self-test: (one org sees another's rows|the test row is missing) in app_more/);
  expect(await versions()).toEqual([0, ...schemaFiles().map((f) => f.version)]);
  writeFileSync(join(bad.dir, bad.name), MORE + POLICY);
  expect(await migrateStore({ ...o, dir: bad.dir })).toEqual([newest + 1]);
  expect((await versions()).at(-1)).toBe(newest + 1);
  expect((await selfTest(store.readUrl)).tables).toContain('app_more');
  // An older release beside a newer store: its own files are there, and it has nothing to do.
  expect(await migrateStore(o)).toEqual([]);
});

storeTest('a file that fails half way is not recorded', async () => {
  using bad = withFile(`${MORE.replaceAll('app_more', 'app_half')}THIS IS NOT SQL;\n`);
  await expect(migrateStore({ ...o, dir: bad.dir })).rejects.toThrow(/was changed after it was applied|SYNTAX_ERROR|refused a statement/);
  expect(await versions()).not.toContain(newest + 2);
  await store.owner('DROP TABLE IF EXISTS app_half');
  await store.owner('REVOKE SELECT ON app_half FROM telemetry_reader');
  expect((await selfTest(store.readUrl)).ok).toBe(true);
});

storeTest('an applied file that was edited is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'telemetry-'));
  try {
    cpSync(SCHEMA_DIR, dir, { recursive: true });
    const first = join(dir, schemaFiles()[0]!.name);
    writeFileSync(first, readFileSync(first, 'utf8') + '\n-- one more word\n');
    await expect(migrateStore({ ...o, dir })).rejects.toThrow('was changed after it was applied');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

storeTest('a store of another region is refused; one without a region takes this one', async () => {
  await expect(migrateStore({ ...o, region: 'venus-1' })).rejects.toThrow('belongs to region mars-1');
  await expect(migrateStore({ ...o, region: '' })).rejects.toThrow('belongs to region mars-1');
  const other = await testStore({ region: '' });
  try {
    const of = { ownerUrl: other.ownerUrl, readUrl: other.readUrl, writeUrl: other.writeUrl };
    await migrateStore({ ...of, region: 'venus-1' });
    await expect(migrateStore({ ...of, region: 'mars-1' })).rejects.toThrow('belongs to region venus-1');
  } finally { await other.stop(); }
});

storeTest('a new password in a URL is taken over; one login for two jobs is refused', async () => {
  const u = new URL(store.readUrl); u.password = "new'pass\\word`";
  await expect(statement(u.href, 'SELECT 1', { timeoutMs: 5000 })).rejects.toThrow('516');
  await migrateStore({ ...o, readUrl: u.href });
  expect((await statement(u.href, 'SELECT 1', { timeoutMs: 5000 })).trim()).toBe('1');
  await expect(statement(store.readUrl, 'SELECT 1', { timeoutMs: 5000 })).rejects.toThrow('516');
  await migrateStore(o);
  await expect(migrateStore({ ...o, readUrl: store.ownerUrl })).rejects.toThrow('three different users');
  await expect(migrateStore({ ...o, readUrl: store.writeUrl })).rejects.toThrow('three different users');
});

storeTest('a table dropped by hand is told, not recorded as fine', async () => {
  await store.owner('DROP TABLE app_vm_samples SYNC');
  await expect(migrateStore(o)).rejects.toThrow('no table app_vm_samples');
});

storeTest('a table that is there but is not what its file makes is told, and the file is not recorded', async () => {
  const cases: [string, RegExp][] = [
    ['ALTER TABLE app_logs DROP COLUMN cut_bytes', /app_logs has no column cut_bytes/],
    ['ALTER TABLE app_logs REMOVE TTL', /app_logs: expiry is empty, not toDate\(ts\) \+ toIntervalDay\(8\)/],
    ['ALTER TABLE app_requests MODIFY COLUMN bytes_in UInt32', /app_requests: column bytes_in is UInt32.*, not UInt64/],
    ['ALTER TABLE app_usage MODIFY SETTING ttl_only_drop_parts = 0', /app_usage: setting ttl_only_drop_parts is 0, not 1/],
    ['ALTER TABLE app_logs DROP INDEX by_arrival', /app_logs has no index by_arrival/],
    ['CREATE ROW POLICY wide ON app_logs USING org_id = \'org_x\' TO telemetry_reader', /a row policy no file makes: wide ON app_logs/],
    // The same columns in a table with another order: FINAL would keep one row of a whole minute.
    [`DROP TABLE app_usage SYNC; CREATE TABLE app_usage (org_id String, app_id String, minute DateTime('UTC'), writer String DEFAULT '', flush UInt32 DEFAULT 0, row UInt32 DEFAULT 0, signal Enum8('logs' = 1, 'requests' = 2, 'samples' = 3, 'spans' = 4) DEFAULT 'logs', reason LowCardinality(String) DEFAULT 'stored', rows UInt64 DEFAULT 0, bytes UInt64 DEFAULT 0, ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toDate(minute) ORDER BY (org_id, app_id, minute) TTL toDate(minute) + INTERVAL 61 DAY SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000`, /app_usage: sort key is org_id, app_id, minute, not org_id, app_id, minute, writer, flush, row/],
  ];
  await Promise.all(cases.map(async ([sql, says]) => {
    const other = await testStore();
    try {
      for (const s of sql.split('; ')) await other.owner(s);
      await other.owner('TRUNCATE TABLE schema_version');
      const again = { ownerUrl: other.ownerUrl, readUrl: other.readUrl, writeUrl: other.writeUrl, region: '' };
      await expect(migrateStore(again)).rejects.toThrow(says);
      expect((await other.owner('SELECT count() FROM schema_version FORMAT TSVRaw')).trim()).toBe('0');
      expect((await other.owner(`SELECT count() FROM system.tables WHERE database = currentDatabase() AND startsWith(name, 'expected_') FORMAT TSVRaw`)).trim()).toBe('0');
    } finally { await other.stop(); }
  }));
}, 60_000);

storeTest('a retried row counts once, and a bound value reaches both kinds of time', async () => {
  const row = { org_id: 'org_r', app_id: 'a', minute: '2026-12-27 10:00:00', signal: 'requests', reason: 'stored', rows: 7, bytes: 70, writer: 'w1', flush: 3, row: 0 } as const;
  await store.insert('usage', [row]);
  await store.insert('usage', [row, { ...row, row: 1 }]);          // the same row again, in another batch
  await store.insert('usage', [{ ...row, writer: 'w2' }]);         // another process's row, alike in all else
  expect(await store.rows(`SELECT sum(rows) AS n FROM app_usage FINAL WHERE org_id = 'org_r'`)).toEqual([{ n: 21 }]);
  const t = new Date('2026-12-27T10:00:00.250Z');
  const got = await statement(store.ownerUrl, `SELECT {t:DateTime64(3, 'UTC')} AS a, {t:DateTime64(3, 'UTC')} > {u:DateTime('UTC')} AS b, {s:String} AS s, {l:Array(String)} AS l FORMAT JSONEachRow`, { params: { t, u: t, s: "a'\t\\n\n", l: ["it's", 'a\\b', 'x\ty'] }, timeoutMs: 5000 });
  expect(JSON.parse(got)).toEqual({ a: '2026-12-27 10:00:00.250', b: 1, s: "a'\t\\n\n", l: ["it's", 'a\\b', 'x\ty'] });
  const first = new Date(0);
  expect((await statement(store.ownerUrl, `SELECT {t:DateTime64(3, 'UTC')}, {u:DateTime('UTC')} FORMAT TSVRaw`, { params: { t: first, u: first }, timeoutMs: 5000 })).trim()).toBe('1970-01-01 00:00:00.000\t1970-01-01 00:00:00');
});
