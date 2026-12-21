// An access change reaches sockets held by ANOTHER control-plane process: a
// real second process (accessChange.fixture.ts) on the same database holds the
// sockets, and this one takes the change over the real /v1/apps routes.
// Run: bun test src/apps/accessChange.int.test.ts
import { afterAll, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig, openAppSocket, type AppSocket } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const token = (n: number) => ['made', 'up', 'token', n].join('-');

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 1500, healthMaxMs: 1500, leaseMs: 3000 });
  const dbWake = await import('../dbWake');
  (await import('./accessChange')).installAccessChangeWake(dbWake);
  dbWake.startDbWake();
});
afterAll(async () => {
  if (DB_READY) { await (await import('../dbWake')).stopDbWake(); await rig.down(); }
  await pg.end();
});

async function otherControlPlane(how: 'wake' | 'sweep') {
  const p = Bun.spawn(['bun', 'src/apps/accessChange.fixture.ts', how], { cwd: `${import.meta.dir}/../..`, env: { ...process.env }, stdout: 'pipe', stderr: 'inherit' });
  const reader = p.stdout.getReader();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`the second control plane ended: ${out}`);
    out += new TextDecoder().decode(value);
    const port = /READY (\d+)/.exec(out)?.[1];
    if (port) { void (async () => { while (!(await reader.read()).done); })().catch(() => {}); return { port: Number(port), stop: async () => { p.kill('SIGKILL'); await p.exited; } }; }
  }
}
const closed = async (s: AppSocket, ms: number) => {
  await rig.until('the socket on the other control plane to be closed', async () => s.closed, ms);
  return s.closed;
};
const CHANGED = { code: 1008, reason: "the app's access changed" };

describe('a change taken by one control plane', () => {
  for (const [how, ms] of [['wake', 4000], ['sweep', 9000]] as const) {
    dbTest(`closes the sockets another one holds (${how === 'wake' ? 'told at once' : 'every notification lost: its own sweep'})`, async () => {
      const make = async () => { const a = await rig.create('nginx:1.27', 'one'); await rig.ended(a.d); return a; };
      const [a, other] = [await make(), await make()];
      const cp = await otherControlPlane(how);
      const patch = async (body: unknown) => expect((await rig.call('PATCH', `/${a.id}`, body)).status).toBe(200);
      const join = async (n: number) => { const s = await openAppSocket(cp.port, a.slug, { 'x-pt-app-token': token(n) }); await s.echo(`with ${n}`); return s; };
      try {
        const bystander = await openAppSocket(cp.port, other.slug);
        const open = await openAppSocket(cp.port, a.slug);
        await open.echo('public');
        await patch({ access_mode: 'token', access_secret: token(1) });
        expect(await closed(open, ms)).toEqual(CHANGED);

        const first = await join(1);
        await patch({ access_secret: token(2) });
        expect(await closed(first, ms)).toEqual(CHANGED);

        // A socket let in under the rule as it is outlives changes to anything else, and other apps' changes.
        const second = await join(2);
        await patch({ name: 'renamed' });
        await patch({ access_mode: 'token', access_secret: token(2) });
        await Bun.sleep(how === 'sweep' ? 6000 : 1000);
        await second.echo('still in');

        await rig.call('DELETE', `/${a.id}`);
        expect(await closed(second, ms)).toEqual({ code: 1008, reason: 'the app was deleted' });
        await bystander.echo('still here');
      } finally { await cp.stop(); }
      await rig.call('DELETE', `/${other.id}`);
      for (const x of [a, other]) await rig.settled(x.id);
    });
  }
});
