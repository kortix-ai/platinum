// Every table of the telemetry store follows the rules that keep orgs apart and its size bounded, and every question
// asked of it names one org. The files are read as text here; isolation.int.test.ts asks a real store.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import { SCHEMA_DIR, schemaFiles } from './migrate';
import { QUERIES, type Query } from './queries';
import { TABLES } from './rows';

const files = schemaFiles();
const sql = files.flatMap((f) => f.statements);
const tables = files.flatMap((f) => f.tables);
const create = (t: string) => sql.find((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS ${t} (`))!;

test('the files run in order and split into whole statements', () => {
  expect(files.map((f) => f.version)).toEqual(files.map((_, i) => i + 1));
  expect(tables).toEqual(expect.arrayContaining(['app_logs', 'app_requests', 'app_vm_samples', 'app_usage']));
  for (const f of files) {
    const text = readFileSync(join(SCHEMA_DIR, f.name), 'utf8');
    // A comment is cut at `--`: never inside a string.
    for (const line of text.split('\n')) expect([line, (line.split('--')[0]!.split("'").length - 1) % 2]).toEqual([line, 0]);
    for (const s of f.statements) expect(s).toMatch(/^(CREATE (TABLE|ROW POLICY) IF NOT EXISTS|ALTER TABLE \w+ ADD (COLUMN|INDEX) IF NOT EXISTS|ALTER TABLE \w+ MODIFY COLUMN|GRANT) /);
  }
});

test('every table keeps orgs apart, drops whole days, and takes the self-test rows', () => {
  for (const t of tables) {
    const c = create(t);
    expect([t, /\borg_id\s+String\b/.test(c), /\bapp_id\s+String\b/.test(c)]).toEqual([t, true, true]);
    expect([t, /ORDER BY \(org_id, /.test(c)]).toEqual([t, true]);
    expect([t, /PARTITION BY toDate\(\w+\)/.test(c), /TTL toDate\(\w+\) \+ INTERVAL \d+ DAY/.test(c), /ttl_only_drop_parts = 1/.test(c)]).toEqual([t, true, true, true]);
    expect(sql).toContain(`CREATE ROW POLICY IF NOT EXISTS one_org ON ${t} USING org_id = getSetting('SQL_org_id') TO telemetry_reader`);
    expect(sql).toContain(`GRANT SELECT ON ${t} TO telemetry_reader`);
    expect(sql.filter((s) => s.startsWith('GRANT INSERT') && s.endsWith(` ON ${t} TO telemetry_writer`))).toHaveLength(1);
  }
});

test('the reader has one policy a table and only SELECT; the writer reads no line, request or sample', () => {
  for (const s of sql.filter((x) => x.includes('telemetry_reader'))) expect(s).toMatch(/^(CREATE ROW POLICY IF NOT EXISTS one_org ON|GRANT SELECT ON) /);
  const writerReads = sql.filter((s) => /^GRANT INSERT, SELECT/.test(s)).map((s) => / ON (\w+) TO/.exec(s)![1]!);
  for (const t of ['app_logs', 'app_requests', 'app_vm_samples', 'app_spans']) expect(writerReads).not.toContain(t);
  for (const t of writerReads) expect(sql).toContain(`CREATE ROW POLICY IF NOT EXISTS all_orgs ON ${t} USING 1 TO telemetry_writer`);
});

test('rows that are added up carry an identity that the table sorts by', () => {
  for (const t of ['app_requests', 'app_usage']) expect(create(t)).toMatch(/ENGINE = ReplacingMergeTree\(ingested_at\)[^]*ORDER BY \(org_id, app_id, minute, writer, flush, row\)/);
  expect(create('app_vm_samples')).toMatch(/ENGINE = ReplacingMergeTree\(ingested_at\)[^]*ORDER BY \(org_id, app_id, minute, sandbox_id\)/);
});

/** What is wrong with the way a question reads our tables. What it answers is asked of a real store: walls.int.test.ts. */
function badReads(sql: string): string[] {
  const names = tables.join('|'), wrong: string[] = [];
  const reads = [...sql.matchAll(new RegExp(`\\bFROM (${names})( FINAL)?\\s+WHERE org_id = \\{org:String\\} AND `, 'g'))];
  if (!reads.length) wrong.push('reads no table of ours');
  if (reads.length !== [...sql.matchAll(new RegExp(`\\b(${names})\\b`, 'g'))].length) wrong.push('a table is named other than as FROM table [FINAL] WHERE org_id = {org:String} AND ...');
  for (const [, t, final] of reads) if (!final && create(t!).includes('ReplacingMergeTree')) wrong.push(`${t} without FINAL`);
  // An OR beside the org, not in brackets of its own, would let other orgs' rows in. Brackets around a SELECT stay.
  let flat = sql;
  for (let was = ''; was !== flat;) { was = flat; flat = flat.replace(/\((?![^()]*\bSELECT\b)[^()]*\)/g, ' '); }
  if (/\bOR\b/i.test(flat)) wrong.push('OR without brackets');
  if (/\$\{|SETTINGS|FORMAT|;/.test(sql)) wrong.push('settings, a format or a second statement');
  return wrong;
}

test('every question names one org wherever it reads, reads no row twice, and lives here', async () => {
  for (const [name, q] of Object.entries(QUERIES) as [string, Query][]) expect([name, badReads(q.sql)]).toEqual([name, []]);
  const org = 'WHERE org_id = {org:String} AND';
  expect(badReads(`SELECT 1 FROM (SELECT 2 FROM app_logs ${org} (a = 1 OR b IN (1, 2))) WHERE x IN (SELECT y FROM app_usage FINAL ${org} 1)`)).toEqual([]);
  for (const [sql, why] of [
    [`SELECT 1 FROM app_logs, app_usage ${org} 1`, /named other than/], [`SELECT 1 FROM app_logs ${org} x IN app_usage`, /named other than/],
    [`SELECT 1 FROM app_logs l JOIN app_usage u USING app_id ${org} 1`, /reads no table/], [`SELECT 1 FROM app_logs ${org} 1 UNION ALL SELECT 1 FROM app_logs`, /named other than/],
    [`SELECT 1 FROM app_logs ${org} a = 1 OR 1`, /OR without/], [`SELECT 1 FROM (SELECT 1 FROM app_logs ${org} f(a) OR (b))`, /OR without/],
    [`SELECT 1 FROM app_usage ${org} 1`, /without FINAL/], [`SELECT 1 FROM app_logs ${org} 1 SETTINGS a = 1`, /settings/],
  ] as [string, RegExp][]) expect([sql, badReads(sql).join()]).toEqual([sql, expect.stringMatching(why)]);
  // No other file holds SQL for these tables.
  const src = join(import.meta.dir, '..');
  // books.ts and logStore.ts ask as the write login, which can read only what was stored today and how far logs are.
  const own = /^telemetry\/(queries(\/\w+)?|migrate|selfTest|store|testStore|books|logStore)\.ts$/;
  const all = [...new Set([...tables, ...Object.values(TABLES)])].join('|');
  for await (const f of new Glob('**/*.ts').scan(src)) {
    if (own.test(f) || f.endsWith('.test.ts')) continue;
    expect([f, new RegExp(`\\b(FROM|JOIN)\\s+(${all})\\b`).test(readFileSync(join(src, f), 'utf8'))]).toEqual([f, false]);
  }
});
