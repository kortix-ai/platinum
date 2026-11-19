// A released lease must stay released. A renew already in flight when release()
// runs (or a timer tick in the shutdown window) used to re-insert the row after
// the DELETE, so the standby waited out the whole TTL instead of one tick.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { createLeader } from './leader';

let pg: ReturnType<typeof postgres> | null = null;
const SCOPE = `test:leader-release-${process.pid}`;
const row = async () => {
  const [r] = await pg!`SELECT holder FROM leader_lease WHERE scope = ${SCOPE}` as any[];
  return r ?? null;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM leader_lease WHERE scope = ${SCOPE}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM leader_lease WHERE scope = ${SCOPE}`;
  await pg.end();
});

describe('leader release', () => {
  dbTest('a claim in flight when release() runs does not leave the lease held', async () => {
    const leader = createLeader(SCOPE);
    let started = false;
    leader.runAsLeader(() => { started = true; }); // first claim is now in flight
    await leader.release();
    expect(await row()).toBeNull();
    expect(leader.isLeader()).toBe(false);
    expect(started).toBe(false);
    // Nothing re-claims afterwards either.
    leader.runAsLeader(() => { started = true; });
    await new Promise((r) => setTimeout(r, 200));
    expect(await row()).toBeNull();
    expect(started).toBe(false);
  });
});
