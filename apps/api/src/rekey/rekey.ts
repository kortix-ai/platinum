// Seals stored secrets again while PT_SECRETS_KEY is being replaced (secrets.ts ROTATION, docs/env-management.md).
//
// A kind (kinds/*.ts) says in which table and columns secrets are, and how to walk to them. All the rest is here: rows are
// read in pages and changed one at a time, a row that its owner changes at that moment keeps the change, and what is
// written was opened and compared first. A run can be stopped anywhere and started again: what it did is done.
//
// Which key a row is under is always read from the row, never remembered from what a run did. So the numbers at the end
// are what is there, also of rows that others wrote meanwhile.
import { type SQL, and, asc, getTableColumns, gt, isNotNull, or, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { type EncryptedSecret, type EncryptedSecretV2, decrypt, decryptWithAad, encrypt, encryptWithAad, sealedUnder } from '../secrets';

/** Answers the same secret under PT_SECRETS_KEY, or `enc` itself where that is not needed, or not possible. */
export type Again = <E extends EncryptedSecret | EncryptedSecretV2>(enc: E, aad?: Buffer) => E;
export type Kind<R extends Record<string, unknown> = any> = {
  /** As it is asked for on the command line. */
  name: string;
  /** `table.column` of all it seals again, as in SEALED. */
  places: string[];
  /** Global tables are written in the home region's database, whichever region this runs in. */
  scope: 'global' | 'regional';
  table: PgTable; id: PgColumn;
  /** Those of its columns that `again` reads. */
  columns: { [K in keyof R]: PgColumn };
  /** Those that secrets are in. A row where all of them are null is not read. */
  sealed: (keyof R & string)[];
  /** What is to be written, with each secret given to `again`. */
  again(row: R, again: Again): Partial<R>;
};
export const kind = <R extends Record<string, unknown>>(k: Kind<R>): Kind => k;

/**
 * Every place that has something sealed under PT_SECRETS_KEY, and what is to be done about it where that is not this
 * command. rekey.test.ts holds each `_enc` column of the schema against it.
 */
export const SEALED: Record<string, string | null> = {
  'apps.access_secret_enc': null, 'apps.runtime_env': null, 'apps.build_env': null, 'apps.previews': null, 'apps.source': null,
  'app_deployments.env_snapshot': null, 'app_deployments.build_env': null, 'app_deployments.source': null,
  'git_connections.token_enc': null,
  'agent_sessions.env_enc': null, 'agent_sessions.worker_token_enc': null, 'agent_sessions.worker_preview_token_enc': null,
  'browser_credentials.secret_enc': null, 'browser_profiles.state_enc': null, 'browser_profiles.archives': null,
  'browser_signing_keys.private_key_enc': null, 'browser_recordings.key_enc': null, 'browsers.proxy_enc': null,
  'cloud_providers.secrets_enc': null,
  'webhooks.secret_enc': 'run scripts/backfill-webhook-enc.ts',
  'app_log_targets.secret_enc': 'run scripts/rekey-log-targets.ts',
  'browser_captcha_solves.solution_enc': 'nothing to do: it is deleted within minutes',
};

/** Rows: under PT_SECRETS_KEY, with something only the previous key opens, and with something that neither opens. */
export type Count = { current: number; previous: number; unreadable: number };
export type Did = Count & { sealed: number; raced: number; failed: number };
const PAGE = 200, RUNS = 5;

/** One walk over all rows. Without `write` it only looks, and names what neither key opens. Says ids, never what is in a row. */
async function walk(k: Kind, write: boolean, say: (line: string) => void, page: number): Promise<Did> {
  const on = k.scope === 'global' ? dbGlobal : db, did: Did = { current: 0, previous: 0, unreadable: 0, sealed: 0, raced: 0, failed: 0 };
  const some = or(...k.sealed.map((c) => isNotNull(k.columns[c]!)));
  let rows: Record<string, any>[], after: string | null = null;
  do {
    rows = await on.select({ __id: k.id, ...k.columns }).from(k.table as any).where(and(some, after === null ? undefined : gt(k.id, after))).orderBy(asc(k.id)).limit(page) as Record<string, any>[];
    for (const { __id: id, ...row } of rows) {
      after = id;
      const keys = new Set<string | null>();
      try {
        const next: Record<string, unknown> = k.again(row, (enc, aad) => {
          const key = sealedUnder(enc, aad ?? null);
          keys.add(key);
          if (key !== 'previous' || !write) return enc;
          const plain = aad ? decryptWithAad(enc, aad) : decrypt(enc);
          const made = aad ? encryptWithAad(plain, aad) : encrypt(plain);
          if (sealedUnder(made, aad ?? null) !== 'current' || (aad ? decryptWithAad(made, aad) : decrypt(made)) !== plain) throw new Error('what was sealed is not what was opened');
          return made as typeof enc;
        });
        if (keys.has(null)) { did.unreadable++; if (!write) say(`UNREADABLE ${k.name} ${id}: neither key opens it`); }
        else if (keys.has('previous')) did.previous++;
        else if (keys.size) did.current++;
        const changed = Object.keys(next).filter((c) => !Bun.deepEquals(next[c], row[c]));
        if (!write || !changed.length) continue;
        // Only where all of what was read is still there: an AAD can be made of the other columns.
        const same = Object.entries(k.columns).map(([c, col]) => is(col as PgColumn, row[c]));
        const set = Object.fromEntries(changed.map((c) => [propertyOf(k.table, k.columns[c]!), next[c]]));
        const [done] = await on.update(k.table as any).set(set).where(and(sql`${k.id} = ${id}`, ...same)).returning({ id: k.id });
        if (done) did.sealed++; else did.raced++;
      } catch (e: any) { did.failed++; say(`FAILED ${k.name} ${id}: ${e?.cause?.message ?? e?.message ?? e}`); }
    }
  } while (rows.length === page);
  return did;
}
const is = (col: PgColumn, was: unknown): SQL => (was === null ? sql`${col} is null` : col.getSQLType() === 'jsonb' ? sql`${col} = ${JSON.stringify(was)}::jsonb` : sql`${col} = ${sql.param(was, col)}`);
const propertyOf = (table: PgTable, col: PgColumn): string => Object.entries(getTableColumns(table)).find(([, c]) => c === col)![0];

/**
 * Seals all rows of a kind again, and answers what is there afterwards. It goes over them until nobody changed one
 * meanwhile, RUNS times at most: a row can be made from another one that was not done yet.
 */
export async function rekey(k: Kind, o: { write: boolean; say?: (line: string) => void; page?: number }): Promise<Did> {
  const say = o.say ?? (() => {}), page = o.page ?? PAGE;
  let sealed = 0, last: Did | null = null;
  for (let i = 0; o.write && i < RUNS && (!last || last.sealed || last.raced); i++) { last = await walk(k, true, say, page); sealed += last.sealed; }
  const there = await walk(k, false, say, page);
  return { ...there, sealed, raced: last?.raced ?? 0, failed: (last?.failed ?? 0) + there.failed };
}

/** All kinds there are. Each is a file of its own, so that one can be added or taken away alone. */
export async function kinds(): Promise<Kind[]> {
  const files = [...new Bun.Glob('*.ts').scanSync(`${import.meta.dir}/kinds`)].sort();
  return Promise.all(files.map(async (f) => (await import(`./kinds/${f}`)).default as Kind));
}
