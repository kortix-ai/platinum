// Brings the telemetry store to the schema this release was written for: clickhouse/*.sql, in order, each once.
//
// Everything here may run again at any time, and twice at once, and then changes nothing. A file is recorded only
// after what it makes was looked for and the whole store passed its self-test, so a run cut short anywhere is
// finished by the next one. Runs with the owner's login, which only a deploy has.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { StoreError, statement, storeUrl } from './http';
import { TEST_DAY, TEST_ORGS, VERSION_TABLE, selfTest } from './selfTest';

export const SCHEMA_DIR = join(import.meta.dir, '../../clickhouse');
const READER = 'telemetry_reader', WRITER = 'telemetry_writer';
const NOT_ALLOWED = 497, WRONG_PASSWORD = 516, NOT_PARSED = 62;

export type SchemaFile = { version: number; name: string; sha256: string; statements: string[]; tables: string[] };

/** The files in order. Throws when the numbers do not run 1, 2, 3... */
export function schemaFiles(dir = SCHEMA_DIR): SchemaFile[] {
  return readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((name, i) => {
    const text = readFileSync(join(dir, name), 'utf8');
    const version = Number(/^(\d{4})_[a-z0-9_]+\.sql$/.exec(name)?.[1] ?? NaN);
    if (version !== i + 1) throw new Error(`${name}: expected file number ${String(i + 1).padStart(4, '0')}`);
    // No string in these files holds `--` or ends a line with `;` (schema.test.ts).
    const statements = text.replace(/--.*$/gm, '').split(/;\s*$/m).map((s) => s.trim()).filter(Boolean);
    const tables = [...text.matchAll(/^CREATE TABLE IF NOT EXISTS (\w+)/gm)].map((m) => m[1]!);
    return { version, name, sha256: createHash('sha256').update(text).digest('hex'), statements, tables };
  });
}

export type MigrateOptions = { ownerUrl: string; readUrl: string; writeUrl: string; region: string; dir?: string; signal?: AbortSignal; log?: (line: string) => void };

/** Returns the versions applied by this run. Throws with what is wrong; the store is then as usable as it was. */
export async function migrateStore(o: MigrateOptions): Promise<number[]> {
  const log = o.log ?? (() => {});
  const owner = (sql: string) => statement(o.ownerUrl, sql, { signal: o.signal, timeoutMs: 30_000 });
  const { database, user: ownerName } = storeUrl(o.ownerUrl);
  const reader = storeUrl(o.readUrl), writer = storeUrl(o.writeUrl);
  if (new Set([ownerName, reader.user, writer.user]).size !== 3) throw new Error('the owner, read and write logins must be three different users');
  if (reader.database !== database || writer.database !== database) throw new Error('the owner, read and write URLs must name the same database');
  const files = schemaFiles(o.dir);

  // Not through the connection's own database: it may not exist yet.
  const anywhere = new URL(o.ownerUrl); anywhere.pathname = '/default';
  await statement(anywhere.href, `CREATE DATABASE IF NOT EXISTS ${database}`, { signal: o.signal, timeoutMs: 30_000 });
  await owner(`CREATE TABLE IF NOT EXISTS ${VERSION_TABLE} (version UInt32, name String, sha256 String, region String, applied_at DateTime64(3, 'UTC') DEFAULT now64(3)) ENGINE = ReplacingMergeTree(applied_at) ORDER BY version`);
  // Version 0 is the store itself: the region it belongs to. Rows never cross regions, so another region stops here.
  const known = new Map((await owner(`SELECT version, sha256, region FROM ${VERSION_TABLE} FINAL FORMAT TSVRaw`)).split('\n').filter(Boolean).map((l) => { const [v, sha256, region] = l.split('\t'); return [Number(v), { sha256, region }] as const; }));
  const theirs = known.get(0)?.region ?? '';
  if (theirs && theirs !== o.region) throw new Error(`this store belongs to region ${theirs}, not ${o.region || '(none)'}`);
  for (const f of files) {
    const was = known.get(f.version);
    if (was && was.sha256 !== f.sha256) throw new Error(`${f.name} was changed after it was applied; a change is a new file`);
  }

  await owner(`CREATE ROLE IF NOT EXISTS ${READER}, ${WRITER}`);
  const todo = files.filter((f) => !known.has(f.version));
  for (const f of todo) {
    log(`applying ${f.name}`);
    for (const s of f.statements) await owner(s);
  }
  await owner(`GRANT SELECT ON ${VERSION_TABLE} TO ${READER}, ${WRITER}`);
  await login(owner, o.readUrl, READER, o.signal);
  await login(owner, o.writeUrl, WRITER, o.signal);
  await verify(owner, o, files);
  if (!known.has(0) || (o.region && !theirs)) await record(owner, 0, 'region', '', o.region);
  for (const f of todo) await record(owner, f.version, f.name, f.sha256, o.region);
  return todo.map((f) => f.version);
}

const literal = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
type Owner = (sql: string) => Promise<string>;

async function record(owner: Owner, version: number, name: string, sha256: string, region: string): Promise<void> {
  await owner(`INSERT INTO ${VERSION_TABLE} (version, name, sha256, region) VALUES (${version}, ${literal(name)}, ${literal(sha256)}, ${literal(region)})`);
}

/** The user a URL names, with its password and one role. Its password is sent as a salted hash, and only when it is new. */
async function login(owner: Owner, url: string, role: string, signal?: AbortSignal): Promise<void> {
  const { user, password } = storeUrl(url);
  if (!password) throw new Error(`the ${role} URL has no password`);
  const name = `\`${user.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``;
  const salt = createHash('sha256').update(crypto.randomUUID()).digest('hex').slice(0, 32);
  const identified = `IDENTIFIED WITH sha256_hash BY '${createHash('sha256').update(password + salt).digest('hex').toUpperCase()}' SALT '${salt}'`;
  await owner(`CREATE USER IF NOT EXISTS ${name} ${identified}`);
  try { await statement(url, 'SELECT 1', { signal, timeoutMs: 10_000 }); }
  catch (e) {
    if (!(e instanceof StoreError) || (e.code !== WRONG_PASSWORD && e.code !== 81 /* no right to the database yet */)) throw e;
    if (e.code === WRONG_PASSWORD) await owner(`ALTER USER ${name} ${identified}`);
  }
  await owner(`GRANT ${role} TO ${name}`);
  await owner(`ALTER USER ${name} DEFAULT ROLE ${role}`);
}

/** Everything the files make is there, does its job, and keeps orgs apart. */
async function verify(owner: Owner, o: MigrateOptions, files: SchemaFile[]): Promise<void> {
  const want = files.flatMap((f) => f.tables);
  const has = new Map((await owner(`SELECT name, partition_key FROM system.tables WHERE database = currentDatabase() FORMAT TSVRaw`)).split('\n').filter(Boolean).map((l) => l.split('\t') as [string, string]));
  const gone = want.filter((t) => !has.has(t));
  if (gone.length) throw new Error(`the store has no table ${gone.join(', ')}`);

  let t = await selfTest(o.readUrl, o.signal);
  if (t.missing.length) {
    for (const table of t.missing) {
      const time = /^toDate\((\w+)\)$/.exec(has.get(table) ?? '')?.[1];
      if (!time) throw new Error(`${table} is not partitioned by the day of a time`);
      await owner(`INSERT INTO ${table} (org_id, app_id, ${time}) VALUES ${TEST_ORGS.map((org) => `('${org}', '', '${TEST_DAY} 00:00:00')`).join(', ')}`);
    }
    t = await selfTest(o.readUrl, o.signal);
  }
  if (!t.ok) throw new Error(`the store failed its self-test: ${t.reason}`);
  const unseen = want.filter((w) => !t.tables.includes(w));
  if (unseen.length) throw new Error(`the read login may not read ${unseen.join(', ')}`);
  // An insert of nothing asks for the same right as a real one.
  for (const table of want) await statement(o.writeUrl, `INSERT INTO ${table} (org_id) SELECT '' WHERE 0`, { signal: o.signal, timeoutMs: 10_000 });
}
