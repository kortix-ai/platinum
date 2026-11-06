import { expect, mock, test } from 'bun:test';
mock.module('./db/client', () => ({ db: {}, url: '' }));
const { enqueueDeleteAndCommit, policyFor, VOL_FLUSH_EXTRA_S } = await import('./hostCommandPolicy');

const args = { destroys: 'user-delete-sandbox' as const, hostId: 'h', sandboxId: 's', op: 'sandbox.delete' as const, payload: { sandboxId: 's', vsockCid: 17 } };
function txFor(rows: any[], failRead = false) {
  const events: string[] = [];
  let row: any;
  return {
    events, get row() { return row; },
    tx: {
      execute: async () => { events.push('probe'); if (failRead) throw new Error('probe failed'); return rows; },
      insert: () => ({ values: (v: any) => { events.push('build insert'); row = v; return { row: v }; } }),
      send: async (queries: any[], opts: any) => {
        events.push('insert+commit');
        expect(opts).toEqual({ commit: true });
        expect(queries).toEqual([{ row }]);
        return [[]];
      },
    } as any,
  };
}
for (const [label, rows, extra] of [
  ['none', [], 0], ['read only', [{ mount_id: 'm', read_only: true }], 0],
  ['read write', [{ mount_id: 'm', read_only: false }], VOL_FLUSH_EXTRA_S],
] as const) {
  test(`committing delete keeps normal command payload and visibility: ${label}`, async () => {
    const t = txFor([...rows]);
    const id = await enqueueDeleteAndCommit(args, t.tx);
    expect(t.events).toEqual(['probe', 'build insert', 'insert+commit']);
    expect(t.row).toEqual({ id, hostId: 'h', sandboxId: 's', op: 'sandbox.delete', payload: args.payload,
      status: 'pending', visibilityTimeoutS: policyFor('sandbox.delete').visibilityTimeoutS + extra,
      maxAttempts: policyFor('sandbox.delete').maxAttempts });
  });
}
test('a visibility read failure never sends the committing batch', async () => {
  const t = txFor([], true);
  await expect(enqueueDeleteAndCommit(args, t.tx)).rejects.toThrow('probe failed');
  expect(t.events).toEqual(['probe']);
});
test('a caller visibility override still wins without a probe', async () => {
  const t = txFor([]);
  await enqueueDeleteAndCommit({ ...args, visibilityTimeoutS: 42 }, t.tx);
  expect(t.events).toEqual(['build insert', 'insert+commit']);
  expect(t.row.visibilityTimeoutS).toBe(42);
});
