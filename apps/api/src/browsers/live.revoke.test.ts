// Revoking a live link on a regional control plane. token_revocations is a GLOBAL table
// (db/ownership.ts): on a regional control plane its copy is replicated and read-only
// (scripts/regional-grants.ts), so a revoke written through `db` there answered 500, audited
// nothing, closed nothing, and the link kept working until its expiry. Here the regional handle
// refuses the write the way the replica does; the revocation must land through dbGlobal, and
// the browser must still be read from the region's own `db`.
import { expect, mock, test } from 'bun:test';

const globalInserts: { table: unknown; values: unknown }[] = [];
const regionalReads: string[] = [];
// Snapshot the real modules first, so every other export they carry survives.
const realClient = { ...(await import('../db/client')) };
const realGlobal = { ...(await import('../db/global')) };
const browserRow = { id: 'brw_01KXREV0000000000000000000', orgId: 'org_reg', sandboxId: 'sbx_01KXREV0000000000000000000', deletedAt: null };
const chain = (rows: unknown[]) => {
  const c: any = { from: () => c, where: () => c, limit: async () => rows };
  return c;
};
mock.module('../db/client', () => ({
  ...realClient,
  db: {
    select: () => { regionalReads.push('select'); return chain([browserRow]); },
    insert: () => { throw new Error('permission denied for table token_revocations'); },
    execute: async () => { throw new Error('permission denied for table token_revocations'); },
  },
}));
mock.module('../db/global', () => ({
  ...realGlobal,
  dbGlobal: {
    insert: (table: unknown) => ({
      values: (values: unknown) => ({ onConflictDoNothing: async () => { globalInserts.push({ table, values }); } }),
    }),
  },
}));
const { revokeLiveUrl, revocationKey, onHandoffChange } = await import('./live');
const { tokenRevocations } = await import('../db/schema');

test('a live link revoke writes token_revocations through dbGlobal, and closes this process\'s sockets', async () => {
  const closed: [string, string][] = [];
  onHandoffChange({ started: () => {}, ended: () => {}, revoked: (s, k) => { closed.push([s, k]); } });
  const link = 'lvl_01KXREV0000000000000000001';
  const auth = { orgId: 'org_reg', userId: 'usr_1', apiKeyId: null } as any;
  expect(await revokeLiveUrl(auth, browserRow.id, link)).toEqual({ id: link, revoked: true });
  expect(regionalReads).toEqual(['select']);
  expect(globalInserts).toEqual([{ table: tokenRevocations, values: { token: revocationKey(browserRow.id, link), reason: 'live link revoked' } }]);
  expect(closed).toEqual([[browserRow.sandboxId, link]]);
});
