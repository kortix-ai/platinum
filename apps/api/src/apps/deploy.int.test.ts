// Whole deploys over the real routes and a real Postgres (apps/testRig.ts says
// what stands in for a host). Run: bun test src/apps/deploy.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let TUNING: typeof import('./worker').TUNING;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  ({ TUNING } = await import('./worker'));
  Object.assign(TUNING, { pollMs: 60, drainMs: 1500, healthMaxMs: 1500, leaseMs: 3000 });
});
afterEach(() => { rig.builds.clear(); rig.answers.clear(); rig.holdBoots = false; });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

describe('a deploy', () => {
  dbTest('builds, boots, checks, switches, and says so step by step', async () => {
    const a = await rig.create('nginx:1.27', 'one');
    const d = await rig.ended(a.d);
    expect(d.status).toBe('live');
    expect(d.steps.map((s: any) => [s.name, s.status])).toEqual([['build', 'done'], ['release', 'skipped'], ['boot', 'done'], ['health', 'done'], ['switch', 'done']]);
    expect(d.steps.filter((s: any) => s.status === 'done').every((s: any) => Date.parse(s.finished_at) >= Date.parse(s.started_at))).toBe(true);
    const r = await rig.call('GET', `/${a.id}`);
    expect(r.body).toMatchObject({ state: 'running', health: 'healthy', auto_deploy: true });
    expect(r.body.deployments[0]).toMatchObject({ status: 'live', trigger: 'create', commit: null, error: null });
    expect(r.body.deployments[0].duration_ms).toBeGreaterThan(0);
    // The app is told its own public name, by the health check as by a visitor; Host names the VM.
    const told = () => rig.seen.filter((x) => x.sandboxId === d.sandbox_id).map((x) => x.forwardedHost);
    expect([...new Set(told())]).toEqual([`${a.slug}.apps.sbx.test`]);
    expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${d.sandbox_id}` });
    expect(told().at(-1)).toBe(`${a.slug}.apps.sbx.test`);
    expect(rig.seen.at(-1)!.host).toEndWith('.aec.local');
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('whoever sees the release live sees the app healthy', async () => {
    // Health is slow to be written: long enough for anybody to look in between.
    await pg.unsafe(`CREATE FUNCTION test_slow_health() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF EXISTS (SELECT 1 FROM apps WHERE id = NEW.app_id AND org_id = '${rig.org}') THEN PERFORM pg_sleep(0.3); END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_slow_health BEFORE INSERT OR UPDATE ON app_runtime FOR EACH ROW EXECUTE FUNCTION test_slow_health()`);
    try {
      const a = await rig.create('nginx:1.27', 'one');
      expect((await rig.ended(a.d)).status).toBe('live');
      expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', health: 'healthy' });
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    } finally { await pg.unsafe('DROP FUNCTION test_slow_health() CASCADE'); }
  });

  dbTest('app URLs can live on a domain of their own, which is then the only one they answer on', async () => {
    const a = await rig.create('nginx:1.27', 'one');
    const d = await rig.ended(a.d);
    process.env.PT_APPS_DOMAIN = 'apps.example.com';
    try {
      expect((await rig.call('GET', `/${a.id}`)).body.url).toBe(`https://${a.slug}.apps.example.com/`);
      expect((await rig.visit(a.slug)).body).toBe(`sandbox ${d.sandbox_id}`);
      expect(rig.seen.at(-1)!.forwardedHost).toBe(`${a.slug}.apps.example.com`);
      const { matchAppHost } = await import('../sandboxProxy');
      expect(matchAppHost(`${a.slug}.apps.sbx.test`)).toBeNull();
    } finally { delete process.env.PT_APPS_DOMAIN; }
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a revoked Apps grant pauses queued work; restoring it resumes the same deployment', async () => {
    const { K, cfgJson, setConfig } = await import('../config');
    const { kickApps } = await import('./worker');
    const grants = cfgJson<Record<string, { apps?: boolean | number }>>(K.ORG_OVERRIDES);
    const capacity = TUNING.perProcess;
    TUNING.perProcess = 0;
    const a = await rig.create('nginx:1.27-grant', 'grant');
    try {
      for (const grant of [undefined, false, 0]) {
        const { apps: _apps, ...rest } = grants[rig.org];
        await setConfig(K.ORG_OVERRIDES, { ...grants, [rig.org]: grant === undefined ? rest : { ...rest, apps: grant } }, 'apps-rig');
        const [due] = await pg`UPDATE app_deployments SET run_at = now() WHERE id = ${a.d} RETURNING run_at::text`;
        TUNING.perProcess = capacity;
        kickApps();
        await rig.until('the worker to evaluate this grant', async () => {
          const [row] = await pg`SELECT run_at::text, lease_owner FROM app_deployments WHERE id = ${a.d}`;
          return row.run_at !== due.run_at && row.lease_owner === null;
        });
        const held = await rig.release(a.d);
        expect([held.status, held.template_id, held.sandbox_id]).toEqual(['queued', null, null]);
      }
    } finally {
      TUNING.perProcess = capacity;
      await setConfig(K.ORG_OVERRIDES, grants, 'apps-rig');
      await pg`UPDATE app_deployments SET run_at = now() WHERE id = ${a.d}`;
      kickApps();
    }
    expect((await rig.ended(a.d)).status).toBe('live');
    // Cleanup remains allowed even if access is revoked after deletion.
    await rig.call('DELETE', `/${a.id}`);
    await setConfig(K.ORG_OVERRIDES, {}, 'apps-rig');
    try { await rig.settled(a.id); }
    finally { await setConfig(K.ORG_OVERRIDES, grants, 'apps-rig'); }
  });

  dbTest('revoking Apps during a release command retires its VM without creating the application VM', async () => {
    const { K, cfgJson, setConfig } = await import('../config');
    const { __setAppsPauseForTests } = await import('./worker');
    const grants = cfgJson<Record<string, object>>(K.ORG_OVERRIDES);
    let releaseVm = '';
    __setAppsPauseForTests(async (point, d) => {
      if (point !== 'release:taken') return;
      releaseVm = d.releaseSandboxId ?? '';
      await setConfig(K.ORG_OVERRIDES, {}, 'apps-rig');
    });
    let id = '';
    try {
      const a = await rig.call('POST', '/', { slug: `revoke-release-${Date.now()}`, source: { kind: 'image', image: 'nginx:1.27-release-grant' }, port: 80, release_cmd: ['true'] });
      expect(a.status).toBe(201);
      id = a.body.id;
      await rig.until('the release command to run', async () => rig.ran.length > 0);
      await rig.until('the release VM to be deleted while revoked', async () => {
        const [vm] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${releaseVm}`;
        return vm?.deleted_at;
      });
      await rig.until('the worker to record release VM retirement', async () => !(await rig.release(a.body.deployment.id)).release_sandbox_id);
      const d = await rig.release(a.body.deployment.id);
      expect(d.sandbox_id).toBeNull();
      expect(d.release_sandbox_id).toBeNull();
      expect((await pg`SELECT id FROM sandboxes WHERE metadata->>'app_id' = ${id} AND NOT metadata ? 'app_release_cmd'`)).toHaveLength(0);
    } finally {
      __setAppsPauseForTests(null);
      await setConfig(K.ORG_OVERRIDES, grants, 'apps-rig');
      if (id) { await rig.call('DELETE', `/${id}`); await rig.settled(id); }
    }
  });

  dbTest('waits while flags.apps_enabled is off, and goes on when it is back', async () => {
    const { K, setConfig } = await import('../config');
    const { kickApps } = await import('./worker');
    // The build ends when it is told to: once Apps is off, however slow the machine.
    rig.builds.set('docker.io/library/nginx:1.27-switch', { ms: Infinity });
    const a = await rig.create('nginx:1.27-switch', 'off');
    await rig.until('the build to start', async () => (await rig.release(a.d)).template_id);
    await setConfig(K.APPS_ENABLED, false, 'apps-rig');
    try {
      await Bun.sleep(300); // a step already claimed finishes
      const held = await rig.release(a.d);
      expect(held.status).toBe('building');
      rig.builds.set('docker.io/library/nginx:1.27-switch', { ms: 0 });
      await rig.until('the build to end', async () => (await pg`SELECT state FROM templates WHERE id = ${held.template_id}`)[0]?.state === 'ready');
      kickApps();
      await Bun.sleep(300);
      expect(await rig.release(a.d)).toEqual(held);
    } finally { await setConfig(K.APPS_ENABLED, true, 'apps-rig'); }
    kickApps();
    expect((await rig.ended(a.d)).status).toBe('live');
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });
});

// ── a control plane that dies ─────────────────────────────────────────────

describe('a control plane killed at a step', () => {
  const spawn = (point?: string) => Bun.spawn(['bun', 'src/apps/worker.fixture.ts', ...(point ? [point] : [])], {
    cwd: `${import.meta.dir}/../..`, env: { ...process.env }, stdout: 'pipe', stderr: 'ignore',
  });
  async function paused(p: ReturnType<typeof spawn>): Promise<void> {
    const reader = (p.stdout as ReadableStream<Uint8Array>).getReader();
    for (let out = ''; !out.includes('PAUSED');) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`the worker ended before it paused: ${out}`);
      out += new TextDecoder().decode(value);
    }
    reader.releaseLock();
  }
  for (const point of ['build:started', 'build:saved', 'boot:created', 'boot:saved', 'health:probed', 'switch:begun', 'switch:moved']) {
    dbTest(`at ${point}: another finishes the same deploy, with one template and one VM`, async () => {
      TUNING.perProcess = 0; // this process queues; only the children deploy
      const first = spawn(point);
      let second: ReturnType<typeof spawn> | undefined;
      try {
        const a = await rig.create(`nginx:1.27-${point.replace(':', '-')}`, 'killed');
        await paused(first);
        first.kill('SIGKILL');
        await first.exited;
        expect(['live', 'failed', 'cancelled']).not.toContain((await rig.release(a.d)).status);
        second = spawn();
        const d = await rig.ended(a.d, 20_000);
        expect(d.status).toBe('live');
        expect(d.steps.map((s: any) => s.status)).toEqual(['done', 'skipped', 'done', 'done', 'done']);
        const mine = (await rig.vms()).filter((v) => v.template_id === d.template_id);
        expect(mine.map((v) => v.id)).toEqual([d.sandbox_id]);
        expect(await pg`SELECT id FROM templates WHERE app_id = ${a.id}`).toHaveLength(1);
        expect(await pg`SELECT 1 FROM host_commands WHERE op LIKE 'template.build_from%' AND payload->>'templateId' = ${d.template_id}`).toHaveLength(1);
        expect((await rig.app(a.id)).current_sandbox_id).toBe(d.sandbox_id);
        await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
      } finally {
        first.kill('SIGKILL'); second?.kill('SIGKILL');
        TUNING.perProcess = 4;
      }
    });
  }
});

// ── which release wins ────────────────────────────────────────────────────

describe('several deploys of one app', () => {
  dbTest('two in the same instant both exist, run one at a time, and the higher number is live', async () => {
    const a = await rig.create('web:1', 'base');
    await rig.ended(a.d);
    const most = { n: 0 };
    const watch = setInterval(async () => {
      const [r] = await pg`SELECT count(*)::int AS n FROM app_deployments WHERE app_id = ${a.id} AND status IN ('building', 'booting', 'checking')`;
      most.n = Math.max(most.n, r!.n);
    }, 10);
    const rs = await Promise.all([2, 3, 4, 5].map((v) => rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: `web:${v}` } })));
    expect(rs.map((r) => r.status)).toEqual([202, 202, 202, 202]);
    expect(rs.map((r) => r.body.deployment.seq).sort()).toEqual([2, 3, 4, 5]);
    const top = rs.find((r) => r.body.deployment.seq === 5)!.body.deployment.id;
    expect((await rig.ended(top)).status).toBe('live');
    clearInterval(watch);
    expect(most.n).toBe(1);
    expect((await rig.app(a.id)).current_deployment_id).toBe(top);
    await rig.settled(a.id);
    expect((await rig.vms()).map((v) => v.id)).toEqual([(await rig.release(top)).sandbox_id]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a slow old deploy never replaces a fast new one, and a release skipped in the queue is superseded', async () => {
    rig.builds.set('docker.io/library/slow:1', { ms: 1500 });
    const a = await rig.create('slow:1', 'old');
    await rig.until('the slow build', async () => (await rig.release(a.d)).status === 'building');
    const mid = (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'mid:1' } })).body.deployment.id;
    const fast = (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'fast:1' } })).body.deployment.id;
    expect((await rig.ended(fast)).status).toBe('live');
    const skipped = await rig.release(mid);
    expect([skipped.status, skipped.template_id, skipped.sandbox_id]).toEqual(['superseded', null, null]);
    await rig.settled(a.id);
    expect((await rig.app(a.id)).current_deployment_id).toBe(fast);
    expect((await rig.release(a.d)).status).toBe('superseded');

    // Whatever runs it and whenever: the statement itself refuses to go back.
    const { switchApp } = await import('./state');
    expect(await switchApp(a.id, { id: a.d, seq: 1, sandboxId: 'sbx_old' })).toEqual({ ok: false, reason: 'newer_live' });
    expect((await rig.app(a.id)).current_deployment_id).toBe(fast);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });
});

// ── ending early ──────────────────────────────────────────────────────────

describe('cancel and delete', () => {
  dbTest('cancelled while it builds: nothing is left, the live release stays, and it cannot be cancelled twice', async () => {
    const a = await rig.create('web:1', 'v1');
    const v1 = await rig.ended(a.d);
    rig.builds.set('docker.io/library/long:1', { ms: 60_000 });
    const d = (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'long:1' } })).body.deployment.id;
    await rig.until('a template', async () => (await rig.release(d)).template_id);
    expect((await rig.call('POST', `/${a.id}/deployments/${d}/cancel`)).status).toBe(202);
    const again = await rig.call('POST', `/${a.id}/deployments/${d}/cancel`);
    expect([again.status, again.body.code]).toEqual([409, 'not_cancellable']);
    await rig.settled(a.id);
    const r = (await rig.call('GET', `/${a.id}/deployments/${d}`)).body;
    expect(r).toMatchObject({ status: 'cancelled', error: { code: 'cancelled', step: 'build' } });
    expect((await rig.templates()).map((t) => t.id)).toEqual([v1.template_id]);
    expect((await rig.app(a.id))).toMatchObject({ state: 'running', current_deployment_id: a.d });
    expect((await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`)).body.code).toBe('not_cancellable');
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  for (const during of ['building', 'booting'] as const) {
    dbTest(`an app deleted while its deploy is ${during} leaves no VM and no template`, async () => {
      if (during === 'building') rig.builds.set('*', { ms: 60_000 }); else rig.holdBoots = true;
      const a = await rig.create('web:1', 'gone');
      await rig.until(during, async () => { const d = await rig.release(a.d); return d.status === during && (during === 'building' ? d.template_id : d.sandbox_id); });
      expect((await rig.call('DELETE', `/${a.id}`)).status).toBe(200);
      await rig.settled(a.id);
      expect((await rig.release(a.d)).status).toBe('cancelled');
      expect(await rig.vms()).toEqual([]);
      expect(await rig.templates()).toEqual([]);
      expect((await rig.visit(a.slug)).status).toBe(404);
    });
  }

  dbTest('a delete is audited once, and a second one finds no app', async () => {
    const a = await rig.create('web:1', 'audited');
    await rig.ended(a.d);
    const first = await rig.call('DELETE', `/${a.id}`);
    const second = await rig.call('DELETE', `/${a.id}`);
    expect([first, second]).toMatchObject([{ status: 200, body: { id: a.id, state: 'deleted' } }, { status: 404, body: { error: 'app not found' } }]);
    expect((await pg`SELECT resource_type, status FROM audit_events WHERE resource_id = ${a.id} AND action = 'app.delete'`).map((e) => ({ ...e })))
      .toEqual([{ resource_type: 'app', status: 'ok' }]);
    await rig.settled(a.id);
  });

  dbTest('an app deleted while a step cleans up its old release leaves no template', async () => {
    const { __setAppsPauseForTests } = await import('./worker');
    let reached!: () => void, go!: () => void;
    const there = new Promise<void>((r) => { reached = r; }), held = new Promise<void>((r) => { go = r; });
    const a = await rig.create('nginx:1.27-delete-race', 'one');
    await rig.ended(a.d);
    __setAppsPauseForTests(async (point, d) => { if (point === 'release:vm-gone' && d.id === a.d) { reached(); await held; } });
    try {
      await rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'nginx:1.27-delete-race-2' } })).body.deployment.id);
      await there;
      await rig.call('DELETE', `/${a.id}`);
    } finally { go(); __setAppsPauseForTests(null); }
    await rig.settled(a.id);
    expect(await pg`SELECT id FROM templates WHERE app_id = ${a.id} AND state <> 'deprecated'`).toHaveLength(0);
  });

  dbTest('a delete that died after marking the app is finished by the sweep', async () => {
    const a = await rig.create('web:1', 'half');
    await rig.ended(a.d);
    await rig.settled(a.id); // the worker has let go of it: the sweep leaves a release that is being worked on
    await pg`UPDATE apps SET deleted_at = now(), current_sandbox_id = NULL WHERE id = ${a.id}`;
    // Its alerts go with it: deleting an app only marks the row, so no cascade takes them.
    await pg`INSERT INTO app_alert_events (id, app_id, org_id, kind) VALUES (${`ale_${a.id}`}, ${a.id}, ${rig.org}, 'app_down')`;
    await pg`INSERT INTO app_alert_state (app_id, org_id, kind, state, since) VALUES (${a.id}, ${rig.org}, 'app_down', 'bad', now())`;
    const { sweepDeletedApps } = await import('./worker');
    expect(await sweepDeletedApps()).toBe(1);
    await rig.settled(a.id);
    expect([await rig.vms(), await rig.templates()]).toEqual([[], []]);
    expect(await pg`SELECT app_id FROM app_alert_events WHERE app_id = ${a.id} UNION ALL SELECT app_id FROM app_alert_state WHERE app_id = ${a.id}`).toHaveLength(0);
    expect(await sweepDeletedApps()).toBe(0);
  });
});

// ── after the switch ──────────────────────────────────────────────────────

describe('drain, rollback and retention', () => {
  dbTest('the replaced VM serves out the drain, then goes, however often its delete fails', async () => {
    const { __setAppsPlatformForTests } = await import('./worker');
    const { platform } = await import('./platform');
    let refused = 0;
    __setAppsPlatformForTests({ deleteVm: async (d, id) => { if (refused++ < 2) throw new Error('503 the host is away'); return platform.deleteVm(d, id); } });
    try {
      const a = await rig.create('web:1', 'v1');
      const v1 = await rig.ended(a.d);
      const d = (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:2' } })).body.deployment.id;
      const v2 = await rig.ended(d);
      expect((await rig.visit(a.slug)).body).toBe(`sandbox ${v2.sandbox_id}`);
      // Well inside the drain nobody has even tried to delete it.
      await Bun.sleep(600);
      expect(refused).toBe(0);
      expect((await rig.vms()).map((v) => [v.id, v.state])).toEqual([[v1.sandbox_id, 'running'], [v2.sandbox_id, 'running']]);
      await rig.until('the old VM to go', async () => (await rig.vms()).length === 1, 20_000);
      expect((await rig.vms())[0].id).toBe(v2.sandbox_id);
      expect(refused).toBe(3);
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    } finally { __setAppsPlatformForTests(null); }
  });

  dbTest('a rollback inside the drain boots nothing, sticks, and the next change builds on it', async () => {
    TUNING.drainMs = 20_000;
    try {
      const a = await rig.create('web:1', 'v1', { runtime_env: { RELEASE: { value: 'v1' }, TOKEN: { value: 's3cr3t', secret: true } } });
      const v1 = await rig.ended(a.d);
      await rig.call('PATCH', `/${a.id}`, { source: { kind: 'image', image: 'web:2' }, runtime_env: { RELEASE: { value: 'v2' } } });
      await rig.until('v2 live', async () => (await rig.app(a.id)).current_seq === 2);
      const back = await rig.call('POST', `/${a.id}/rollback`);
      expect(back.body).toMatchObject({ queued: true, rolling_back_to: 1, deployment: { seq: 3 } });
      const r = await rig.ended(back.body.deployment.id);
      expect([r.status, r.sandbox_id, r.template_id]).toEqual(['live', v1.sandbox_id, v1.template_id]);
      expect(r.steps.map((s: any) => s.status)).toEqual(['skipped', 'skipped', 'skipped', 'done', 'done']);
      expect((await rig.visit(a.slug)).body).toBe(`sandbox ${v1.sandbox_id}`);
      expect(await rig.vms()).toHaveLength(2); // v1 and the draining v2: none was booted

      const app = (await rig.call('GET', `/${a.id}`)).body;
      expect(app).toMatchObject({ auto_deploy: false, source: { image: 'web:1' }, runtime_env: { RELEASE: { value: 'v1' }, TOKEN: { secret: true } } });
      // An environment change ships the release rolled back to, not the one left, and needs no build.
      const env = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v1' }, EXTRA: { value: '1' } } })).body.deployment.id;
      const e = await rig.ended(env);
      expect([e.status, e.trigger, e.source.image, e.template_id]).toEqual(['live', 'env', 'web:1', v1.template_id]);
      const [vm] = await pg`SELECT env_vars FROM sandboxes WHERE id = ${e.sandbox_id}`;
      expect(vm!.env_vars).toMatchObject({ RELEASE: 'v1', EXTRA: '1', TOKEN: 's3cr3t', PORT: '8080' });
      expect((await rig.call('GET', `/${a.id}`)).body.auto_deploy).toBe(false);
      // Deploying by hand ends the pause.
      await rig.ended((await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id);
      expect((await rig.call('GET', `/${a.id}`)).body.auto_deploy).toBe(true);
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id, 30_000);
      expect([await rig.vms(), await rig.templates()]).toEqual([[], []]);
    } finally { TUNING.drainMs = 1500; }
  });

  dbTest('rolling back twice goes back two releases, from their kept templates', async () => {
    TUNING.drainMs = 0;
    try {
      const a = await rig.create('web:1', 'r');
      await rig.ended(a.d);
      for (const v of [2, 3]) await rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: `web:${v}` } })).body.deployment.id);
      await rig.settled(a.id);
      const once = await rig.ended((await rig.call('POST', `/${a.id}/rollback`)).body.deployment.id);
      expect([once.source.image, once.steps[0].status, once.steps[2].status]).toEqual(['web:2', 'skipped', 'done']);
      const twice = await rig.ended((await rig.call('POST', `/${a.id}/rollback`)).body.deployment.id);
      expect(twice.source.image).toBe('web:1');
      expect((await rig.call('POST', `/${a.id}/rollback`)).body.code).toBe('no_rollback_target');
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    } finally { TUNING.drainMs = 1500; }
  });

  dbTest('old releases give up their templates, the live one never does, and the org quota counts none of them', async () => {
    TUNING.drainMs = 0; TUNING.keepReleases = 3;
    try {
      // The rig's org may keep 2 templates of its own.
      const a = await rig.create('web:1', 'r');
      const v1 = await rig.ended(a.d);
      let last = v1;
      for (const v of [2, 3, 4, 5, 6]) last = await rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: `web:${v}` } })).body.deployment.id);
      expect(last.status).toBe('live');
      await rig.settled(a.id);
      expect(await rig.templates()).toHaveLength(3);
      expect((await rig.templates()).map((t) => t.id)).toContain(last.template_id);
      const old = (await rig.call('GET', `/${a.id}/deployments/${a.d}`)).body;
      expect(old.can_rollback).toBe(false);
      const r = await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 });
      expect([r.status, r.body.code]).toEqual([409, 'no_rollback_target']);
      // Roll far back and stay there: the live template is kept though newer releases fill the range.
      const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: 4 })).body.deployment.id);
      expect(back.status).toBe('live');
      await rig.settled(a.id);
      expect((await rig.templates()).map((t) => t.id)).toContain(back.template_id);
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
      expect(await rig.templates()).toEqual([]);
    } finally { TUNING.drainMs = 1500; TUNING.keepReleases = 10; }
  });
});

// ── a release that does not work ──────────────────────────────────────────

describe('failures', () => {
  dbTest('a failed build says why, and its log can be followed with a cursor', async () => {
    rig.builds.set('docker.io/library/bad:1', { log: 'STEP 1/3\nSTEP 2/3\n', fail: 'podman build: exit status 1' });
    const a = await rig.create('bad:1', 'x');
    const d = await rig.ended(a.d);
    expect(d.error).toMatchObject({ code: 'build_failed', step: 'build', message: 'podman build: exit status 1' });
    expect(d.steps.map((s: any) => s.status)).toEqual(['failed', 'skipped', 'skipped', 'skipped', 'skipped']);
    // Written a moment after the release ends.
    await rig.until('the app to say so', async () => (await rig.app(a.id)).state === 'failed');
    const log = (cursor: number) => rig.call('GET', `/${a.id}/deployments/${a.d}/logs?cursor=${cursor}`).then((r) => r.body);
    const all = await log(0);
    expect(all.done).toBe(true);
    expect(all.text).toContain('STEP 2/3');
    expect(all.text).toContain('[build failed] podman build: exit status 1');
    expect(all.text.match(/STEP 1\/3/g)).toHaveLength(1);
    expect(await log(5)).toEqual({ text: all.text.slice(5), cursor: all.cursor, done: true });
    expect((await log(all.cursor)).text).toBe('');
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    expect(await rig.templates()).toEqual([]);
  });

  for (const [what, plan, hint] of [
    ['answers 500', { status: 500 }, 'answers with an error'], ['asks for a login', { status: 401 }, 'allow 401 and 403'],
    ['listens nowhere a visitor reaches', { down: true }, '0.0.0.0:8080'],
  ] as const) {
    dbTest(`a new release that ${what} never takes the URL, and leaves nothing behind`, async () => {
      const { __setAppsPlatformForTests } = await import('./worker');
      __setAppsPlatformForTests({ appLog: async () => 'the app said why\n' });
      const a = await rig.create('web:1', 'good');
      const v1 = await rig.ended(a.d);
      rig.answers.set('bad', plan);
      const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'bad' } } })).body.deployment.id;
      const bad = await rig.ended(d);
      const log = (await rig.call('GET', `/${a.id}/deployments/${d}/logs`)).body;
      expect(log.text).toContain('---- app log ----\nthe app said why');
      expect(bad.error).toMatchObject({ code: 'health_failed', step: 'health' });
      expect(bad.error.hint).toContain(hint);
      await rig.settled(a.id);
      expect((await rig.vms()).map((v) => v.id)).toEqual([v1.sandbox_id]);
      expect((await rig.visit(a.slug)).body).toBe(`sandbox ${v1.sandbox_id}`);
      expect((await rig.app(a.id)).state).toBe('running');
      if (what === 'asks for a login') {
        const ok = await rig.ended((await rig.call('PATCH', `/${a.id}`, { health_allow_auth: true })).body.deployment.id);
        expect(ok.status).toBe('live');
      }
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    });
  }
});

