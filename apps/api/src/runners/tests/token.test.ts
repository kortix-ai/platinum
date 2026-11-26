// Upload tokens (token.ts) without a database: the route is public, so a
// bearer that is not what mintUploadToken makes must be refused before any
// statement runs, and a token past its upload cap is told apart from an
// unknown one by the same statement that counts the use.
import { beforeEach, expect, mock, test } from 'bun:test';

const queries: string[] = [];
let row: Record<string, unknown> | undefined;
const sql = async (strings: TemplateStringsArray) => {
  queries.push(strings.join('?'));
  return row ? [row] : [];
};
mock.module('../../db/client', () => ({ sql, db: {} }));
const { UPLOADS_PER_TOKEN_MAX, verifyUploadToken } = await import('./token');

const WELL_FORMED = `ptt_${'A'.repeat(42)}_`; // 4 + 43: what randomBytes(32).toString('base64url') gives

beforeEach(() => { queries.length = 0; row = undefined; });

test('a bearer that is not a minted token never reaches the database', async () => {
  for (const t of [
    null, undefined, '', 'ptt_', 'ptt_nope', `ptt_${'A'.repeat(42)}`, `ptt_${'A'.repeat(44)}`, `ptt_${'A'.repeat(42)}+`,
    `ptt_${'A'.repeat(42)}=`, `ptt_${'a'.repeat(96)}`, `pt_${'A'.repeat(44)}`, `PTT_${'A'.repeat(43)}`, `${WELL_FORMED}\n`,
  ]) expect(await verifyUploadToken(t)).toBeNull();
  expect(queries).toEqual([]);
  // The shape alone is not a grant: one statement, no row, refused.
  expect(await verifyUploadToken(WELL_FORMED)).toBeNull();
  expect(queries.length).toBe(1);
});

test('the cap: up to UPLOADS_PER_TOKEN_MAX uploads are granted, then the token is capped, in one statement each', async () => {
  const base = { org_id: 'o', repo: 'a/b', sandbox_id: 's', runner_name: 'r' };
  row = { ...base, uploads: UPLOADS_PER_TOKEN_MAX };
  expect(await verifyUploadToken(WELL_FORMED)).toEqual({ orgId: 'o', repo: 'a/b', sandboxId: 's', runnerName: 'r' });
  row = { ...base, uploads: UPLOADS_PER_TOKEN_MAX + 1 };
  expect(await verifyUploadToken(WELL_FORMED)).toBe('capped');
  expect(queries.length).toBe(2);
  expect(queries[1]).toContain('RETURNING');
});
