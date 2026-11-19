import { expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { inOrder } from './db/pipeline';
import { dbTest, intPg } from './test/integration';
import { makeHost } from './test/factories';
import { enqueueHostCommand, enqueueHostCommandUnless } from './hostCommandPolicy';

/**
 * enqueueHostCommandUnless: the join check and the insert are one statement,
 * behind a lock the caller takes first. Many concurrent callers agree on one
 * row; once the host takes it, the next caller gets a new one. The row is the
 * one enqueueHostCommand would have written.
 */
const pendingOf = (hostId: string, key: string) => sql`
  SELECT id FROM host_commands
   WHERE host_id = ${hostId} AND op = 'volume.commit' AND status = 'pending' AND picked_at IS NULL
     AND payload->>'mountId' = ${key}
   ORDER BY created_at DESC LIMIT 1`;

const enqueue = (hostId: string, key: string) => db.transaction(async (tx: any) => {
  const [locked] = inOrder(tx, [sql`SELECT pg_advisory_xact_lock(hashtextextended(${`unless-test:${key}`}, 0))`]);
  const [, r] = await Promise.all([locked, enqueueHostCommandUnless(
    { hostId, op: 'volume.commit', payload: { mountId: key, reason: 'api' } }, tx, pendingOf(hostId, key))]);
  return r;
});

dbTest('concurrent callers join one pending row; a taken row gets a follow-up', async () => {
  const pg = intPg();
  const hostId = await makeHost(pg, { state: 'ready' });
  const key = `vm_unless_${Date.now()}`;
  try {
    const all = await Promise.all(Array.from({ length: 8 }, () => enqueue(hostId, key)));
    expect(new Set(all.map((r) => r.id)).size).toBe(1);
    expect(all.filter((r) => !r.joined).length).toBe(1);

    const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${hostId}`;
    expect(n).toBe(1);

    await pg`UPDATE host_commands SET picked_at = now(), status = 'in_progress' WHERE id = ${all[0].id}`;
    const next = await enqueue(hostId, key);
    expect(next.joined).toBe(false);
    expect(next.id).not.toBe(all[0].id);

    // The same row enqueueHostCommand writes, column for column.
    const plain = await enqueueHostCommand({ hostId, op: 'volume.commit', payload: { mountId: key, reason: 'api' } });
    const rows = await pg`SELECT id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts, attempts
                            FROM host_commands WHERE id IN (${next.id}, ${plain}) ORDER BY id = ${plain}`;
    const strip = ({ id: _id, ...rest }: any) => rest;
    expect(strip(rows[0])).toEqual(strip(rows[1]));
  } finally {
    await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
    await pg`DELETE FROM hosts WHERE id = ${hostId}`;
    await pg.end();
  }
});
