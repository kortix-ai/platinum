// Does the store itself keep one org's rows from another? Asked of the live store with the read login, because a
// login no row policy names sees every row, and nothing else would say so.
//
// Every table holds two rows for this, one each for two orgs that exist nowhere else, in a day of their own
// (2100-01-01) so that asking costs nothing and expiry never takes them. Four questions, none of which names an org
// in its SQL:
//   as org A, what is there?                          exactly A's row, in every table the login can read
//   which row policies apply to this login?           on every table that one, word for word, and no other
//   naming no org                                     refused
//   as org A, with SQL that says to be org B          refused
// Every table the login can read is asked, whoever made it: one without its policy fails all of it.
import { StoreError, statement } from './http';

export const TEST_ORGS = ['platinum-selftest-a', 'platinum-selftest-b'] as const;
export const TEST_DAY = '2100-01-01';
/** Not a tenant's: which files were applied, and the region the store belongs to. */
export const VERSION_TABLE = 'schema_version';
/** Up to when each box has stored each signal, as rows of an org that is the store's own: process.ts writes them, store.ts
 *  storedUntil reads them, and no tenant is called that. */
export const STORED_TABLE = 'stored_until', STORE_ORG = 'platinum-store';
/** What a row policy says, without the brackets and spaces a server may write it with. */
export const plainFilter = (s: string) => s.replace(/[\s()]/g, '');
export const ONE_ORG = plainFilter(`org_id = getSetting('SQL_org_id')`);
/** The row policies of the store that apply to who asks. One on the whole database has no table's name. */
export const MY_POLICIES = 'system.row_policies WHERE database = currentDatabase() AND (apply_to_all OR hasAny(apply_to_list, arrayPushBack(enabledRoles(), currentUser())))';

const UNKNOWN_SETTING = 115, READONLY = 164;
const TIMEOUT_MS = 6_000;

export type SelfTest = {
  /** Every question was answered as it must be. */
  ok: boolean;
  /** What was wrong, for the operator. null when ok. */
  reason: string | null;
  /** Tables whose test rows are not there (a store that lost its data, or was never set up). */
  missing: string[];
  tables: string[];
};

/** Throws StoreError when the store could not be asked: that says nothing about whether it keeps orgs apart. */
export async function selfTest(readUrl: string, signal?: AbortSignal): Promise<SelfTest> {
  const ask = (sql: string, org: string | null) => statement(readUrl, sql, {
    settings: { ...(org === null ? {} : { SQL_org_id: org }), readonly: 1, max_execution_time: 5 }, signal, timeoutMs: TIMEOUT_MS,
  });
  const lines = (text: string) => text.split('\n').filter(Boolean);
  const tables = lines(await ask(`SELECT name FROM system.tables WHERE database = currentDatabase() AND name != '${VERSION_TABLE}' ORDER BY name FORMAT TSVRaw`, TEST_ORGS[0]));
  const bad = (reason: string, missing: string[] = []): SelfTest => ({ ok: false, reason, missing, tables });
  if (!tables.length) return bad('the read login sees no table');
  if (tables.some((t) => !/^[a-z][a-z0-9_]*$/.test(t))) return bad('the read login sees a table that is not ours');

  const all = tables.map((t) => `SELECT '${t}' AS t, arraySort(groupUniqArray(org_id)) AS orgs FROM ${t} WHERE _partition_id = '${TEST_DAY.replaceAll('-', '')}'`).join('\nUNION ALL\n');
  const sql = `SELECT t, arrayStringConcat(orgs, ',') FROM (${all}) ORDER BY t FORMAT TSVRaw`;
  const seen = new Map(lines(await ask(sql, TEST_ORGS[0])).map((l) => l.split('\t') as [string, string]));
  const leaks = tables.filter((t) => (seen.get(t) ?? '').split(',').some((o) => o && o !== TEST_ORGS[0]));
  if (leaks.length) return bad(`one org sees another's rows in ${leaks.join(', ')}`);
  const missing = tables.filter((t) => seen.get(t) !== TEST_ORGS[0]);
  if (missing.length) return bad(`the test row is missing in ${missing.join(', ')}`, missing);

  // Two rows stand for all others only if the policy treats all rows alike, so its text is read too.
  const policies = lines(await ask(`SELECT table, is_restrictive, select_filter FROM ${MY_POLICIES} FORMAT TSVRaw`, TEST_ORGS[0]))
    .map((l) => /^([^\t]*)\t(\d)\t(.*)$/.exec(l)!).map(([, table, narrows, filter]) => ({ table: table!, is: `${table} ${narrows} ${plainFilter(filter!)}` }));
  const others = tables.filter((t) => policies.filter((p) => [t, ''].includes(p.table)).map((p) => p.is).join() !== `${t} 0 ${ONE_ORG}`);
  if (others.length) return bad(`the row policies of ${others.join(', ')} are not the one that keeps orgs apart`);

  const refused = async (code: number, q: string, org: string | null) => {
    try { await ask(q, org); return false; }
    catch (e) {
      if (e instanceof StoreError && e.code === code) return true;
      throw e;
    }
  };
  if (!await refused(UNKNOWN_SETTING, sql, null)) return bad('a query that names no org is answered');
  if (!await refused(READONLY, sql.replace(/FORMAT TSVRaw$/, `SETTINGS SQL_org_id = '${TEST_ORGS[1]}' FORMAT TSVRaw`), TEST_ORGS[0])) return bad("a query's own SQL can change which org it reads");
  return { ok: true, reason: null, missing: [], tables };
}
