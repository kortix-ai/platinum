// Seals stored secrets again while PT_SECRETS_KEY is being replaced (secrets.ts ROTATION, docs/env-management.md).
//
// A kind (kinds/*.ts) says in which table and columns secrets are, and how to walk to them. All the rest is here: rows are
// read in pages and changed one at a time, a row that its owner changes at that moment keeps the change, and what is
// written was opened and compared first. A run can be stopped anywhere and started again: what it did is done.
//
// Which key a row is under is always read from the row, never remembered from what a run did. The numbers are what was
// there when it was read. They cannot say that nobody writes with the previous key any more: the runbook has how that is
// known, and only then what the numbers are good for.
import { type SQL, and, asc, getTableColumns, isNotNull, or, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { type EncryptedSecret, type EncryptedSecretV2, decrypt, decryptWithAad, encrypt, encryptWithAad, sealedUnder } from '../secrets';

/**
 * Answers the same secret under PT_SECRETS_KEY, or `enc` itself where that is not needed, or not possible. Give it all that
 * is where a secret belongs, whatever it is: undefined is nothing, and what is no sealed value counts as unreadable.
 */
export type Again = <E extends EncryptedSecret | EncryptedSecretV2 | undefined>(enc: E, aad?: Buffer) => E;
export type Kind<R extends Record<string, unknown> = any> = {
  /** As it is asked for on the command line. */
  name: string;
  /** `table.column` of all it seals again, as in SEALED. */
  places: string[];
  /** Global tables are written in the home region's database, whichever region this runs in. */
  scope: 'global' | 'regional';
  table: PgTable;
  /** What tells a row from all others, and is printed. */
  id: PgColumn | SQL<string>;
  /** Those of its columns that `again` reads. Of a jsonb one, NULL is undefined, and null is a JSON null that somebody stored. */
  columns: { [K in keyof R]: PgColumn };
  /** Those that secrets are in. A row where all of them are null is not read. */
  sealed: (keyof R & string)[];
  /** How many rows are read at once, where one can be large. */
  page?: number;
  /** What is to be written, with each secret given to `again`. One that cannot be read keeps none of the others from being done. */
  again(row: R, again: Again): Partial<R>;
  /** Those rows are read too, as `again` says which of them may be so. */
  all?: true;
  /** Only these rows are read, of a table that has other things in it as well. */
  only?: SQL;
};
export const kind = <R extends Record<string, unknown>>(k: Kind<R>): Kind => k;

/**
 * Every place that has something sealed under PT_SECRETS_KEY, and what is to be done about it where that is not this
 * command. rekey.test.ts holds each `_enc` column of the schema against it.
 */
export const SEALED: Record<string, string | null> = {
  'apps.access_secret_enc': null, 'apps.runtime_env': null, 'apps.build_env': null, 'apps.previews': null, 'apps.source': null,
  'app_deployments.env_snapshot': null, 'app_deployments.build_env': null, 'app_deployments.source': null,
  'app_projects.runtime_env': null, 'app_projects.build_env': null,
  'git_connections.token_enc': null,
  'agent_sessions.env_enc': null, 'agent_sessions.worker_token_enc': null, 'agent_sessions.worker_preview_token_enc': null,
  'browser_credentials.secret_enc': null, 'browser_profiles.state_enc': null, 'browser_profiles.archives': null,
  'browser_signing_keys.private_key_enc': null, 'browser_recordings.key_enc': null, 'browsers.proxy_enc': null,
  'cloud_providers.secrets_enc': null,
  'webhooks.secret_enc': 'run scripts/backfill-webhook-enc.ts',
  'app_log_targets.secret_enc': 'run scripts/rekey-log-targets.ts',
  'browser_captcha_solves.solution_enc': null, 'host_commands.payload': null,
};

/** Rows: under PT_SECRETS_KEY, with something only the previous key opens, and with something that neither opens. */
export type Count = { current: number; previous: number; unreadable: number };
type Did = Count & { sealed: number; raced: number; failed: number };
const PAGE = 200, RUNS = 5;

/** What this command says of an error. Never its message: one of the database can quote the row it is about. */
const CODES: Record<string, string> = {
  '40001': 'serialization failure', '40P01': 'deadlock', '55P03': 'lock not available', '57014': 'statement timeout', '57P01': 'the server is going down',
  '53300': 'too many connections', '42501': 'not allowed', '25006': 'read-only', '42P01': 'no such table', '42703': 'no such column', '23514': 'check constraint',
  '23505': 'unique constraint', '28P01': 'wrong password', '3D000': 'no such database', CONNECT_TIMEOUT: 'no answer', CONNECTION_CLOSED: 'connection closed', CONNECTION_ENDED: 'connection ended',
  CONNECTION_DESTROYED: 'connection destroyed', ECONNREFUSED: 'connection refused', ECONNRESET: 'connection reset',
};
const MISMATCH = new Error(), LOSSY = new Error();
export function told(e: any): string {
  if (e === MISMATCH) return 'what was sealed is not what was opened, so it was not written';
  if (e === LOSSY) return 'something in it, like a number of more than 15 digits, would not be written as it is there, so nothing of the row was';
  const code = [e?.code, e?.cause?.code].find((c) => typeof c === 'string' && Object.hasOwn(CODES, c));
  return code ? `${CODES[code]} (${code})` : 'an error that this command has no name for, so it does not show it';
}

const json = (col: PgColumn): boolean => col.getSQLType() === 'jsonb';
/** One walk over all rows. Without `write` it only looks, and names what neither key opens. Says ids, never what is in a row. */
async function walk(k: Kind, write: boolean, say: (line: string) => void, page: number): Promise<Did> {
  const on = k.scope === 'global' ? dbGlobal : db, did: Did = { current: 0, previous: 0, unreadable: 0, sealed: 0, raced: 0, failed: 0 };
  const some = k.all ? undefined : or(...k.sealed.map((c) => isNotNull(k.columns[c]!))), columns = Object.entries(k.columns) as [string, PgColumn][];
  // As text, because NULL and a JSON null are both null once they are read.
  const select = Object.fromEntries(columns.map(([c, col]) => [c, json(col) ? sql<string | null>`${col}::text` : col]));
  let rows: Record<string, any>[], after: string | null = null;
  do {
    rows = await on.select({ __id: k.id, ...select }).from(k.table as any).where(and(some, k.only, after === null ? undefined : sql`${k.id} > ${after}`)).orderBy(asc(k.id)).limit(page) as Record<string, any>[];
    for (const { __id: id, ...was } of rows) {
      after = id;
      const keys = new Set<string | null>();
      try {
        const row = Object.fromEntries(columns.map(([c, col]) => [c, !json(col) ? was[c] : was[c] === null ? undefined : JSON.parse(was[c])]));
        const next: Record<string, unknown> = k.again(row, (enc, aad) => {
          if (enc === undefined) return enc;
          const key = sealedUnder(enc, aad ?? null);
          keys.add(key);
          if (key !== 'previous' || !write) return enc;
          const plain = aad ? decryptWithAad(enc, aad) : decrypt(enc);
          const made = aad ? encryptWithAad(plain, aad) : encrypt(plain);
          if (sealedUnder(made, aad ?? null) !== 'current' || (aad ? decryptWithAad(made, aad) : decrypt(made)) !== plain) throw MISMATCH;
          return made as typeof enc;
        });
        if (keys.has(null)) { did.unreadable++; if (!write) say(`UNREADABLE ${k.name} ${id}: neither key opens it`); }
        else if (keys.has('previous')) did.previous++;
        else if (keys.size) did.current++;
        const changed = Object.keys(next).filter((c) => !Bun.deepEquals(next[c], row[c]));
        if (!write || !changed.length) continue;
        // A jsonb column is written whole. What is beside the secret has to be what is there, and only the database can say
        // so: here a number past 2^53 is another one as soon as it is read.
        const whole = changed.filter((c) => json(k.columns[c]!)).map((c) => sql`${JSON.stringify(row[c])}::jsonb = ${was[c]}::jsonb`);
        if (whole.length && !(await on.execute<{ kept: boolean }>(sql`select ${and(...whole)} as kept`))[0]!.kept) throw LOSSY;
        // Only where all of what was read is still there: an AAD can be made of the other columns.
        const same = columns.map(([c, col]) => is(col, was[c]));
        const set = Object.fromEntries(changed.map((c) => [propertyOf(k.table, k.columns[c]!), next[c]]));
        const [done] = await on.update(k.table as any).set(set).where(and(sql`${k.id} = ${id}`, ...same)).returning({ id: k.id });
        if (done) did.sealed++; else did.raced++;
      } catch (e) { did.failed++; say(`FAILED ${k.name} ${id}: ${told(e)}`); }
    }
  } while (rows.length === page);
  return did;
}
const is = (col: PgColumn, was: unknown): SQL => (was === null ? sql`${col} is null` : json(col) ? sql`${col} = ${was}::jsonb` : sql`${col} = ${sql.param(was, col)}`);
const propertyOf = (table: PgTable, col: PgColumn): string => Object.entries(getTableColumns(table)).find(([, c]) => c === col)![0];

type How = { say?: (line: string) => void; page?: number };
/**
 * Seals all rows of a kind again. It goes over them until nobody changed one meanwhile, RUNS times at most: a row can be
 * made from another one that was not done yet.
 */
export async function rekey(k: Kind, { say = () => {}, page = k.page ?? PAGE }: How = {}): Promise<Pick<Did, 'sealed' | 'raced' | 'failed'>> {
  let sealed = 0, last: Did | null = null;
  for (let i = 0; i < RUNS && (!last || last.sealed || last.raced); i++) { last = await walk(k, true, say, page); sealed += last.sealed; }
  return { sealed, raced: last!.raced, failed: last!.failed };
}
/** What is there now. A row it could not look at counts as unreadable. */
export async function count(k: Kind, { say = () => {}, page = k.page ?? PAGE }: How = {}): Promise<Count> {
  const { current, previous, unreadable, failed } = await walk(k, false, say, page);
  return { current, previous, unreadable: unreadable + failed };
}

/** All kinds there are. Each is a file of its own, so that one can be added or taken away alone. */
export async function kinds(): Promise<Kind[]> {
  const files = [...new Bun.Glob('*.ts').scanSync(`${import.meta.dir}/kinds`)].sort();
  return Promise.all(files.map(async (f) => (await import(`./kinds/${f}`)).default as Kind));
}
