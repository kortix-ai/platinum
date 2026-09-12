import { expect } from 'bun:test';
import { dbTest, intPg } from './test/integration';
import { makeHost } from './test/factories';
import { enqueueHostCommand } from './hostCommandPolicy';

/**
 * Exercise the real queue and production partial index. Two concurrent
 * enqueueHostCommand calls use the application's own pool, so this verifies
 * both PostgreSQL's race arbitration and the losing caller's existing-id path.
 */
dbTest('cas.gc coalescing permits one live row per host under concurrent enqueue', async () => {
  const pg = intPg();
  const hostId = await makeHost(pg, { state: 'ready' });
  try {
    const [a, b] = await Promise.all([
      enqueueHostCommand({ hostId, op: 'cas.gc', payload: { dryRun: false } }),
      enqueueHostCommand({ hostId, op: 'cas.gc', payload: { dryRun: false } }),
    ]);
    expect(a).toBe(b);

    const [live] = await pg`
      SELECT count(*)::int AS n FROM host_commands
       WHERE host_id = ${hostId} AND op = 'cas.gc'
         AND status IN ('pending', 'in_progress')
    `;
    expect(live.n).toBe(1);

    await pg`UPDATE host_commands
                SET status = 'done', finished_at = NOW()
              WHERE id = ${a}`;
    const afterTerminal = await enqueueHostCommand({
      hostId,
      op: 'cas.gc',
      payload: { dryRun: false },
    });
    expect(afterTerminal).not.toBe(a);
  } finally {
    await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
    await pg`DELETE FROM hosts WHERE id = ${hostId}`;
    await pg.end();
  }
});
