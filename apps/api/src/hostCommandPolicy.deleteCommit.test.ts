import { expect, mock, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
mock.module('./db/client', () => ({ db: {}, url: '' }));
const { enqueueDeleteAndCommit, policyFor, VOL_FLUSH_EXTRA_S } = await import('./hostCommandPolicy');

const args = { destroys: 'user-delete-sandbox' as const, hostId: 'h', sandboxId: 's', op: 'sandbox.delete' as const, payload: { sandboxId: 'payload-not-s', vsockCid: 17 } };
function txFor(failBatch = false) {
  const events: string[] = [];
  let row: any;
  return {
    events, get row() { return row; },
    tx: {
      execute: async () => { events.push('probe'); throw new Error('unexpected separate probe'); },
      insert: () => ({ values: (v: any) => { events.push('build insert'); row = v; return { row: v }; } }),
      send: async (queries: any[], opts: any) => {
        events.push('insert+commit');
        expect(opts).toEqual({ commit: true });
        expect(queries).toEqual([{ row }]);
        if (failBatch) throw new Error('final batch failed');
        return [[]];
      },
    } as any,
  };
}
test('committing delete binds live RW allowance inside the final insert, not a separate probe', async () => {
  const t = txFor();
  const id = await enqueueDeleteAndCommit(args, t.tx);
  expect(t.events).toEqual(['build insert', 'insert+commit']);
  const { visibilityTimeoutS, ...row } = t.row;
  expect(row).toEqual({ id, hostId: 'h', sandboxId: 's', op: 'sandbox.delete', payload: args.payload,
    status: 'pending', maxAttempts: policyFor('sandbox.delete').maxAttempts });
  const q = new PgDialect().sqlToQuery(visibilityTimeoutS);
  expect(q.sql).toContain('EXISTS');
  expect(q.sql).toContain('unmounted_at IS NULL');
  expect(q.sql).toContain('read_only IS NOT TRUE');
  expect(q.params).toEqual([policyFor('sandbox.delete').visibilityTimeoutS, 's', VOL_FLUSH_EXTRA_S]);
});
test('a final INSERT/COMMIT failure propagates', async () => {
  const t = txFor(true);
  await expect(enqueueDeleteAndCommit(args, t.tx)).rejects.toThrow('final batch failed');
  expect(t.events).toEqual(['build insert', 'insert+commit']);
});
for (const visibilityTimeoutS of [0, 42]) {
  test(`caller override ${visibilityTimeoutS} wins without probe or SQL expression`, async () => {
    const t = txFor();
    await enqueueDeleteAndCommit({ ...args, visibilityTimeoutS }, t.tx);
    expect(t.events).toEqual(['build insert', 'insert+commit']);
    expect(t.row.visibilityTimeoutS).toBe(visibilityTimeoutS);
  });
}
test('an absent sandbox ID retains the baseline with no probe or expression', async () => {
  const t = txFor();
  await enqueueDeleteAndCommit({ ...args, sandboxId: undefined }, t.tx);
  expect(t.events).toEqual(['build insert', 'insert+commit']);
  expect(t.row.visibilityTimeoutS).toBe(policyFor('sandbox.delete').visibilityTimeoutS);
});
