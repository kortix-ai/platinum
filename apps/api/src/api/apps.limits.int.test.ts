// start_timeout_minutes and release_timeout_minutes in the API: what is accepted, when a change of them counts, and what
// a release that ran out of time says (apps/limits.int.test.ts has how a release keeps to them).
// Run: bun test src/api/apps.limits.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from '../apps/testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('../apps/worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 600, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const limits = (a: any) => [a.start_timeout_minutes, a.release_timeout_minutes];
/** No agent answers in the rig's VMs, and asking one takes seconds. */
const noAgent = { appLog: async () => '', listening: async () => null };
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

dbTest('are whole minutes, 1 to 15 for a start and 1 to 30 for the release command, on create and on edit; null is the usual time', async () => {
  const a = (await rig.call('POST', '/', { slug: rig.slug(), port: 8080 })).body;
  expect(limits(a)).toEqual([null, null]);
  expect(Object.keys(a).filter((k) => /timeoutMinutes/i.test(k))).toEqual([]);
  for (const [field, max] of [['start_timeout_minutes', 15], ['release_timeout_minutes', 30]] as const) {
    for (const v of [0, -1, 1.5, max + 1, '5', true]) {
      expect([field, v, (await rig.call('POST', '/', { slug: rig.slug(), port: 8080, [field]: v })).status]).toEqual([field, v, 400]);
      expect([field, v, (await rig.call('PATCH', `/${a.id}`, { [field]: v })).status]).toEqual([field, v, 400]);
    }
    for (const v of [1, max, null]) {
      expect((await rig.call('PATCH', `/${a.id}`, { [field]: v })).body[field]).toBe(v);
      const made = await rig.call('POST', '/', { slug: rig.slug(), port: 8080, [field]: v });
      expect([made.status, made.body[field], (await rig.call('GET', `/${made.body.id}`)).body[field]]).toEqual([201, v, v]);
      await rig.call('DELETE', `/${made.body.id}`);
    }
  }
  await remove(a.id);
});

dbTest('a change of them deploys nothing and counts from the next deploy, which takes none of its own', async () => {
  const a = await rig.create('web:limits', 'limits', { start_timeout_minutes: 2 });
  const first = await rig.ended(a.d);
  expect([first.status, first.config.start_timeout_minutes]).toEqual(['live', 2]);
  const edited = (await rig.call('PATCH', `/${a.id}`, { start_timeout_minutes: 10, release_timeout_minutes: 20 })).body;
  expect([edited.redeploy_queued, ...limits(edited)]).toEqual([false, 10, 20]);
  for (const field of ['start_timeout_minutes', 'release_timeout_minutes']) {
    for (const v of [5, null]) {
      const r = await rig.call('POST', `/${a.id}/deploy`, { [field]: v });
      expect([field, r.status, JSON.stringify(r.body).includes('PATCH')]).toEqual([field, 400, true]);
    }
  }
  const slow = await rig.deploy(a.id, 'web:limits');
  // Who waits for it goes by what it was queued with, and not by what the app is set to since.
  const waits = async (d: string) => { const r = await rig.call('GET', `/${a.id}/deployments/${d}`), all = await rig.call('GET', `/${a.id}/deployments`); return [r.body.wait_ms, all.body.find((x: any) => x.id === d).wait_ms].map((ms) => ms / 60_000); };
  await rig.call('PATCH', `/${a.id}`, { start_timeout_minutes: null, release_timeout_minutes: null });
  expect([await waits(slow), await waits(a.d)]).toEqual([[42, 42], [20, 20]]);
  const second = await rig.ended(slow);
  expect([second.seq, limits(second.config)]).toEqual([2, [10, 20]]);
  // Nor are they a reason to deploy what else waits for a release.
  await pg`UPDATE apps SET start_cmd = '["serve"]' WHERE id = ${a.id}`;
  for (const edit of [{ start_timeout_minutes: 11 }, { release_timeout_minutes: null, name: 'n' }]) {
    const r = (await rig.call('PATCH', `/${a.id}`, edit)).body;
    expect([edit, r.redeploy_queued, r.deployment]).toEqual([edit, false, undefined]);
  }
  const third = (await rig.call('PATCH', `/${a.id}`, { start_timeout_minutes: 12, health_path: '/up' })).body;
  expect([third.redeploy_queued, limits((await rig.ended(third.deployment.id)).config)]).toEqual([true, [12, undefined]]);
  await remove(a.id);
});

dbTest('a request that waits for a release is answered when that has ended and says in its status what became of it; this server does not cut it before', async () => {
  const [{ WAIT_HOLD }, { LIMITS, waitMs }] = await Promise.all([import('./apps'), import('../apps/limits')]);
  const minutes = (cfg: object) => waitMs(cfg as any) / 60_000;
  expect([{}, { start_timeout_minutes: 1 }, { start_timeout_minutes: LIMITS.start.max, release_timeout_minutes: LIMITS.release.max }].map(minutes)).toEqual([20, 20, 57]);
  const was = WAIT_HOLD.everyMs, held: number[] = [];
  // As server.ts serves, but that it cuts a silent connection (of a request without a body) within 8 s and not after a minute.
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 5, fetch: (req, srv) => rig.api.fetch(req, { timeout: (r: Request, s: number) => { held.push(s); srv.timeout(r, s); } }) });
  const ask = async (method: string, path: string, body?: object, heldMs = 0) => {
    rig.holdBoots = heldMs > 0;
    const r = fetch(`http://127.0.0.1:${server.port}${path}?wait_for_state=live`, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    let over = false;
    void r.then(() => { over = true; }, () => { over = true; });
    await Bun.sleep(heldMs);
    const early = heldMs > 0 && over;
    rig.holdBoots = false;
    const res = await r;
    return { status: res.status, early, body: await res.json() as any };
  };
  const source = (image: string) => ({ source: { kind: 'image', image } });
  try {
    const made = await ask('POST', '/', { slug: rig.slug(), port: 8080, ...source('web:w1') }), id = made.body.id as string;
    expect([made.status, made.body.deployment.status]).toEqual([201, 'live']);
    WAIT_HOLD.everyMs = 1_000;
    held.length = 0;
    const late = await ask('POST', `/${id}/deploy`, undefined, 10_000);
    expect([late.early, late.status, late.body.status, late.body.deployment.status]).toEqual([false, 200, 'live', 'live']);
    // Set anew for as long as it waits: one wait can be longer than the longest idle time there is.
    expect([held.length >= 8, Math.min(...held)]).toEqual([true, 255]);
    const edit = await ask('PATCH', `/${id}`, { health_path: '/up' }, 1_000);
    expect([edit.early, edit.status, edit.body.id, edit.body.redeployed, edit.body.deployment.status]).toEqual([false, 200, id, true, 'live']);
    rig.builds.set('docker.io/library/web:w3', { ms: 1_500, fail: 'no such image' });
    const failed = await ask('POST', `/${id}/deploy`, source('web:w3'));
    expect([failed.status, failed.body.deployment.status, failed.body.error.includes('no such image')]).toEqual([502, 'failed', true]);
    const first = await ask('POST', '/', { slug: rig.slug(), port: 8080, ...source('web:w3') });
    expect([first.status, first.body.deployment.status]).toEqual([502, 'failed']);
    await remove(id);
    await remove(first.body.id);
  } finally { WAIT_HOLD.everyMs = was; rig.holdBoots = false; await server.stop(true); }
});

dbTest('a release that ran out of time names the field that gives it more, unless it had the most there is', async () => {
  const { __setAppsPlatformForTests } = await import('../apps/worker');
  const { LIMITS } = await import('../apps/limits');
  const a = await rig.create('web:late', 'late');
  await rig.ended(a.d);

  for (const [minutes, says] of [[null, 'It had 5 minutes: if it needs more, set release_timeout_minutes on the app, to 30 at most'], [30, null]] as const) {
    __setAppsPlatformForTests({ ...noAgent, runReleaseCmd: async () => ({ exitCode: null, stdout: '', stderr: '', error: 'it was still running', tooLong: true }) });
    const d = (await rig.call('PATCH', `/${a.id}`, { release_cmd: ['migrate', String(minutes)], release_timeout_minutes: minutes })).body.deployment.id;
    const { error } = await rig.ended(d);
    expect([error.code, error.hint.includes('It may have run.'), error.hint.includes('release_timeout_minutes')]).toEqual(['release_failed', true, !!says]);
    if (says) expect(error.hint).toContain(says);
  }
  // One that is lost for another reason is not helped by more time.
  __setAppsPlatformForTests({ ...noAgent, runReleaseCmd: async () => ({ exitCode: null, stdout: '', stderr: '', error: 'its VM was lost while it ran' }) });
  const lost = await rig.ended((await rig.call('PATCH', `/${a.id}`, { release_cmd: ['migrate'], release_timeout_minutes: null })).body.deployment.id);
  expect([lost.error.code, lost.error.hint.includes('release_timeout_minutes')]).toEqual(['release_failed', false]);

  // The most there is, made short enough for a test.
  const most = LIMITS.start.max;
  try {
    for (const [plan, max, said] of [[{ status: 500 }, most, true], [{ down: true }, most, true], [{ status: 404 }, most, false], [{ status: 500 }, LIMITS.start.usual, false]] as const) {
      LIMITS.start.max = max;
      rig.answers.set('late', plan);
      const d = await rig.ended((await rig.call('PATCH', `/${a.id}`, { release_cmd: null, runtime_env: { RELEASE: { value: 'late' }, TRY: { value: `${JSON.stringify(plan)}${max}` } } })).body.deployment.id);
      expect([plan, max, d.error.code, d.error.hint.includes('set start_timeout_minutes on the app, to 15 at most')]).toEqual([plan, max, 'health_failed', said]);
    }
  } finally { LIMITS.start.max = most; }

  // The same of one that is asked by a command: not well in its time, and ended, which more time does not help.
  await pg`UPDATE apps SET health_cmd = '["ready"]' WHERE id = ${a.id}`;
  try {
    for (const [inside, said] of [[{ is: 'cmd_failed', detail: 'the health command exited 2' }, true], [{ is: 'ended', detail: 'the program ended' }, false]] as const) {
      rig.inside = inside;
      const { error } = await rig.ended(await rig.deploy(a.id, 'web:late'));
      expect([inside.is, error.code, error.hint.includes('set start_timeout_minutes on the app')]).toEqual([inside.is, 'health_failed', said]);
      // Beside what it says anyway.
      if (said) expect(error.hint).toStartWith("How the health command went is at the end of the build log, and the app's own log below it. It had 3 minutes");
    }
  } finally { rig.inside = { is: 'well' }; }
  await remove(a.id);
});
