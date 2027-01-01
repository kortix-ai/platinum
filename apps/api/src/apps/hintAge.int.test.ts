// A visit whose connection to the host's edge is slow still reaches its app. The
// control plane signs a route hint and the edge trusts it for 30 s
// (apps/edge/src/routeHint.ts). Signed before the connect, a slow connect left it
// too old by the time it arrived, and a live app answered 404 port-not-exposed:
// its port is not exposed in the database the edge then reads. Real routes,
// proxy and Postgres; the rig's edge checks hints as the real one does.
// Run: bun test src/apps/hintAge.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, setSystemTime } from 'bun:test';
import { connect } from 'bun';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
// Imported once the rig is up: the proxy reads the edge's port when it loads.
let setConnect: (c: typeof connect | null) => void = () => {};

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  setConnect = (await import('../sandboxProxy')).__setTcpConnectForTests;
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => {
  setConnect(null);
  setSystemTime();
  if (DB_READY) await rig.down();
  await pg.end();
});

dbTest('a visit whose connection to the edge takes over 30 s is served, not refused', async () => {
  const a = await rig.create('web:1', 'one');
  expect((await rig.ended(a.d)).status).toBe('live');
  expect((await rig.visit(a.slug)).status).toBe(200);
  // The connection opens 31 s after it was asked for: the clock moves on while it is made.
  let held = 0;
  setConnect(((opts: any) => { held++; setSystemTime(new Date(Date.now() + 31_000)); return connect(opts); }) as typeof connect);
  try {
    const r = await rig.visit(a.slug);
    expect([held, r.status, r.body]).toEqual([1, 200, expect.stringContaining('sandbox ')]);
  } finally {
    setConnect(null);
    setSystemTime();
  }
  await rig.call('DELETE', `/${a.id}`);
  await rig.settled(a.id, 30_000);
});
