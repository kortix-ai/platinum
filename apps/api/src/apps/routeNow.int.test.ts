// That a change to what an app's address answers shows in the very next request.
// A file of its own: builds are paced per org, and deploy.int.test.ts uses up
// its org's. Run: bun test src/apps/routeNow.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 1500, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

dbTest('a rollback, a stop, a start and a delete are what the next request sees', async () => {
  const a = await rig.create('web:1', 'v1');
  const v1 = await rig.ended(a.d);
  const v2 = await rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:2' } })).body.deployment.id);
  // A visitor who never stops asking, so that the route is always freshly cached when it changes.
  let asking = true;
  const visitor = (async () => { while (asking) { await rig.visit(a.slug); await Bun.sleep(5); } })();
  /** The answer to a request made as soon as `change` returned. */
  const after = async (change: () => Promise<{ status: number }>) => {
    expect((await rig.visit(a.slug)).status).toBeGreaterThan(0);
    expect((await change()).status).toBeLessThan(300);
    return rig.visit(a.slug);
  };
  try {
    expect((await rig.visit(a.slug)).body).toBe(`sandbox ${v2.sandbox_id}`);
    const back = await after(() => rig.call('POST', `/${a.id}/rollback?wait_for_state=live`, { to_release: 1 }));
    const live = await rig.app(a.id);
    expect([live.current_seq, back.body]).toEqual([3, `sandbox ${live.current_sandbox_id}`]);
    expect(live.current_sandbox_id).not.toBe(v2.sandbox_id);
    expect((await after(() => rig.call('POST', `/${a.id}/stop`))).body).toContain('app-stopped');
    expect((await after(() => rig.call('POST', `/${a.id}/start`))).body).not.toContain('app-stopped');
    expect((await after(() => rig.call('DELETE', `/${a.id}`))).body).toContain('no-such-app');
  } finally { asking = false; await visitor; }
  expect(v1.status).toBe('live');
  await rig.settled(a.id);
});
