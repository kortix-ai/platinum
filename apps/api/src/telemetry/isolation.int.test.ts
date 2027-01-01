// One org never sees another's telemetry. Asked of a real ClickHouse with the real schema, as the read login the
// control plane uses, with every way around the two walls (store.ts) this file's author could think of.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { StoreError, statement } from './http';
import { schemaFiles } from './migrate';
import { TEST_ORGS, selfTest } from './selfTest';
import { TelemetryUnavailable, proveStore, query, telemetryStatus } from './store';
import { type TestStore, haveStore, storeTest, testStore } from './testStore';

let store: TestStore;
const A = 'org_a', B = 'org_b';
const now = () => new Date().toISOString();
const minute = () => now().slice(0, 16).replace('T', ' ') + ':00';
const tables = schemaFiles().flatMap((f) => f.tables);

/** As the read login: with the settings store.ts sends unless told otherwise. */
const read = async (sql: string, org: string | null = A, settings: Record<string, string | number> = { readonly: 1 }) =>
  (await statement(store.readUrl, sql, { settings: { ...(org === null ? {} : { SQL_org_id: org }), ...settings }, timeoutMs: 10_000 })).trim();
const refusal = async (p: Promise<unknown>): Promise<number | null> => {
  try { await p; } catch (e) { if (e instanceof StoreError) return e.code; throw e; }
  throw new Error('it was answered');
};

beforeAll(async () => {
  if (!haveStore) return;
  store = await testStore();
  for (const org of [A, B]) {
    await store.insert('logs', [{ org_id: org, app_id: 'app_1', ts: now(), sandbox_id: 'sbx_1', boot: 'b', pos: 0, line: `the secret of ${org}` }]);
    await store.insert('requests', [{ org_id: org, app_id: 'app_1', minute: minute(), release: 1, sandbox_id: 'sbx_1', kind: 'http', answered_by: 'app', status: 200, requests: 3, bytes_in: 1, bytes_out: 1, writer: org, flush: 1, row: 0 }]);
    await store.insert('samples', [{ org_id: org, app_id: 'app_1', minute: minute(), sandbox_id: 'sbx_1', release: 1, cpu_pct: 5 }]);
    await store.insert('spans', [{ org_id: org, app_id: 'app_1', received: now(), started: now(), trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), name: `a request of ${org}`, kind: 'server', duration_us: 1, sandbox_id: 'sbx_1', release: 1 }]);
    await store.owner(`INSERT INTO stored_until (org_id, writer, signal) VALUES ('${org}', 'box', 'logs')`);
    await store.owner(`INSERT INTO app_log_progress (org_id, app_id, sandbox_id, boot, done_to, ts) VALUES ('${org}', 'app_1', 'sbx_1', 'b', 10, now())`);
    await store.insert('usage', [{ org_id: org, app_id: 'app_1', minute: minute(), signal: 'logs', reason: 'stored', rows: org === A ? 1 : 1000, bytes: 10, writer: org, flush: 1, row: 0 }]);
  }
});
afterAll(() => store?.stop());

storeTest('an answer over 2 MiB is refused however small its rows are in the store', async () => {
  // A control character is one byte there and six in the answer: the store's own limit lets 11.8 MB of these through.
  const reasons = Array.from({ length: 120 }, (_, i) => `${i}${'\u0001'.repeat(16_384)}`);
  await store.insert('usage', reasons.map((reason, i) => ({ org_id: 'org_wide', app_id: 'app_1', minute: minute(), signal: 'logs' as const, reason, rows: 1, bytes: 1, writer: 'w', flush: 1, row: i })));
  const ask = (since: number) => query('org_wide', 'app_usage', { app: 'app_1', since: new Date(since), until: new Date(Date.now() + 60_000) });
  const e: any = await ask(0).catch((x) => x);
  expect([e?.name, e?.answer]).toEqual(['TooBroad', true]);
  expect(await ask(Date.now() + 30_000)).toEqual([]);
});

describe('the store itself, with SQL that never mentions an org', () => {
  storeTest('every table shows one org its own rows and no other', async () => {
    for (const t of tables) for (const org of [A, B]) expect([t, await read(`SELECT DISTINCT org_id FROM ${t}`, org)]).toEqual([t, org]);
  });
  storeTest('counts, extremes and FINAL are of one org too', async () => {
    for (const t of tables) {
      expect([t, await read(`SELECT count(), min(org_id), max(org_id) FROM ${t}`)]).toEqual([t, `1\t${A}\t${A}`]);
      expect([t, await read(`SELECT count() FROM ${t} WHERE org_id = '${B}' OR 1`)]).toEqual([t, '1']);
    }
    for (const t of ['app_requests', 'app_vm_samples', 'app_spans', 'app_usage', 'app_log_progress']) expect(await read(`SELECT count(), any(org_id) FROM ${t} FINAL`)).toBe(`1\t${A}`);
  });
  storeTest('unions, joins, subqueries and table functions are of one org too', async () => {
    expect(await read(`SELECT DISTINCT org_id FROM (SELECT org_id FROM app_logs UNION ALL SELECT org_id FROM app_usage)`)).toBe(A);
    expect(await read(`SELECT count() FROM app_logs l JOIN app_usage u ON l.app_id = u.app_id`)).toBe('1');
    expect(await read(`SELECT (SELECT groupUniqArray(org_id) FROM app_logs)`)).toBe(`['${A}']`);
    expect(await read(`SELECT DISTINCT org_id FROM merge(currentDatabase(), '^app_')`)).toBe(A);
  });
  storeTest('no org named: refused, in every table', async () => {
    for (const t of tables) expect([t, await refusal(read(`SELECT count() FROM ${t}`, null))]).toEqual([t, 115]);
  });
  storeTest('an org that is empty, unknown or written as SQL sees nothing', async () => {
    for (const org of ['', 'org_c', '%', `${A}' OR '1'='1`, `'${B}'`, 'NULL', `${A},${B}`, ` ${B}`]) expect([org, await read('SELECT count() FROM app_logs', org)]).toEqual([org, '0']);
  });
  storeTest('no SQL can name another org', async () => {
    expect(await refusal(read(`SELECT line FROM app_logs SETTINGS SQL_org_id = '${B}'`))).toBe(164);
    expect(await refusal(read(`SELECT line FROM app_logs SETTINGS readonly = 0, SQL_org_id = '${B}'`))).toBe(164);
    // In a subquery the setting is either refused or has no effect.
    const inner = await read(`SELECT org_id FROM (SELECT org_id FROM app_logs SETTINGS SQL_org_id = '${B}')`).catch((e) => (e as StoreError).code);
    expect([A, 164]).toContain(inner as any);
    expect(await refusal(read(`SET SQL_org_id = '${B}'`))).toBe(164);
    expect(await refusal(read(`SELECT 1; SELECT line FROM app_logs`))).toBe(62);
  });
  storeTest('the read login can change nothing, grant nothing and reach nowhere else', async () => {
    const tries = [
      `INSERT INTO app_logs (org_id) VALUES ('${A}')`, 'TRUNCATE TABLE app_logs', 'DROP TABLE app_logs', 'DROP ROW POLICY one_org ON app_logs', `ALTER TABLE app_logs DELETE WHERE 1`,
      `CREATE ROW POLICY open ON app_logs USING 1 TO ${store.reader}`, `GRANT ${store.writer} TO CURRENT_USER`, `SET ROLE ${store.writer}`, `CREATE VIEW v AS SELECT * FROM app_logs`,
      `SELECT * FROM system.query_log`, `SELECT * FROM remote('127.0.0.1', currentDatabase(), 'app_logs')`, `SELECT * FROM url('http://127.0.0.1:1/', 'CSV', 'a String')`, `SELECT * FROM file('/etc/passwd', 'CSV', 'a String')`,
    ];
    for (const settings of [{ readonly: 1 }, {}] as Record<string, number>[]) for (const sql of tries) {
      const code = await refusal(read(sql, A, settings));
      expect([sql, code !== null && [164, 291, 497, 511, 512, 60].includes(code), code]).toEqual([sql, true, code]);
    }
  });
  storeTest('two stores on one server: neither login reaches the other store', async () => {
    const other = await testStore();
    try {
      for (const t of [...tables, 'schema_version']) for (const url of [store.readUrl, store.writeUrl]) {
        const code = await refusal(statement(url, `SELECT count() FROM ${other.database}.${t}`, { settings: { SQL_org_id: A }, timeoutMs: 10_000 }));
        expect([t, code]).toEqual([t, 497]);
      }
    } finally { await other.stop(); }
  });
  storeTest('the write login reads no line, no request and no sample, and changes no table', async () => {
    const write = (sql: string) => statement(store.writeUrl, sql, { settings: { SQL_org_id: A }, timeoutMs: 10_000 });
    for (const t of ['app_logs', 'app_requests', 'app_vm_samples', 'app_spans']) for (const sql of [`SELECT * FROM ${t}`, `SELECT count() FROM ${t}`, `SELECT org_id FROM ${t}`]) expect([sql, await refusal(write(sql))]).toEqual([sql, 497]);
    for (const sql of ['TRUNCATE TABLE app_logs', 'DROP TABLE app_usage', 'ALTER TABLE app_logs DELETE WHERE 1', `SET ROLE ${store.reader}`]) expect([sql, [497, 512].includes((await refusal(write(sql)))!)]).toEqual([sql, true]);
  });
  storeTest('the same text asked for two orgs in turn never answers from the other', async () => {
    const sql = `SELECT line FROM app_logs WHERE line LIKE '%secret%'`;
    for (let i = 0; i < 20; i++) for (const org of [A, B]) {
      expect(await read(sql, org, { readonly: 1, use_query_cache: 0, use_query_condition_cache: 0 })).toBe(`the secret of ${org}`);
      expect(await read(sql, org)).toBe(`the secret of ${org}`);
    }
  });
});

describe('query()', () => {
  const range = () => ({ app: 'app_1', since: new Date(Date.now() - 3600_000), until: new Date(Date.now() + 60_000) });
  storeTest('answers of the org it is given, whatever the parameters say', async () => {
    expect(await query<any>(A, 'app_usage', range())).toEqual([{ signal: 'logs', reason: 'stored', rows: 1, bytes: 10 }]);
    expect(await query<any>(B, 'app_usage', range())).toEqual([{ signal: 'logs', reason: 'stored', rows: 1000, bytes: 10 }]);
    for (const app of [`app_1' OR org_id = '${B}`, "x\\' OR 1=1 --", 'app_1\t', 'app_1\n', '\\', '{org:String}']) expect([app, await query(A, 'app_usage', { ...range(), app })]).toEqual([app, []]);
    await expect(query(A, 'app_usage', { ...range(), org: B })).rejects.toThrow('not a parameter');
    for (const org of ['', `${A}'`, `${A}&SQL_org_id=${B}`, 'a b', 'x\n']) await expect(query(org, 'app_usage', range())).rejects.toThrow('valid org');
  });
  storeTest('many orgs at once each get their own', async () => {
    const got = await Promise.all([A, B, A, B].map((org) => query<any>(org, 'app_usage', range())));
    expect(got.map((r) => r[0].rows)).toEqual([1, 1000, 1, 1000]);
  });
});

describe('a store that does not keep orgs apart is read by nobody', () => {
  const off = async (reason: RegExp) => {
    expect((await proveStore()).ok).toBe(false);
    expect(telemetryStatus()).toMatchObject({ on: true, ready: false });
    expect(telemetryStatus().reason).toMatch(reason);
    await expect(query(A, 'app_usage', { app: 'app_1', since: new Date(0), until: new Date() })).rejects.toThrow(TelemetryUnavailable);
  };
  const on = async () => { expect(await proveStore()).toMatchObject({ ok: true, reason: null }); expect(telemetryStatus().ready).toBe(true); };

  storeTest('the policy of one table is dropped', async () => {
    await on();
    await store.owner('DROP ROW POLICY one_org ON app_vm_samples');
    await off(/another's rows in app_vm_samples/);
    await store.owner(`CREATE ROW POLICY one_org ON app_vm_samples USING org_id = getSetting('SQL_org_id') TO ${store.reader}`);
    await on();
  });
  storeTest('a second policy opens a table', async () => {
    await store.owner(`CREATE ROW POLICY open ON app_logs USING 1 TO ${store.reader}`);
    await off(/another's rows in app_logs/);
    await store.owner('DROP ROW POLICY open ON app_logs');
    await on();
  });
  storeTest('a new table is readable and has no policy', async () => {
    await store.owner(`CREATE TABLE app_new (org_id String, app_id String, ts DateTime('UTC')) ENGINE = MergeTree PARTITION BY toDate(ts) ORDER BY org_id`);
    await store.owner(`INSERT INTO app_new VALUES ${TEST_ORGS.map((o) => `('${o}', '', '2100-01-01 00:00:00')`).join(',')}`);
    await store.owner(`GRANT SELECT ON app_new TO ${store.reader}`);
    await off(/another's rows in app_new/);
    await store.owner('DROP TABLE app_new');
    await store.owner(`REVOKE SELECT ON app_new FROM ${store.reader}`);
    await on();
  });
  storeTest('a policy that lets a request without an org through', async () => {
    await store.owner('DROP ROW POLICY one_org ON app_usage');
    await store.owner(`CREATE ROW POLICY one_org ON app_usage USING org_id = getSettingOrDefault('SQL_org_id', '') TO ${store.reader}`);
    // The other tables still refuse, and one refusal is enough for the union: only this policy's text tells.
    expect(await read('SELECT count() FROM app_usage', null)).toBe('0');
    await off(/row policies of app_usage are not the one/);
    await store.owner('DROP ROW POLICY one_org ON app_usage');
    await store.owner(`CREATE ROW POLICY one_org ON app_usage USING org_id = getSetting('SQL_org_id') TO ${store.reader}`);
    await on();
  });
  storeTest('a policy that treats the test rows well and others not', async () => {
    await store.owner(`ALTER ROW POLICY one_org ON app_logs USING org_id = getSetting('SQL_org_id') OR app_id != ''`);
    expect(await read('SELECT uniqExact(org_id) FROM app_logs')).toBe('2');
    await off(/row policies of app_logs are not the one/);
    await store.owner(`ALTER ROW POLICY one_org ON app_logs USING org_id = getSetting('SQL_org_id')`);
    await on();
  });
  storeTest('a policy on the whole database, or on the read login by name', async () => {
    const login = new URL(store.readUrl).username;
    for (const [where, to] of [[`${store.database}.*`, store.reader], ['app_logs', login], ['app_logs', 'ALL']]) {
      await store.owner(`CREATE ROW POLICY more ON ${where} USING 0 TO ${to}`);
      // It shows nobody anything, so only its being there tells.
      await off(/row policies of (app_logs|app_log_progress, app_logs, .*app_usage.*) are not the one/);
      await store.owner(`DROP ROW POLICY more ON ${where}`);
      await on();
    }
  });
  storeTest('the self-test fails with an error of the store: an earlier proof is no answer to it', async () => {
    await store.owner(`CREATE VIEW app_view AS SELECT app_id FROM app_logs`);
    await store.owner(`GRANT SELECT ON app_view TO ${store.reader}`);
    await off(/refused a statement .*code 47/);
    await store.owner(`REVOKE SELECT ON app_view FROM ${store.reader}`);
    await store.owner('DROP VIEW app_view');
    await on();
  });
  storeTest('a policy that goes after the proof: the next answer is not given out, and the one after not asked for', async () => {
    await on();
    const ask = () => query(A, 'app_usage', { app: 'app_1', since: new Date(Date.now() - 3600_000), until: new Date(Date.now() + 60_000) });
    expect(await ask()).toHaveLength(1);
    // Of a table this question does not read: its answer is as good as before.
    await store.owner('DROP ROW POLICY one_org ON app_logs');
    expect(await ask()).toHaveLength(1);
    await store.owner(`CREATE ROW POLICY one_org ON app_logs USING org_id = getSetting('SQL_org_id') TO ${store.reader}`);
    await store.owner('DROP ROW POLICY one_org ON app_usage');
    expect(telemetryStatus().ready).toBe(true);
    await expect(ask()).rejects.toThrow(TelemetryUnavailable);
    await proveStore();
    expect(telemetryStatus()).toMatchObject({ ready: false, reason: expect.stringMatching(/another's rows in app_usage/) });
    await store.owner(`CREATE ROW POLICY one_org ON app_usage USING org_id = getSetting('SQL_org_id') TO ${store.reader}`);
    await on();
  });
  storeTest('a policy that is changed or joined by another after the proof: no answer is given out', async () => {
    const ask = () => query(A, 'app_usage', { app: 'app_1', since: new Date(Date.now() - 3600_000), until: new Date(Date.now() + 60_000) });
    const back = `ALTER ROW POLICY one_org ON app_usage USING org_id = getSetting('SQL_org_id')`;
    // All of them leave the test rows alone, so only a policy's text tells.
    for (const [change, undo] of [
      [`ALTER ROW POLICY one_org ON app_usage USING org_id = getSetting('SQL_org_id') OR app_id != ''`, back],
      [`ALTER ROW POLICY one_org ON app_usage AS RESTRICTIVE`, `${back} AS PERMISSIVE`],
      [`CREATE ROW POLICY more ON app_usage USING app_id != '' TO ${new URL(store.readUrl).username}`, 'DROP ROW POLICY more ON app_usage'],
      [`CREATE ROW POLICY more ON ${store.database}.* USING app_id != '' TO ${store.reader}`, `DROP ROW POLICY more ON ${store.database}.*`],
    ] as const) {
      await on();
      expect(await ask()).toHaveLength(1);
      await store.owner(change);
      expect([change, telemetryStatus().ready]).toEqual([change, true]);
      expect([change, await ask().then(() => 'answered', (e) => e.name)]).toEqual([change, 'TelemetryUnavailable']);
      await proveStore();
      expect(telemetryStatus().ready).toBe(false);
      await store.owner(undo);
    }
    await on();
  });
  storeTest('the read URL names the owner', async () => {
    const t = await selfTest(store.ownerUrl);
    expect(t.ok).toBe(false);
    const was = process.env.PT_TELEMETRY_READ_URL;
    process.env.PT_TELEMETRY_READ_URL = store.ownerUrl;
    await expect(query(A, 'app_usage', { app: 'app_1', since: new Date(0), until: new Date() })).rejects.toThrow(TelemetryUnavailable);
    process.env.PT_TELEMETRY_READ_URL = was;
    await on();
  });
  storeTest('the test rows are gone', async () => {
    await store.owner(`ALTER TABLE app_usage DROP PARTITION '2100-01-01'`);
    await off(/test row is missing in app_usage/);
  });
});
