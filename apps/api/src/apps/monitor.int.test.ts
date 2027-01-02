// A live app after its deploy: stopped, started, restarted, broken and brought
// back. The real routes over a real Postgres (apps/testRig.ts).
// Run: bun test src/apps/monitor.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { createHmac } from 'node:crypto';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let HEALTH: typeof import('./monitor').HEALTH;
let monitorPass: typeof import('./monitor').monitorPass;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  ({ HEALTH, monitorPass } = await import('./monitor'));
});
afterEach(() => { rig.builds.clear(); rig.answers.clear(); rig.holdBoots = false; });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const live = async (release: string, extra = {}) => { const a = await rig.create('web:1', release, extra); const d = await rig.ended(a.d); expect(d.status).toBe('live'); await rig.settled(a.id); return { ...a, vm: d.sandbox_id as string }; };
const vmState = async (id: string) => (await pg`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}`)[0]!;
const runtime = async (id: string) => (await pg`SELECT * FROM app_runtime WHERE app_id = ${id}`)[0]!;
const stops = async (vm: string) => pg`SELECT payload FROM host_commands WHERE sandbox_id = ${vm} AND op = 'sandbox.stop' ORDER BY created_at`;
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); };
const at = (ms: number) => new Date(Date.now() + ms);

dbTest('an organization that lost the Apps grant: its VM is left as it is, until it has the grant again', async () => {
  const { patchOrgOverride } = await import('../config');
  const a = await live('x');
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vm}`;
  const { old } = await patchOrgOverride(rig.org, { unset: ['apps'] }, 'apps-rig');
  try {
    await monitorPass(at(3600_000));
    await Bun.sleep(300);
    expect((await vmState(a.vm)).state).toBe('stopped');
  } finally { await patchOrgOverride(rig.org, { set: { apps: old.apps as number } }, 'apps-rig'); }
  await monitorPass(at(3600_000));
  await rig.until('the VM to run', async () => (await vmState(a.vm)).state === 'running');
  await remove(a.id);
});

describe('stop, start, restart', () => {
  dbTest('a stopped app says so, is not woken by a visitor or by the monitor, and starts again', async () => {
    const a = await live('x');
    const s = await rig.call('POST', `/${a.id}/stop`);
    expect([s.status, s.body.state]).toEqual([200, 'stopped']);
    await rig.until('the VM to stop', async () => (await vmState(a.vm)).state === 'stopped');
    expect((await stops(a.vm))[0]!.payload).toMatchObject({ discardMemory: true });
    const v = await rig.visit(a.slug);
    expect([v.status, v.body.includes('This app is stopped')]).toEqual([503, true]);
    await monitorPass(at(3600_000));
    await Bun.sleep(300);
    expect((await vmState(a.vm)).state).toBe('stopped');
    expect((await rig.call('GET', `/${a.id}`)).body.state).toBe('stopped');
    expect((await pg`SELECT auto_resume FROM sandboxes WHERE id = ${a.vm}`)[0]!.auto_resume).toBe(false);

    const go = await rig.call('POST', `/${a.id}/start`);
    expect(go.status).toBe(200);
    await rig.until('the VM to run', async () => (await vmState(a.vm)).state === 'running');
    await monitorPass();
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
    await remove(a.id);
  });

  dbTest('a stop whose VM was still running when the control plane died is finished by the monitor', async () => {
    const a = await live('x');
    await pg`UPDATE apps SET stopped_at = now() WHERE id = ${a.id}`;
    await monitorPass();
    await rig.until('the VM to stop', async () => (await vmState(a.vm)).state === 'stopped');
    expect((await rig.app(a.id)).state).toBe('stopped');
    await remove(a.id);
  });

  dbTest('stopping cancels a deploy under way; an edit of a stopped app waits for the start, which ships it', async () => {
    const a = await live('x');
    rig.builds.set('docker.io/library/long:1', { ms: 60_000 });
    const d = (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'long:1' } })).body.deployment.id;
    await rig.call('POST', `/${a.id}/stop`);
    expect((await rig.release(d)).status).toBe('cancelled');
    const p = await rig.call('PATCH', `/${a.id}`, { source: { kind: 'image', image: 'web:1' }, runtime_env: { RELEASE: { value: 'y' } } });
    expect([p.body.redeploy_queued, p.body.state]).toEqual([false, 'stopped']);
    const go = await rig.call('POST', `/${a.id}/start`);
    expect(go.status).toBe(202);
    const n = await rig.ended(go.body.deployment.id);
    expect([n.status, n.env_snapshot.RELEASE.value]).toEqual(['live', 'y']);
    await remove(a.id);
  });

  dbTest('a restart boots cold, and a VM that is gone is booted again from the live release without a build', async () => {
    const a = await live('x');
    expect((await rig.call('POST', `/${a.id}/restart`)).status).toBe(202);
    await rig.until('it to come back', async () => (await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${a.vm} AND op = 'sandbox.start' AND status = 'done'`).length === 1);
    expect((await stops(a.vm))[0]!.payload).toMatchObject({ discardMemory: true });

    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${a.vm}`;
    const r = await rig.call('POST', `/${a.id}/restart`);
    const d = await rig.ended(r.body.deployment.id);
    expect([d.status, d.steps[0].status, d.sandbox_id === a.vm]).toEqual(['live', 'skipped', false]);
    await remove(a.id);
  });
});

describe('health after going live', () => {
  dbTest('unhealthy for a minute means a cold restart; each next one waits longer, and they end', async () => {
    const a = await live('sick');
    rig.answers.set('sick', { down: true });
    let t = 0;
    const look = async (ms: number) => { t += ms; await monitorPass(at(t)); };
    await look(0);
    expect(await runtime(a.id)).toMatchObject({ health: 'healthy', restarts: 0 }); // one bad answer
    await look(30_000);
    expect(await stops(a.vm)).toHaveLength(0);
    await look(31_000);
    expect(await runtime(a.id)).toMatchObject({ restarts: 1 });
    expect((await stops(a.vm))[0]!.payload).toMatchObject({ discardMemory: true });
    await rig.until('down', async () => (await vmState(a.vm)).state === 'stopped');
    await look(1000); // its own stop: started at once, not counted again
    await rig.until('up', async () => (await vmState(a.vm)).state === 'running');
    expect((await runtime(a.id)).restarts).toBe(1);

    // Still broken. Within the backoff nothing happens.
    await look(1000); await look(50_000);
    expect(await stops(a.vm)).toHaveLength(1);
    for (let i = 0; i < 60; i++) {
      await look(60_000);
      await rig.until('settled', async () => ['running', 'stopped'].includes((await vmState(a.vm)).state));
    }
    await look(4 * 3600_000); await look(61_000);
    expect(await stops(a.vm)).toHaveLength(HEALTH.maxRecoveries);
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'degraded', health: 'unhealthy' });

    // It recovers by itself: healthy at once, its allowance back once that has lasted.
    rig.answers.clear();
    await look(1000);
    expect(await runtime(a.id)).toMatchObject({ health: 'healthy', restarts: HEALTH.maxRecoveries });
    await look(HEALTH.settledMs + 1000);
    expect(await runtime(a.id)).toMatchObject({ health: 'healthy', restarts: 0 });
    await remove(a.id);
  });

  dbTest('what a check said is stored without a credential in the health path', async () => {
    const a = await live('x', { health_path: '/health?token=alpha-diagnostics-777' });
    rig.answers.set('x', { status: 404 });
    await monitorPass();
    expect((await runtime(a.id)).detail).toBe('/health?token=[REDACTED] answered 404');
    await remove(a.id);
  });

  dbTest('a host this control plane cannot reach is not the app\'s fault: nothing is restarted', async () => {
    const a = await live('x');
    const { __setMonitorPlatformForTests } = await import('./monitor');
    __setMonitorPlatformForTests({ probe: async () => ({ kind: 'unreachable', detail: 'connect refused' }) });
    try {
      for (const m of [0, 2, 10, 60]) await monitorPass(at(m * 60_000));
      expect(await runtime(a.id)).toMatchObject({ health: 'unknown', restarts: 0 });
      expect(await stops(a.vm)).toHaveLength(0);
    } finally { __setMonitorPlatformForTests(null); }
    await remove(a.id);
  });

  dbTest('a check is stamped when it is made, not when the pass over every app began', async () => {
    const a = await live('x');
    const { __setMonitorPlatformForTests } = await import('./monitor');
    let asked = 0;
    __setMonitorPlatformForTests({ probe: async () => { await Bun.sleep(700); asked = Date.now(); return { kind: 'answered', status: 200 }; } });
    try { await monitorPass(); } finally { __setMonitorPlatformForTests(null); }
    expect((await runtime(a.id)).checked_at.getTime()).toBeGreaterThanOrEqual(asked);
    await remove(a.id);
  });

  dbTest('a VM deleted behind the app\'s back is booted again by itself', async () => {
    const a = await live('x');
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${a.vm}`;
    await monitorPass();
    const app = await rig.until('a new VM', async () => { const x = await rig.app(a.id); return x.current_seq === 2 && x; });
    expect(app.current_sandbox_id).not.toBe(a.vm);
    expect((await rig.visit(a.slug)).body).toBe(`sandbox ${app.current_sandbox_id}`);
    await remove(a.id);
  });

  dbTest('a VM on its way to another state is waited for, never replaced: a host that is gone has its VMs restored on others', async () => {
    const { SANDBOX_STATES } = await import('../sandboxState');
    const a = await live('x');
    const seen: Record<string, unknown> = {}, left: typeof seen = {};
    for (const state of SANDBOX_STATES.filter((s) => !['running', 'stopped', 'archived', 'failed-start', 'deleted'].includes(s))) {
      await pg`UPDATE sandboxes SET state = ${state} WHERE id = ${a.vm}`;
      for (const ms of [0, 90_000]) await monitorPass(at(ms));
      const { detail, health, restarts } = await runtime(a.id), { current_seq, current_sandbox_id } = await rig.app(a.id);
      seen[state] = [detail, health, restarts, current_seq, current_sandbox_id];
      left[state] = [`the VM is ${state}`, 'unknown', 0, 1, a.vm];
    }
    expect(seen).toEqual(left);
    await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${a.vm}`;
    await monitorPass();
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
    await remove(a.id);
  });

  dbTest('what comes back is the release that served, never the edit a failed deploy left on the app', async () => {
    rig.answers.set('broken', { status: 500 });
    const a = await live('good', { build_env: { FLAVOR: { value: 'plain' } } });
    const v1 = await rig.release(a.d);
    const bad = await rig.call('PATCH', `/${a.id}`, {
      source: { kind: 'image', image: 'web:broken' }, port: 9090, health_path: '/up',
      runtime_env: { RELEASE: { value: 'broken' } }, build_env: { FLAVOR: { value: 'odd' } },
    });
    expect((await rig.ended(bad.body.deployment.id)).status).toBe('failed');
    await rig.settled(a.id);
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${a.vm}`;
    await pg`UPDATE app_runtime SET next_restart_at = NULL WHERE app_id = ${a.id}`;
    await monitorPass();
    const [{ id }] = await rig.until('the recovery', async () => { const r = await pg`SELECT id FROM app_deployments WHERE app_id = ${a.id} AND seq = 3`; return r.length && r; }) as any;
    const d = await rig.ended(id);
    expect([d.status, d.source, d.config, d.env_snapshot, d.build_env, d.build_key, d.template_id]).toEqual(['live', v1.source, v1.config, v1.env_snapshot, v1.build_env, v1.build_key, v1.template_id]);
    expect((await rig.app(a.id)).current_sandbox_id).toBe(d.sandbox_id);
    // The edit is still the app's: the next deploy of it ships it.
    expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ port: 9090, source: { image: 'web:broken' } });
    await remove(a.id);
  });

  // A tag can have moved: its name does not say which image served.
  dbTest('an app from an image comes back, and goes back, only to an image that is kept; without one it says to deploy', async () => {
    const worker = await import('./worker');
    const loseImage = (d: any) => pg`UPDATE templates SET state = 'failed' WHERE id = ${d.template_id}`;
    const refused = (r: { status: number; body: any }) => {
      expect([r.status, r.body.code]).toEqual([409, 'restore_refused']);
      expect(r.body.error).toContain('neither its VM nor its image is left');
      expect(r.body.error).toContain('Deploy the app again');
    };
    const a = await live('held');
    const v1 = await rig.release(a.d);
    const v2 = await rig.ended(await rig.deploy(a.id, 'web:2'));
    await rig.settled(a.id);
    await loseImage(v1);
    rig.built.clear();
    const was = await rig.app(a.id);
    refused(await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 }));
    expect(await rig.app(a.id)).toEqual(was);

    // The image goes after the rollback was accepted: the worker looks again.
    await pg`UPDATE templates SET state = 'ready' WHERE id = ${v1.template_id}`;
    const { perProcess } = worker.TUNING;
    worker.TUNING.perProcess = 0;
    const { id } = (await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment;
    await loseImage(v1);
    worker.TUNING.perProcess = perProcess; worker.kickApps();
    const back = await rig.ended(id);
    expect([back.status, back.error.code]).toEqual(['failed', 'build_failed']);
    expect(back.error.message).toContain('neither its VM nor its image is left');
    expect((await rig.app(a.id)).current_sandbox_id).toBe(v2.sandbox_id);

    // A control plane from before this refusal took the rollback off the queue: nothing built yet, a build that runs, one that is done.
    await rig.settled(a.id);
    for (const [status, step, template] of [['building', 'running', null], ['building', 'running', 'building'], ['building', 'running', 'ready'], ['booting', 'done', 'ready']] as const) {
      await pg`UPDATE templates SET state = 'ready' WHERE id = ${v1.template_id}`;
      worker.TUNING.perProcess = 0;
      const { id } = (await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment, made = template && `tpl_again${id.slice(-8)}`;
      await loseImage(v1);
      if (made) await pg`INSERT INTO templates SELECT (jsonb_populate_record(t, ${pg.json({ id: made, name: made, slug: made, state: template })})).* FROM templates t WHERE id = ${v1.template_id}`;
      await pg`UPDATE app_deployments SET status = ${status}, started_at = now(), template_id = ${made}, run_at = now(),
        steps = (SELECT jsonb_agg(CASE WHEN s->>'name' = 'build' THEN s || ${pg.json({ status: step })} ELSE s END) FROM jsonb_array_elements(steps) s) WHERE id = ${id}`;
      worker.TUNING.perProcess = perProcess; worker.kickApps();
      const taken = await rig.ended(id);
      expect([status, template, taken.status, taken.error?.code]).toEqual([status, template, 'failed', 'build_failed']);
      expect(taken.error.message).toContain('neither its VM nor its image is left');
      await rig.settled(a.id);
      // What was built for it is given back.
      expect([(await rig.app(a.id)).current_sandbox_id, rig.built.size, made && (await pg`SELECT state FROM templates WHERE id = ${made}`)[0]?.state]).toEqual([v2.sandbox_id, 0, made && 'deprecated']);
    }

    // What serves loses both: neither the monitor, a restart nor a start builds it.
    const v4 = await rig.ended(await rig.deploy(a.id, 'web:2'));
    await rig.settled(a.id);
    await loseImage(v4);
    rig.built.clear();
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${v4.sandbox_id}`;
    await pg`UPDATE app_runtime SET next_restart_at = NULL WHERE app_id = ${a.id}`;
    const count = async () => (await pg`SELECT count(*)::int AS n FROM app_deployments WHERE app_id = ${a.id}`)[0]!.n;
    const n = await count();
    await monitorPass();
    const { health, detail } = await runtime(a.id);
    expect([health, detail.includes('Deploy the app again')]).toEqual(['unhealthy', true]);
    refused(await rig.call('POST', `/${a.id}/restart`));
    await rig.call('POST', `/${a.id}/stop`);
    refused(await rig.call('POST', `/${a.id}/start`));
    expect([await count(), (await rig.app(a.id)).current_deployment_id, rig.built.size]).toEqual([n, v4.id, 0]);

    // A deploy does.
    expect((await rig.ended(await rig.deploy(a.id, 'web:2'))).status).toBe('live');

    // One named by its digest is the same image again: it is built, and the app is back by itself.
    const same = `web@sha256:${'c'.repeat(64)}`;
    const v6 = await rig.ended(await rig.deploy(a.id, same));
    await rig.settled(a.id);
    await loseImage(v6);
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${v6.sandbox_id}`;
    await pg`UPDATE app_runtime SET next_restart_at = NULL WHERE app_id = ${a.id}`;
    await monitorPass();
    await rig.until('the recovery', async () => (await rig.app(a.id)).current_seq === v6.seq + 1);
    const v7 = await rig.release((await rig.app(a.id)).current_deployment_id);
    expect([v7.restore_of, v7.template_id === v6.template_id, rig.built.get(v7.template_id).image]).toEqual([v6.id, false, `docker.io/library/${same}`]);
    await remove(a.id);
  });

  for (const moved of [false, true]) dbTest(`a control plane from before that built a tag again died as it switched: ${moved ? 'the app runs it, and the switch is finished' : 'it is never switched to'}`, async () => {
    const worker = await import('./worker'), same = `web@sha256:${'d'.repeat(64)}`;
    const a = await rig.create(same, 'died'), v1 = await rig.ended(a.d);
    const v2 = await rig.ended(await rig.deploy(a.id, 'web:2'));
    await rig.settled(a.id);
    await pg`UPDATE templates SET state = 'failed' WHERE id = ${v1.template_id}`;
    let died = false;
    worker.__setAppsPauseForTests(async (at, d) => {
      if (at !== 'switch:begun' || died) return;
      died = true;
      // It was built and booted, and that is written down. This control plane would not have done it for a tag.
      await pg`UPDATE app_deployments SET source = jsonb_set(source, '{image}', '"web:1"') WHERE id = ${d.id}`;
      // Where apps are written is another database: that half is committed first.
      if (moved) await pg`UPDATE apps SET current_deployment_id = ${d.id}, current_sandbox_id = (SELECT sandbox_id FROM app_deployments WHERE id = ${d.id}), current_seq = ${d.seq} WHERE id = ${a.id}`;
      throw new Error('this process is gone');
    });
    try {
      const { id } = (await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment;
      const d = await rig.ended(id);
      expect([died, d.switching_at !== null, d.status, (await rig.app(a.id)).current_deployment_id]).toEqual([true, true, moved ? 'live' : 'failed', moved ? id : v2.id]);
      if (!moved) expect(d.error.message).toContain('neither its VM nor its image is left');
      await rig.settled(a.id);
      expect((await rig.vms()).map((v) => v.id)).toEqual([moved ? d.sandbox_id : v2.sandbox_id]);
    } finally { worker.__setAppsPauseForTests(null); }
    await remove(a.id);
  });
});

describe('push to deploy', () => {
  const { Hono } = require('hono') as typeof import('hono');
  const sha = 'a'.repeat(40);
  async function push(id: string, payload: Record<string, unknown>): Promise<any> {
    // The branch holds what is pushed; no repository is asked.
    using _ = spyOn(await import('./git'), 'resolveCommit').mockImplementation(async (_org, _source, known) => known ?? null);
    const { handleGitPush } = await import('../api/apps');
    const { resolveAppsRootSecret } = await import('../bootSecrets');
    const raw = JSON.stringify({ ref: 'refs/heads/main', after: sha, repository: { default_branch: 'main' }, head_commit: { message: 'fix: it', author: { username: 'ada' } }, ...payload });
    const secret = createHmac('sha256', resolveAppsRootSecret()).update(`app-git-webhook:${id}`).digest('hex').slice(0, 32);
    const r = await new Hono().post('/v1/apps/:id/git-push', handleGitPush).request(`/v1/apps/${id}/git-push`, {
      method: 'POST', body: raw, headers: { 'x-github-event': 'push', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` },
    });
    return r.json();
  }

  dbTest('a push deploys the commit it names; not while paused by a rollback, stopped, or turned off', async () => {
    const a = await live('x');
    await pg`UPDATE apps SET source = ${pg.json({ kind: 'git', repo: 'https://git.test/x/y' })} WHERE id = ${a.id}`;
    const r = await push(a.id, {});
    const d = await rig.ended(r.deployment.id);
    expect([d.status, d.trigger, d.commit]).toEqual(['live', 'push', { sha, branch: 'main', message: 'fix: it', author: 'ada' }]);
    expect((await push(a.id, { ref: 'refs/heads/feature' })).ignored).toBe('branch feature');

    await rig.settled(a.id);
    const back = await rig.call('POST', `/${a.id}/rollback`);
    await rig.ended(back.body.deployment.id);
    await pg`UPDATE apps SET source = ${pg.json({ kind: 'git', repo: 'https://git.test/x/y' })} WHERE id = ${a.id}`;
    expect((await push(a.id, {})).ignored).toContain('rollback');
    expect((await rig.call('PATCH', `/${a.id}`, { auto_deploy: true })).body.auto_deploy).toBe(true);
    const again = await push(a.id, { after: 'b'.repeat(40) });
    expect((await rig.ended(again.deployment.id)).status).toBe('live');
    await rig.call('PATCH', `/${a.id}`, { auto_deploy: false });
    expect((await push(a.id, {})).ignored).toBe('auto-deploy is off');
    await rig.call('PATCH', `/${a.id}`, { auto_deploy: true });
    await rig.call('POST', `/${a.id}/stop`);
    expect((await push(a.id, {})).ignored).toBe('the app is stopped');
    await remove(a.id);
  });
});
