// What an app's saved log says of the app itself: its releases, and its VM asleep, awake and brought back. Real deploys,
// routes, idle stop and monitor (testRig.ts); the telemetry process is a socket that takes down what it is sent.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { rmSync } from 'node:fs';
import { DB_READY, dbTest, intPg } from '../test/integration';
import type { LogRow } from '../telemetry/rows';
import { Rig } from './testRig';

setDefaultTimeout(50_000);
const pg = intPg(4), rig = new Rig(pg), socket = `/tmp/platform-lines-${process.pid}.sock`;
const rows: LogRow[] = [];
let monitorPass: typeof import('./monitor').monitorPass, telemetry: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1_000, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
  telemetry = Bun.serve({ unix: socket, fetch: async (req) => {
    if (new URL(req.url).pathname === '/v1/rows/logs') rows.push(...(await req.text()).split('\n').map((l) => JSON.parse(l) as LogRow));
    return Response.json({ accepted: 0, read: true });
  } });
  process.env.PT_TELEMETRY_SOCKET = socket;
  process.env.PT_TELEMETRY_WRITE_URL = 'http://writer:x@127.0.0.1:9/telemetry';
});
afterEach(() => { rig.answers.clear(); });
afterAll(async () => {
  delete process.env.PT_TELEMETRY_WRITE_URL; delete process.env.PT_TELEMETRY_SOCKET;
  if (DB_READY) { await rig.down(); telemetry.stop(true); rmSync(socket, { force: true }); }
  await pg.end();
});
const said = (app: string) => rows.filter((r) => r.app_id === app);
const until = (app: string, line: RegExp) => rig.until(`${line}`, async () => said(app).find((r) => line.test(r.line)), 10_000);
const live = async (extra = {}) => { const a = await rig.create('web:1', 'x', extra), d = await rig.ended(a.d); expect(d.status).toBe('live'); await rig.settled(a.id); return { ...a, vm: d.sandbox_id as string }; };

dbTest('a release that went live and one that failed are each said once, without a secret; what its owner cancelled is not', async () => {
  const a = await live({ runtime_env: { RELEASE: { value: 'x' }, TOKEN: { value: 'the-token-value', secret: true } } });
  expect(await until(a.id, /live/)).toEqual({ org_id: rig.org, app_id: a.id, ts: expect.any(String), source: 'platform', event_key: `release_live:${a.d}`, level: 'info', release: 1, line: 'platinum: release 1 is live' });
  rig.builds.set('docker.io/library/web:2', { fail: 'could not log in with the-token-value' });
  const bad = await rig.deploy(a.id, 'web:2');
  expect((await rig.ended(bad)).status).toBe('failed');
  const failed = await until(a.id, /release 2/);
  expect(failed).toMatchObject({ event_key: `release_failed:${bad}`, level: 'error', release: 2 });
  expect(failed.line).toStartWith('platinum: release 2 failed: ');
  expect(JSON.stringify(rows)).not.toContain('the-token-value');
  rig.builds.set('docker.io/library/web:3', { ms: 60_000 });
  const gone = await rig.deploy(a.id, 'web:3');
  await rig.call('POST', `/${a.id}/stop`);
  await rig.ended(gone);
  await Bun.sleep(1_500);
  expect(said(a.id).map((r) => r.event_key)).toEqual([`release_live:${a.d}`, `release_failed:${bad}`]);
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('asleep, awake and restarted are said as they happen, of the VM they are about', async () => {
  const { __setMonitorPlatformForTests } = await import('./monitor'), { enforceIdleStop } = await import('../reconciler');
  const a = await live({ sleep_after_minutes: 5 });
  await monitorPass();
  await pg`UPDATE sandboxes SET created_at = now() - interval '1 hour', started_at = now() - interval '1 hour', last_activity_at = now() - interval '1 hour' WHERE id = ${a.vm}`;
  await enforceIdleStop();
  await rig.until('the VM to sleep', async () => (await rig.vms()).find((v) => v.id === a.vm)?.state === 'stopped');
  for (let i = 0; i < 3; i++) await monitorPass();
  expect(await until(a.id, /asleep/)).toMatchObject({ sandbox_id: a.vm, release: 1, level: 'info', line: 'platinum: asleep after 5 min without a request; the next one wakes it' });
  expect((await rig.visit(a.slug)).status).toBe(200);
  for (let i = 0; i < 3; i++) await monitorPass();
  await until(a.id, /awake again/);
  __setMonitorPlatformForTests({ probe: async () => ({ kind: 'no_answer', detail: 'no response within 8 s' }) });
  try { await monitorPass(); await monitorPass(new Date(Date.now() + 61_000)); } finally { __setMonitorPlatformForTests(null); }
  expect(await until(a.id, /restarted/)).toMatchObject({ sandbox_id: a.vm, level: 'error', line: 'platinum: the VM was restarted (no response within 8 s; try 1 of 5)' });
  await Bun.sleep(1_200);
  expect(said(a.id).map((r) => r.event_key!.split(':')[0])).toEqual(['release_live', 'asleep', 'awake', 'recovery']);
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('without a store nothing is said, and nothing waits', async () => {
  const url = process.env.PT_TELEMETRY_WRITE_URL;
  delete process.env.PT_TELEMETRY_WRITE_URL;
  try {
    const a = await live(), n = rows.length;
    await Bun.sleep(1_500);
    expect(rows).toHaveLength(n);
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  } finally { process.env.PT_TELEMETRY_WRITE_URL = url; }
});
