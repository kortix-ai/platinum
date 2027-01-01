import { expect, mock, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
mock.module('./db/client', () => ({ db: {}, url: '' }));
const { enqueueDeleteWithTombstone, policyFor, VOL_FLUSH_EXTRA_S } = await import('./hostCommandPolicy');
const dialect = new PgDialect();
const tombstone = sql`UPDATE sandboxes SET deleted_at = now() WHERE id = ${'real-sandbox'} RETURNING host_id`;
const args = { destroys: 'user-delete-sandbox' as const, sandboxId: 'real-sandbox', op: 'sandbox.delete' as const,
  payload: { sandboxId: 'payload-not-authority', nested: { quote: '"\\', flag: true }, xs: [1, null] } };

for (const override of [undefined, 0, 42]) {
  test(`terminal tombstone batch preserves order, facts, serialization and timeout ${override}`, async () => {
    const previous = [{ host_id: 'authoritative', prev_state: 'archived' }];
    let sends = 0;
    const tx = {
      execute: () => { throw new Error('unexpected preparation query'); },
      insert: () => { throw new Error('unexpected builder'); },
      send: async (queries: any[], opts: any) => {
        sends++;
        expect(opts).toEqual({ commit: true });
        expect(queries).toHaveLength(2);
        expect(queries[0]).toBe(tombstone);
        const q = dialect.sqlToQuery(queries[1]);
        expect(q.sql).toMatch(/SELECT .*s.host_id, s.id,/s);
        expect(q.sql).toContain('s.host_id IS NOT NULL');
        expect(q.params).toContain(JSON.stringify(args.payload));
        expect(q.params).toContain(9);
        expect(q.params).not.toContain('');
        expect(q.params[0]).toMatch(/^cmd_/);
        if (override === undefined) {
          expect(q.sql).toContain('read_only IS NOT TRUE');
          expect(q.params).toContain(VOL_FLUSH_EXTRA_S);
          expect(q.params).toContain(policyFor('sandbox.delete').visibilityTimeoutS);
        } else {
          expect(q.sql).not.toContain('volume_mounts');
          expect(q.params).toContain(override);
        }
        return [previous, []];
      },
    } as any;
    expect(await enqueueDeleteWithTombstone({ ...args, visibilityTimeoutS: override, maxAttempts: 9 }, tx, tombstone)).toBe(previous);
    expect(sends).toBe(1);
  });
}
test('terminal batch failure never returns captured facts', async () => {
  const error = new Error('tombstone failed first');
  await expect(enqueueDeleteWithTombstone(args, { send: async () => { throw error; } } as any, tombstone)).rejects.toBe(error);
});
