// How long a release may take to start, and its command to run, over the real routes and a real Postgres (apps/testRig.ts
// says what stands in for a host and a guest). api/apps.limits.int.test.ts has what the API takes; the tests here write them.
// Run: bun test src/apps/limits.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { LIMITS } from './limits';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let worker: typeof import('./worker');

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  worker = await import('./worker');
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 600, leaseMs: 3000 });
});
afterEach(() => { rig.answers.clear(); rig.ran = []; });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const limit = (id: string, start: number | null, release: number | null) => pg`UPDATE apps SET start_timeout_minutes = ${start}, release_timeout_minutes = ${release} WHERE id = ${id}`;
const kept = async (id: string) => { const a = await rig.app(id); return [a.start_timeout_minutes, a.release_timeout_minutes]; };
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

dbTest('a release that may take longer to start is waited for that long, and one that says nothing the usual time', async () => {
  const a = await rig.create('web:slow', 'quick');
  await rig.ended(a.d);
  rig.answers.set('slow', { status: 503 });
  await pg`UPDATE apps SET runtime_env = '{"RELEASE":{"value":"slow"}}' WHERE id = ${a.id}`;
  const usual = await rig.ended(await rig.deploy(a.id, 'web:slow'));
  expect([usual.status, usual.error.code, 'start_timeout_minutes' in usual.config]).toEqual(['failed', 'health_failed', false]);
  await limit(a.id, 1, null);
  const d = await rig.deploy(a.id, 'web:slow');
  await rig.until('its health check', async () => (await rig.release(d)).status === 'checking');
  await Bun.sleep(1500);
  expect((await rig.release(d)).status).toBe('checking');
  rig.answers.clear();
  const longer = await rig.ended(d);
  expect([longer.status, longer.config.start_timeout_minutes]).toEqual(['live', 1]);
  await remove(a.id);
});

dbTest('a release command is given its own time, and its VM lives past that; without one, five minutes as ever', async () => {
  const given: number[] = [], lives: number[] = [];
  worker.__setAppsPlatformForTests({ runReleaseCmd: async (id, cmd, ms) => {
    given.push(ms / 60_000);
    lives.push((await pg`SELECT round(extract(epoch FROM expires_at - created_at) / 60)::int AS m FROM sandboxes WHERE id = ${id}`)[0]!.m);
    return rig.runReleaseCmd(id, cmd);
  } });
  const a = await rig.createWithCmd('web:cmd', 'cmd', ['migrate']);
  await rig.ended(a.d);
  await limit(a.id, null, LIMITS.release.max);
  expect((await rig.ended(await rig.deploy(a.id, 'web:cmd'))).status).toBe('live');
  expect([given, lives]).toEqual([[5, 30], [20, 45]]);
  await remove(a.id);
});

dbTest('a VM that starts again has that time as well, the usual one where the app says none: until then it is not taken for sick', async () => {
  const { monitorPass } = await import('./monitor');
  const a = await rig.create('web:again', 'again');
  await rig.ended(a.d);
  const restarts = async () => (await pg`SELECT restarts FROM app_runtime WHERE app_id = ${a.id}`)[0]!.restarts;
  const look = (ms: number) => monitorPass(new Date(Date.now() + ms));
  for (const [minutes, sickAt] of [[4, 4 * 60_000], [null, LIMITS.start.usual * 60_000]] as const) {
    rig.answers.clear();
    await limit(a.id, minutes, null);
    const d = await rig.ended(await rig.deploy(a.id, 'web:again'));
    await rig.settled(a.id);
    await pg`UPDATE sandboxes SET started_at = now() WHERE id = ${d.sandbox_id}`;
    rig.answers.set('again', { status: 503 });
    await look(0);
    await look(sickAt - 5_000);
    expect([minutes, await restarts()]).toEqual([minutes, 0]);
    await look(sickAt + 5_000);
    expect([minutes, await restarts()]).toEqual([minutes, 1]);
    await rig.until('its VM to run again', async () => { await look(sickAt + 6_000); return (await pg`SELECT 1 FROM sandboxes WHERE id = ${d.sandbox_id} AND state = 'running'`).length; });
  }
  await remove(a.id);
});

dbTest('one that is not asked over HTTP has that time as well, but a program that ended is not waited for', async () => {
  const { monitorPass } = await import('./monitor');
  const failing = { is: 'cmd_failed', detail: 'the health command exited 2' } as const;
  const a = await rig.create('web:inside', 'inside');
  await rig.ended(a.d);
  await pg`UPDATE apps SET health_cmd = '["ready"]' WHERE id = ${a.id}`;
  await limit(a.id, 4, null);
  const stops = async (vm: string) => (await pg`SELECT id FROM host_commands WHERE sandbox_id = ${vm} AND op = 'sandbox.stop'`).length;
  try {
    rig.inside = failing;
    const d = await rig.deploy(a.id, 'web:inside');
    await rig.until('its health check', async () => (await rig.release(d)).status === 'checking');
    await Bun.sleep(1500);
    expect((await rig.release(d)).status).toBe('checking');
    rig.inside = { is: 'well' };
    const live = await rig.ended(d), vm = live.sandbox_id as string;
    expect(live.status).toBe('live');
    await rig.settled(a.id);
    // Its VM starts again, and it is not well yet.
    await pg`UPDATE sandboxes SET started_at = now() WHERE id = ${vm}`;
    rig.inside = failing;
    for (const ms of [0, 200_000]) await monitorPass(new Date(Date.now() + ms));
    expect(await stops(vm)).toBe(0);
    rig.inside = { is: 'ended', detail: 'the program ended' };
    await monitorPass(new Date(Date.now() + 201_000));
    await rig.until('its VM to be stopped', async () => await stops(vm) === 1);
  } finally { rig.inside = { is: 'well' }; }
  await remove(a.id);
});

dbTest('that time ends with its first good answer: an app that crashes after that is sick as soon as any other', async () => {
  const { HEALTH, monitorPass } = await import('./monitor');
  const a = await rig.create('web:crash', 'crash');
  await rig.ended(a.d);
  let d: any;
  const now = async () => (await pg`SELECT restarts, health FROM app_runtime WHERE app_id = ${a.id}`)[0]!;
  let at = 0;
  const look = (ms: number) => monitorPass(new Date(Date.now() + (at += ms)));
  const running = () => rig.until('its VM to run again', async () => { await look(1); return (await pg`SELECT 1 FROM sandboxes WHERE id = ${d.sandbox_id} AND state = 'running'`).length; });
  // Its first start went live, so it answered. Then a start that answers once, and one that never does.
  for (const minutes of [LIMITS.start.max, null]) for (const [n, start] of ['first', 'answers', 'never'].entries()) {
    if (!n) {
      rig.answers.clear();
      await limit(a.id, minutes, null);
      d = await rig.ended(await rig.deploy(a.id, 'web:crash'));
      await rig.settled(a.id);
      at = 0;
    }
    if (n) {
      rig.answers.clear();
      await running();
      // Its clock is ahead of the database's by `at`: so is the start.
      await pg`UPDATE sandboxes SET started_at = now() + ${`${at} milliseconds`}::interval WHERE id = ${d.sandbox_id}`;
      if (start === 'answers') await look(10);
    }
    const had = (await now()).restarts;
    rig.answers.set('crash', { status: 503 });
    await look(10);
    await look(HEALTH.unhealthyMs / 2);
    expect([minutes, start, (await now()).restarts - had]).toEqual([minutes, start, 0]);
    await look(HEALTH.unhealthyMs);
    expect([minutes, start, (await now()).restarts - had]).toEqual([minutes, start, start === 'never' ? 0 : 1]);
    // The wait before the next recovery is not what this is about.
    await pg`UPDATE app_runtime SET next_restart_at = NULL WHERE app_id = ${a.id}`;
  }
  expect((await now()).health).toBe('unknown');
  await remove(a.id);
});

dbTest('a VM that wakes without its memory starts its app from nothing; with it, or not known which, the app goes on as it was', async () => {
  const { monitorPass } = await import('./monitor');
  const a = await rig.create('web:woken', 'woken', { sleep_after_minutes: 5 });
  const vm = (await rig.ended(a.d)).sandbox_id as string;
  await rig.settled(a.id);
  const was = { health: 'healthy', healthy_since: -3_600_000, unhealthy_since: null };
  const asleep = { health: 'sleeping', healthy_since: null, unhealthy_since: null };
  for (const [what, minutes, remembers, before, sick] of [
    ['asleep, without', LIMITS.start.max, false, asleep, 0], ['asleep, without, the usual time', null, false, asleep, 0],
    ['asleep, with', LIMITS.start.max, true, asleep, 1], ['asleep, not known', LIMITS.start.max, undefined, asleep, 1],
    // It slept before it had answered well at all, seen asleep or not.
    ['asleep as it started, with', null, true, { ...asleep, unhealthy_since: -30_000 }, 0],
    ['between two looks, without', null, false, was, 0], ['between two looks, with', null, true, was, 1],
    // A bad answer since its start, as a control plane from before this writes it for an app that says no time.
    ['seen sick by an older one', null, undefined, { ...was, healthy_since: null, unhealthy_since: 5_000 }, 1],
  ] as const) {
    await limit(a.id, minutes, null);
    await pg`UPDATE app_deployments SET config = config || ${pg.json({ start_timeout_minutes: minutes ?? undefined })}::jsonb WHERE id = ${a.d}`;
    if (minutes === null) await pg`UPDATE app_deployments SET config = config - 'start_timeout_minutes' WHERE id = ${a.d}`;
    const start = new Date(), at = (ms: number | null) => (ms === null ? null : new Date(start.getTime() + ms));
    await pg`UPDATE sandboxes SET started_at = ${start}, metadata = COALESCE(metadata, '{}'::jsonb) - 'last_start' WHERE id = ${vm}`;
    if (remembers !== undefined) await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ last_start: { restore: remembers ? 'memory' : 'disk_only', ram_restored: remembers, at: start.toISOString() } })}::jsonb WHERE id = ${vm}`;
    await pg`UPDATE app_runtime SET health = ${before.health}, healthy_since = ${at(before.healthy_since)}, unhealthy_since = ${at(before.unhealthy_since)}, detail = NULL, restarts = 0, next_restart_at = NULL WHERE app_id = ${a.id}`;
    rig.answers.set('woken', { status: 503 });
    for (const ms of [10_000, 75_000]) await monitorPass(at(ms)!);
    expect([what, (await pg`SELECT restarts FROM app_runtime WHERE app_id = ${a.id}`)[0]!.restarts]).toEqual([what, sick]);
    rig.answers.clear();
    await rig.until('it to run and be well', async () => { await monitorPass(at(76_000)!); return (await pg`SELECT 1 FROM app_runtime r, sandboxes s WHERE r.app_id = ${a.id} AND s.id = ${vm} AND s.state = 'running' AND r.health = 'healthy'`).length; });
  }
  await remove(a.id);
});

dbTest('an app that was never well has its one time to start over all its short wakes: the time it slept is not of it, and a wake without its memory begins it anew', async () => {
  const { monitorPass } = await import('./monitor');
  const a = await rig.create('web:naps', 'naps', { sleep_after_minutes: 1 });
  const vm = (await rig.ended(a.d)).sandbox_id as string;
  await rig.settled(a.id);
  await limit(a.id, null, null);
  const restarts = async () => (await pg`SELECT restarts FROM app_runtime WHERE app_id = ${a.id}`)[0]!.restarts as number;
  const hour = 3_600_000;
  for (const [what, nap, ways, forgets] of [
    ['seen asleep', hour, [], false], ['seen on its way down and up', hour, ['stopping', 'starting'], false],
    // Too short for a look to find it asleep.
    ['not seen asleep', 8_000, null, false], ['woken without its memory', hour, [], true],
  ] as const) {
    const t0 = Date.now(), at = (ms: number) => new Date(t0 + ms);
    const state = (s: string) => pg`UPDATE sandboxes SET state = ${s} WHERE id = ${vm}`;
    const wake = async (ms: number, memory: boolean) => {
      await pg`UPDATE sandboxes SET state = 'running', started_at = ${at(ms)}, metadata = COALESCE(metadata, '{}'::jsonb)
        || ${pg.json({ last_start: { restore: memory ? 'memory' : 'disk_only', ram_restored: memory, at: at(ms).toISOString() } })}::jsonb WHERE id = ${vm}`;
    };
    await pg`UPDATE app_runtime SET health = 'unknown', healthy_since = NULL, unhealthy_since = NULL, checked_at = NULL, detail = NULL, restarts = 0, next_restart_at = NULL WHERE app_id = ${a.id}`;
    rig.answers.set('naps', { status: 503 });
    // Awake for a minute at a time, of the three that an app has to start. Seen so for 50 s the first time, as its first bad answer was at 10 s.
    const seen: number[] = [];
    let ms = 0;
    for (const run of [1, 2, 3, 4]) {
      await wake(ms, run > 1 && !(forgets && run === 3));
      for (let s = 10; s <= 60; s += 10) { await monitorPass(at(ms + s * 1000)); if (await restarts()) break; }
      seen.push(await restarts());
      if (seen.at(-1)) break;
      ms += 62_000;
      if (ways?.[0]) { await state(ways[0]); await monitorPass(at(ms)); }
      if (ways) { await state('stopped'); await monitorPass(at(ms + 5_000)); await monitorPass(at(ms + nap / 2)); }
      ms += nap;
      if (ways?.[1]) { await state(ways[1]); await monitorPass(at(ms - 500)); }
    }
    expect([what, seen]).toEqual([what, forgets ? [0, 0, 0, 0] : [0, 0, 0, 1]]);
    rig.answers.clear();
    if (forgets) await state('running');
    await rig.until('it to run and be well', async () => { await monitorPass(at(ms + 70_000)); return (await pg`SELECT 1 FROM app_runtime r, sandboxes s WHERE r.app_id = ${a.id} AND s.id = ${vm} AND s.state = 'running' AND r.health = 'healthy'`).length; });
  }
  await remove(a.id);
});

dbTest('an app that was well and answers badly is restarted after a minute of that awake: a sleep between two bad answers is not of it, seen or not', async () => {
  const { monitorPass } = await import('./monitor');
  const a = await rig.create('web:dozed', 'dozed', { sleep_after_minutes: 1 });
  const vm = (await rig.ended(a.d)).sandbox_id as string;
  await rig.settled(a.id);
  const hour = 3_600_000;
  for (const [what, minutes, seen, bad, upS, left] of [
    // Two bad answers in all, with the sleep between them: one just before it, one a second after.
    ['not seen', null, false, 1, 1, 60], ['not seen, with a limit', 2, false, 1, 1, 60], ['seen', null, true, 1, 1, 60],
    // Nor was it seen to be bad while nobody looked, for ten minutes after it woke.
    ['not seen, nor looked at for long after', null, false, 1, 600, 60],
    // 50 s of it before the sleep: ten more are enough.
    ['bad for 50 s before', null, false, 6, 1, 10],
  ] as const) {
    await limit(a.id, minutes, null);
    await pg`UPDATE app_deployments SET config = CASE WHEN ${minutes}::int IS NULL THEN config - 'start_timeout_minutes' ELSE config || jsonb_build_object('start_timeout_minutes', ${minutes}::int) END WHERE id = ${a.d}`;
    const t0 = Date.now(), at = (ms: number) => new Date(t0 + ms), restarts = async () => (await pg`SELECT restarts FROM app_runtime WHERE app_id = ${a.id}`)[0]!.restarts as number;
    const up = (ms: number, memory: boolean) => pg`UPDATE sandboxes SET state = 'running', started_at = ${at(ms)}, metadata = COALESCE(metadata, '{}'::jsonb)
      || ${pg.json({ last_start: { restore: memory ? 'memory' : 'disk_only', ram_restored: memory, at: at(ms).toISOString() } })}::jsonb WHERE id = ${vm}`;
    await up(-hour, false);
    await pg`UPDATE app_runtime SET health = 'healthy', healthy_since = ${at(-hour / 2)}, unhealthy_since = NULL, checked_at = ${at(-10_000)}, detail = NULL, restarts = 0, next_restart_at = NULL WHERE app_id = ${a.id}`;
    rig.answers.set('dozed', { status: 503 });
    for (let n = 0; n < bad; n++) await monitorPass(at(n * 10_000));
    const woke = bad * 10_000 + hour;
    if (seen) { await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${vm}`; await monitorPass(at(woke / 2)); }
    await up(woke, true);
    await monitorPass(at(woke + upS * 1000));
    const after = [await restarts()];
    // Bad for as long as an app that never slept: then it is sick like any other, and not a moment before.
    for (const s of [left - 1, left]) { await monitorPass(at(woke + (upS + s) * 1000)); after.push(await restarts()); }
    expect([what, after]).toEqual([what, [0, 0, 1]]);
    rig.answers.clear();
    await rig.until('it to run and be well', async () => { await monitorPass(at(woke + 900_000)); return (await pg`SELECT 1 FROM app_runtime r, sandboxes s WHERE r.app_id = ${a.id} AND s.id = ${vm} AND s.state = 'running' AND r.health = 'healthy'`).length; });
  }
  await remove(a.id);
});

dbTest('its last health check is asked for as its time ends: a good answer to that one goes live, and none is asked later', async () => {
  const a = await rig.create('web:last', 'last');
  await rig.ended(a.d);
  const { platform } = await import('./platform');
  const was = worker.TUNING.pollMs;
  // Asked once, and then not for longer than the 600 ms it has: the next would be at 6 s.
  worker.TUNING.pollMs = 6_000;
  try {
    for (const [last, status] of [[503, 'failed'], [200, 'live']] as const) {
      const asked: number[] = [];
      worker.__setAppsPlatformForTests({ probe: async (id, at) => {
        const [v] = await pg`SELECT extract(epoch FROM clock_timestamp() - state_at) * 1000 AS ms FROM app_vms WHERE sandbox_id = ${id} AND state = 'checking'`;
        if (!v) return platform.probe(id, at);
        asked.push(Number(v.ms));
        const end = Number(v.ms) > 550;
        // It answers after the time is over.
        if (end) await Bun.sleep(300);
        return { kind: 'answered', status: end ? last : 503 };
      } });
      expect([last, (await rig.ended(await rig.deploy(a.id, 'web:last'))).status]).toEqual([last, status]);
      expect(asked.filter((ms) => ms > 550).length).toBe(1);
      expect(asked.at(-1)!).toBeLessThan(5_000);
    }
  } finally { worker.TUNING.pollMs = was; worker.__setAppsPlatformForTests({ probe: platform.probe }); }
  await remove(a.id);
});

dbTest('they are of a release: changed they deploy nothing, and a rollback brings back those of that release', async () => {
  const { editedSince } = await import('./deploys');
  const a = await rig.create('web:of', 'of'), first = await rig.ended(a.d);
  await limit(a.id, 10, 20);
  const [{ db }, { apps, appDeployments }, { eq }] = await Promise.all([import('../db/client'), import('./schema'), import('drizzle-orm')]);
  const app = (await db.select().from(apps).where(eq(apps.id, a.id)))[0]!, live = (await db.select().from(appDeployments).where(eq(appDeployments.id, a.d)))[0]!;
  expect(editedSince(live, app)).toBe(false);
  const second = await rig.ended(await rig.deploy(a.id, 'web:of'));
  expect([second.config.start_timeout_minutes, second.config.release_timeout_minutes]).toEqual([10, 20]);
  for (const [to, back] of [[first, [null, null]], [second, [10, 20]]] as const) {
    expect((await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: to.seq })).body.deployment.id)).status).toBe('live');
    expect(await kept(a.id)).toEqual([...back]);
  }
  await remove(a.id);
});
