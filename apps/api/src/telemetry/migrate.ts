// Brings the telemetry store to the schema this release was written for: clickhouse/*.sql, in order, each once.
//
// Everything here may run again at any time, and twice at once, and then changes nothing. A file is recorded only
// after every table was compared with what the files make and the whole store passed its self-test, so a run cut short
// anywhere is finished by the next one, and a table changed by hand is told. Runs with the owner's login, which only a
// deploy has.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { StoreError, statement, storeUrl } from './http';
import { STORED_TABLE, TEST_DAY, TEST_ORGS, VERSION_TABLE, plainFilter, selfTest } from './selfTest';

export const SCHEMA_DIR = join(import.meta.dir, '../../clickhouse');
const WRONG_PASSWORD = 516, NO_SUCH_DATABASE = 81;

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
  // The files say telemetry_reader and telemetry_writer. A role belongs to the whole server, so each database has its
  // own two: a login of one store on a server reads nothing of another.
  const READER = `${database}_reader`, WRITER = `${database}_writer`;
  if ([ownerName, reader.user, writer.user].some((u) => u === READER || u === WRITER)) throw new Error(`no login may be called ${READER} or ${WRITER}: those are the names of the roles`);
  const files = schemaFiles(o.dir).map((f) => ({ ...f, statements: f.statements.map((s) => s.replace(/\btelemetry_(reader|writer)\b/g, `${database}_$1`)) }));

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
  // One row a box and signal; a box that is gone leaves within a day.
  await owner(`CREATE TABLE IF NOT EXISTS ${STORED_TABLE} (writer String, signal LowCardinality(String), until DateTime64(3, 'UTC'), lost_at DateTime64(3, 'UTC'), at DateTime64(3, 'UTC') DEFAULT now64(3)) ENGINE = ReplacingMergeTree(at) ORDER BY (writer, signal) TTL toDateTime(at) + INTERVAL 1 DAY`);
  // Control planes read the store and test it meanwhile. Any right on a table shows it to them, so a new one gets its
  // rights last, when its policy and test rows are there, and none is given on the whole database.
  const todo = files.filter((f) => !known.has(f.version));
  for (const f of todo) {
    log(`applying ${f.name}`);
    const rights = f.statements.filter((s) => s.startsWith('GRANT '));
    for (const s of f.statements) if (!rights.includes(s)) await owner(s);
    await addTestRows(owner, f.tables);
    for (const s of rights) await owner(s);
  }
  // What the self-test and both logins need beside the rights in the files.
  const extra = [
    `GRANT SELECT ON ${VERSION_TABLE} TO ${READER}`, `GRANT SELECT ON ${VERSION_TABLE} TO ${WRITER}`,
    `GRANT SELECT ON ${STORED_TABLE} TO ${READER}`, `GRANT INSERT ON ${STORED_TABLE} TO ${WRITER}`,
    ...files.flatMap((f) => f.tables).map((t) => `GRANT SHOW ROW POLICIES ON ${t} TO ${READER}`),
  ];
  for (const s of extra) await owner(s);
  await login(owner, o.readUrl, READER, o.signal);
  await login(owner, o.writeUrl, WRITER, o.signal);
  await verify(owner, o, files);
  // A newer release's files may have changed these tables since; it checked them against all of its own.
  if (Math.max(0, ...known.keys()) <= files.length) await matches(owner, files, extra);
  if (!known.has(0) || (o.region && !theirs)) await record(owner, 0, 'region', '', o.region);
  for (const f of todo) await record(owner, f.version, f.name, f.sha256, o.region);
  return todo.map((f) => f.version);
}

const literal = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
type Owner = (sql: string) => Promise<string>;

async function record(owner: Owner, version: number, name: string, sha256: string, region: string): Promise<void> {
  await owner(`INSERT INTO ${VERSION_TABLE} (version, name, sha256, region) VALUES (${version}, ${literal(name)}, ${literal(sha256)}, ${literal(region)})`);
}

/**
 * The user a URL names, with its password, one role and no other right: a user who has any is refused, and stays as they
 * are. The password is sent as a salted hash, and only when it is new.
 */
async function login(owner: Owner, url: string, role: string, signal?: AbortSignal): Promise<void> {
  const { user, password } = storeUrl(url);
  if (!password) throw new Error(`the ${role} URL has no password`);
  const name = `\`${user.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``;
  const salt = createHash('sha256').update(crypto.randomUUID()).digest('hex').slice(0, 32);
  const identified = `IDENTIFIED WITH sha256_hash BY '${createHash('sha256').update(password + salt).digest('hex').toUpperCase()}' SALT '${salt}'`;
  await owner(`CREATE USER IF NOT EXISTS ${name} ${identified}`);
  const rights = await owner(`SELECT access_type FROM system.grants WHERE user_name = ${literal(user)} UNION ALL SELECT granted_role_name FROM system.role_grants WHERE user_name = ${literal(user)} AND (granted_role_name != '${role}' OR with_admin_option) FORMAT TSVRaw`);
  if (rights.trim()) throw new Error(`the ${role} login has rights of its own (${[...new Set(rights.trim().split('\n'))].slice(0, 5).join(', ')}); it may have that role and nothing else`);
  try { await statement(url, 'SELECT 1', { signal, timeoutMs: 10_000 }); }
  catch (e) {
    if (!(e instanceof StoreError) || (e.code !== WRONG_PASSWORD && e.code !== NO_SUCH_DATABASE)) throw e;
    if (e.code === WRONG_PASSWORD) await owner(`ALTER USER ${name} ${identified}`);
  }
  await owner(`GRANT ${role} TO ${name}`);
  await owner(`ALTER USER ${name} DEFAULT ROLE ${role}`);
}

/** The two rows the self-test asks for, where they are not there yet. */
async function addTestRows(owner: Owner, tables: string[]): Promise<void> {
  for (const t of tables) {
    const time = /^toDate\((\w+)\)$/.exec((await owner(`SELECT partition_key FROM system.tables WHERE database = currentDatabase() AND name = '${t}' FORMAT TSVRaw`)).trim())?.[1];
    if (!time) throw new Error(`${t} is not partitioned by the day of a time`);
    await owner(`INSERT INTO ${t} (org_id, app_id, ${time}) SELECT org, '', '${TEST_DAY} 00:00:00' FROM (SELECT arrayJoin(['${TEST_ORGS.join("', '")}']) AS org) WHERE org NOT IN (SELECT org_id FROM ${t} WHERE _partition_id = '${TEST_DAY.replaceAll('-', '')}')`);
  }
}

/** Everything the files make is there, does its job, and keeps orgs apart. */
async function verify(owner: Owner, o: MigrateOptions, files: SchemaFile[]): Promise<void> {
  const want = files.flatMap((f) => f.tables);
  const has = (await owner(`SELECT name FROM system.tables WHERE database = currentDatabase() FORMAT TSVRaw`)).split('\n');
  const gone = want.filter((t) => !has.includes(t));
  if (gone.length) throw new Error(`the store has no table ${gone.join(', ')}`);

  let t = await selfTest(o.readUrl, o.signal);
  if (t.missing.length) {
    await addTestRows(owner, t.missing);
    t = await selfTest(o.readUrl, o.signal);
  }
  if (!t.ok) throw new Error(`the store failed its self-test: ${t.reason}`);
  const unseen = want.filter((w) => !t.tables.includes(w));
  if (unseen.length) throw new Error(`the read login may not read ${unseen.join(', ')}`);
  // An insert of nothing asks for the same right as a real one.
  for (const table of want) await statement(o.writeUrl, `INSERT INTO ${table} (org_id) SELECT '' WHERE 0`, { signal: o.signal, timeoutMs: 10_000 });
}

const TRIAL = 'expected_';
const TRIAL_OLD_MS = 10 * 60_000;

/**
 * Every table, row policy and right is what the files say, or this throws with each difference. IF NOT EXISTS passes
 * over a table that is there but lacks a column, its expiry or its order. So the files make their tables once more,
 * empty and under names of their own, and the store is asked to describe both.
 */
async function matches(owner: Owner, files: SchemaFile[], extra: string[]): Promise<void> {
  const mark = `${TRIAL}${Date.now()}_${crypto.randomUUID().slice(0, 4)}_`;
  const statements = files.flatMap((f) => f.statements), tables = files.flatMap((f) => f.tables);
  const drop = async (names: string[]) => { for (const t of names) await owner(`DROP TABLE IF EXISTS ${t}`); };
  const trials = (await owner(`SELECT name FROM system.tables WHERE database = currentDatabase() AND startsWith(name, '${TRIAL}') FORMAT TSVRaw`)).split('\n').filter(Boolean);
  // Left by a run that was killed.
  await drop(trials.filter((t) => Date.now() - Number(t.split('_')[1]) > TRIAL_OLD_MS));
  const wrong: string[] = [];
  try {
    for (const s of statements) if (/^(CREATE|ALTER) TABLE /.test(s)) await owner(s.replace(/^(CREATE TABLE IF NOT EXISTS|ALTER TABLE) (\w+)/, `$1 ${mark}$2`));
    const all = await describe(owner);
    for (const t of tables) {
      const has = all.get(t) ?? new Map<string, string>();
      // Of the table's settings only those the files name: the rest are the server's own defaults, which it may change.
      const named = new Set(statements.filter((s) => new RegExp(`^(CREATE TABLE IF NOT EXISTS|ALTER TABLE) ${t}\\b`).test(s)).flatMap((s) => [...s.slice(s.search(/\bSETTINGS\b/)).matchAll(/(\w+) = /g)].map((m) => `setting ${m[1]}`)));
      for (const [what, want] of all.get(`${mark}${t}`) ?? []) {
        if (what.startsWith('setting ') && !named.has(what)) continue;
        const is = has.get(what);
        if (is === undefined) wrong.push(`${t} has no ${what}`);
        else if (is !== want) wrong.push(`${t}: ${what} is ${is || 'empty'}, not ${want || 'empty'}`);
      }
    }
  } finally {
    await drop(tables.map((t) => `${mark}${t}`)).catch(() => {});
  }
  const wanted = new Set(statements.flatMap((s) => { const m = /^CREATE ROW POLICY IF NOT EXISTS (\w+) ON (\w+) USING (.+) TO (\w+)$/s.exec(s); return m ? [`${m[1]} ON ${m[2]} USING ${plainFilter(m[3]!)} TO ${m[4]}`] : []; }));
  const found = (await owner(`SELECT short_name, table, select_filter, if(apply_to_all, 'everybody', arrayStringConcat(apply_to_list, ',')) FROM system.row_policies WHERE database = currentDatabase() FORMAT TSVRaw`))
    // One on the whole database has no table's name.
    .split('\n').filter(Boolean).map((l) => l.split('\t')).filter(([, t]) => !t || tables.includes(t)).map(([name, t, filter, to]) => `${name} ON ${t || '*'} USING ${plainFilter(filter!)} TO ${to}`);
  for (const p of wanted) if (!found.includes(p)) wrong.push(`no row policy ${p}`);
  // Policies widen each other: one more could show the reader another org's rows.
  for (const p of found) if (!wanted.has(p)) wrong.push(`a row policy no file makes: ${p}`);

  const rights = new Set([...statements, ...extra].flatMap((s) => { const m = /^GRANT (.+) ON (\S+) TO (\w+)$/s.exec(s); return m ? m[1]!.split(', ').map((r) => `${r} ON ${m[2]!.replace(/^\w+\./, '')} TO ${m[3]}`) : []; }));
  const roles = `(${[...new Set([...rights].map((r) => literal(r.split(' TO ')[1]!)))].join(', ')})`;
  const given = (await owner(`SELECT role_name, access_type, ifNull(database = currentDatabase(), 0), ifNull(table, '*'), column IS NULL AND NOT is_partial_revoke AND NOT grant_option FROM system.grants WHERE role_name IN ${roles} UNION ALL SELECT role_name, concat('the role ', granted_role_name), 0, '*', 0 FROM system.role_grants WHERE role_name IN ${roles} FORMAT TSVRaw`))
    .split('\n').filter(Boolean).map((l) => l.split('\t')).map(([role, right, here, table, plain]) => `${right} ON ${here === '1' ? '' : 'elsewhere '}${table}${plain === '1' ? '' : ' (in part, or to pass on)'} TO ${role}`);
  for (const r of rights) if (!given.includes(r)) wrong.push(`no right ${r}`);
  for (const r of given) if (!rights.has(r)) wrong.push(`a right no file gives: ${r}`);
  if (wrong.length) throw new Error(`the store differs from the files: ${wrong.slice(0, 10).join('; ')}${wrong.length > 10 ? `; and ${wrong.length - 10} more` : ''}`);
}

/** Each table's columns, indexes, keys, expiry and settings, as this server writes them. */
async function describe(owner: Owner): Promise<Map<string, Map<string, string>>> {
  const all = new Map<string, Map<string, string>>();
  const note = (t: string, what: string, is: string) => { if (!all.has(t)) all.set(t, new Map()); all.get(t)!.set(what, is); };
  const ask = async (sql: string) => (await owner(`${sql} FORMAT JSONCompactEachRow`)).split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
  const [tables, columns, indexes] = await Promise.all([
    ask(`SELECT name, engine_full, partition_key, sorting_key, primary_key FROM system.tables WHERE database = currentDatabase()`),
    ask(`SELECT table, name, concat(type, ' ', default_kind, ' ', default_expression, ' ', compression_codec) FROM system.columns WHERE database = currentDatabase()`),
    ask(`SELECT table, name, concat(type_full, ' ', expr, ' ', toString(granularity)) FROM system.data_skipping_indices WHERE database = currentDatabase()`),
  ]);
  for (const [t, full, partition, sort, primary] of tables) {
    note(t!, 'engine', full!.split(/ (?:PARTITION|PRIMARY|ORDER) BY /)[0]!);
    note(t!, 'partition key', partition!); note(t!, 'sort key', sort!); note(t!, 'primary key', primary!);
    note(t!, 'expiry', / TTL (.+?)(?: SETTINGS |$)/s.exec(full!)?.[1] ?? '');
    for (const m of (full!.split(' SETTINGS ')[1] ?? '').matchAll(/(\w+) = ('[^']*'|[^,]+)/g)) note(t!, `setting ${m[1]}`, m[2]!);
  }
  for (const [t, name, is] of columns) note(t!, `column ${name}`, is!.trim());
  for (const [t, name, is] of indexes) note(t!, `index ${name}`, is!);
  return all;
}
