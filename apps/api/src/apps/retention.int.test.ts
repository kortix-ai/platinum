// Which release rows an app keeps, and that nothing a kept one needs goes with
// the others. A file of its own: builds are paced per org, and deploy.int.test.ts
// uses up its org's. Run: bun test src/apps/retention.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { sql } from 'drizzle-orm';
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
afterEach(() => { rig.builds.clear(); rig.answers.clear(); });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

describe('old release rows', () => {
  type Row = { status?: string; sandbox?: string; vmRetired?: boolean; template?: string; templateDeleted?: boolean; runAt?: 'later'; daysOld?: number; started?: boolean; steps?: { name: string; status: string }[] };
  /** A release row as one long finished leaves it: VM retired, template given up, nothing due. */
  const insert = (appId: string, seq: number, r: Row = {}) => pg`
    INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, sandbox_id, vm_retired_at, template_id, template_deleted_at, steps, run_at, created_at, started_at, finished_at)
    VALUES (${`dpl_old_${appId}_${seq}`}, ${appId}, ${rig.org}, ${seq}, ${pg.json({ kind: 'image', image: 'web:1' })}, ${r.status ?? 'failed'},
            ${r.sandbox ?? null}, ${r.vmRetired === false ? null : new Date()}, ${r.template ?? null}, ${r.templateDeleted === false ? null : new Date()}, ${pg.json(r.steps ?? [])},
            ${r.runAt ? new Date(Date.now() + 3_600_000) : null}, now() - make_interval(days => ${r.daysOld ?? 0}),
            CASE WHEN ${r.started ?? false} THEN now() - make_interval(days => ${r.daysOld ?? 0}) END, now() - make_interval(days => ${r.daysOld ?? 0}))`;
  const seqs = async (appId: string) => (await pg`SELECT seq FROM app_deployments WHERE app_id = ${appId} ORDER BY seq`).map((r: any) => r.seq);
  /** Every app once: the first call starts anywhere, the second at the first app. */
  const sweep = async () => {
    const { pruneOldDeployments } = await import('./worker');
    return await pruneOldDeployments(1e6) + await pruneOldDeployments(1e6);
  };
  const bare = async () => {
    const r = await rig.call('POST', '/', { slug: rig.slug(), port: 8080 });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  /** Holds whoever passes until it is opened; `reached` once someone is held. */
  const gate = () => {
    let arrive!: () => void, open!: () => void;
    const reached = new Promise<void>((r) => { arrive = r; }), opened = new Promise<void>((r) => { open = r; });
    return { reached, open, pass: async () => { arrive(); await opened; } };
  };
  const drop = async (appId: string) => {
    await pg`DELETE FROM app_deployments WHERE app_id = ${appId} AND id LIKE 'dpl_old_%'`;
    await rig.call('DELETE', `/${appId}`); await rig.settled(appId);
  };

  dbTest('past keepDeployments or maxDeploymentAgeDays a row that holds nothing goes, with its log; nothing else does', async () => {
    TUNING.keepDeployments = 5;
    const id = await bare();
    try {
      await insert(id, 0, { status: 'building', daysOld: 100 });                      // a deploy still running
      await insert(id, 1);                                                             // past the newest 5: goes
      await insert(id, 2, { status: 'superseded', template: 'tpl_kept', templateDeleted: false }); // one to roll back to: 10 answers for its template
      await insert(id, 3, { sandbox: 'sbx_retiring', vmRetired: false });              // its VM is not gone yet
      await insert(id, 4, { status: 'superseded' });                                   // what the URL points at
      await insert(id, 5, { status: 'queued' });
      await insert(id, 6, { status: 'cancelled', runAt: 'later' });                    // due again
      await insert(id, 7);                                                             // 6th newest: goes
      await insert(id, 8);                                                             // 5th newest: stays
      await insert(id, 9, { daysOld: 91 });                                            // too old: goes
      await insert(id, 10, { status: 'superseded', template: 'tpl_kept', templateDeleted: false, daysOld: 89 });
      await insert(id, 11, { status: 'live', sandbox: 'sbx_live', vmRetired: false, daysOld: 200 });
      await insert(id, 12);
      await pg`UPDATE apps SET current_deployment_id = ${`dpl_old_${id}_4`} WHERE id = ${id}`;
      for (const seq of [1, 12]) await pg`INSERT INTO app_deployment_logs (deployment_id, build_log) VALUES (${`dpl_old_${id}_${seq}`}, 'built')`;

      expect(await sweep()).toBeGreaterThanOrEqual(3);
      expect(await seqs(id)).toEqual([0, 2, 3, 4, 5, 6, 8, 10, 11, 12]);
      expect((await pg`SELECT deployment_id FROM app_deployment_logs WHERE deployment_id LIKE ${`dpl_old_${id}_%`}`).map((r: any) => r.deployment_id))
        .toEqual([`dpl_old_${id}_12`]);
      // Nothing more of it is prunable, so a second sweep leaves it as it is.
      await sweep();
      expect(await seqs(id)).toEqual([0, 2, 3, 4, 5, 6, 8, 10, 11, 12]);
    } finally {
      TUNING.keepDeployments = 200;
      await pg`UPDATE apps SET current_deployment_id = NULL WHERE id = ${id}`;
      await drop(id);
    }
  });

  dbTest('releases that share a template go like any other; those a rollback can go to stay, and so does the template until the last has gone', async () => {
    Object.assign(TUNING, { drainMs: 0, keepReleases: 2, keepDeployments: 4 });
    try {
      const a = await rig.create('web:1', 'e1');
      const { template_id: shared } = await rig.ended(a.d);
      const env = async (v: string) => rig.ended((await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: v } } })).body.deployment.id);
      for (const v of ['e2', 'e3', 'e4', 'e5', 'e6']) expect((await env(v)).template_id).toBe(shared);
      rig.answers.set('bad', { status: 500 });
      expect((await env('bad')).status).toBe('failed');
      await rig.settled(a.id);
      await sweep();
      expect(await seqs(a.id)).toEqual([1, 2, 3, 4, 5, 6, 7]); // each ran within the last day
      await pg`UPDATE app_deployments SET finished_at = now() - interval '2 days' WHERE app_id = ${a.id}`;
      await sweep();
      expect(await seqs(a.id)).toEqual([4, 5, 6, 7]); // the newest 4
      await pg`UPDATE app_deployments SET created_at = now() - interval '91 days' WHERE app_id = ${a.id}`;
      await sweep();
      expect(await seqs(a.id)).toEqual([5, 6, 7]); // live, the one before it, and the newest number
      expect((await rig.templates()).map((t) => t.id)).toEqual([shared]);

      const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`)).body.deployment.id);
      expect([back.status, back.seq, back.template_id, back.env_snapshot.RELEASE.value]).toEqual(['live', 8, shared, 'e5']);
      // Two builds later nothing goes back to the shared one: it goes, and no release still claims it.
      for (const v of [2, 3]) {
        await rig.settled(a.id);
        await rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: `web:${v}` } })).body.deployment.id);
      }
      await rig.until('the shared template to go', async () => !(await rig.templates()).some((t) => t.id === shared));
      await rig.settled(a.id);
      expect(await pg`SELECT seq FROM app_deployments WHERE app_id = ${a.id} AND template_id = ${shared} AND template_deleted_at IS NULL`).toHaveLength(0);
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
      expect(await rig.templates()).toEqual([]);
    } finally { Object.assign(TUNING, { drainMs: 1500, keepReleases: 10, keepDeployments: 200 }); }
  });

  dbTest('a release overtaken while it waited never served: no rollback goes to it, and no template is kept for it', async () => {
    const { kickApps } = await import('./worker');
    Object.assign(TUNING, { drainMs: 0, keepReleases: 2 });
    try {
      const a = await rig.create('web:1', 'r');
      const first = await rig.ended(a.d);
      const deploy = async (n: number) => (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: `web:${n}` } })).body.deployment.id;
      const second = await rig.ended(await deploy(2));
      await rig.settled(a.id);
      // From before steps were recorded: that one did serve.
      await pg`UPDATE app_deployments SET steps = '[]' WHERE id = ${a.d}`;
      // A rollback to 1, which the next deploy overtakes before it starts. It has the template of 1.
      TUNING.perProcess = 0;
      expect((await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body).toMatchObject({ rolling_back_to: 1, deployment: { seq: 3 } });
      const next = await deploy(4);
      expect((await rig.call('GET', `/${a.id}/deployments`)).body.map((d: any) => [d.seq, d.status, d.templateId, d.can_rollback])).toEqual([
        [4, 'queued', null, false], [3, 'superseded', first.template_id, false], [2, 'live', second.template_id, false], [1, 'superseded', first.template_id, true]]);
      const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: 3 });
      expect([back.status, back.body]).toEqual([409, { error: 'release 3 cannot be restored: it never went live', code: 'no_rollback_target' }]);
      // 4 and 2 are the last two that served, so the template of 1 goes, though 3 is newer than 2.
      TUNING.perProcess = 4; kickApps();
      const fourth = await rig.ended(next);
      await rig.settled(a.id);
      expect((await rig.templates()).map((t) => t.id).sort()).toEqual([second.template_id, fourth.template_id].sort());
      await drop(a.id);
    } finally { Object.assign(TUNING, { drainMs: 1500, keepReleases: 10, perProcess: 4 }); }
  });

  dbTest('a release whose log is not closed yet is kept, however old', async () => {
    const id = await bare();
    try {
      for (const seq of [1, 2, 3]) await insert(id, seq, { status: 'cancelled', daysOld: 100, vmRetired: seq !== 2 });
      await pg`INSERT INTO app_deployment_logs (deployment_id, build_log) VALUES (${`dpl_old_${id}_2`}, 'phase one')`;
      await sweep();
      expect(await seqs(id)).toEqual([2, 3]);
      expect(await pg`SELECT 1 FROM app_deployment_logs WHERE deployment_id = ${`dpl_old_${id}_2`}`).toHaveLength(1);
      await pg`UPDATE app_deployments SET vm_retired_at = now() WHERE id = ${`dpl_old_${id}_2`}`;
      await sweep();
      expect(await seqs(id)).toEqual([3]);
    } finally { await drop(id); }
  });

  dbTest('three hundred old releases on one template come down to what a rollback can go to', async () => {
    const id = await bare();
    try {
      for (let seq = 1; seq <= 300; seq++) await insert(id, seq, { status: seq % 3 ? 'superseded' : 'failed', template: 'tpl_shared', templateDeleted: false, daysOld: 100 });
      await sweep();
      // 10 that served, and the newest number, a failed one.
      expect(await seqs(id)).toEqual([286, 287, 289, 290, 292, 293, 295, 296, 298, 299, 300]);
    } finally { await drop(id); }
  });

  dbTest('a release number is never given twice, however old and dead the last one is', async () => {
    const id = await bare();
    try {
      for (const seq of [1, 2, 3, 4, 5]) await insert(id, seq, { daysOld: 100 });
      await sweep();
      expect(await seqs(id)).toEqual([5]);
      const d = await rig.ended((await rig.call('POST', `/${id}/deploy`, { source: { kind: 'image', image: 'web:1' } })).body.deployment.id);
      expect([d.status, d.seq]).toEqual(['live', 6]);
      await rig.settled(id);
    } finally { await drop(id); }
  });

  dbTest('a rollback from a release whose original is no longer kept is refused, not sent to a newer one', async () => {
    const id = await bare();
    try {
      // 9 is live and restored 2, which has been deleted; 8 is the bad release that was rolled back.
      await insert(id, 8, { status: 'superseded', template: 'tpl_bad', templateDeleted: false });
      await insert(id, 9, { status: 'live', template: 'tpl_good', templateDeleted: false });
      await pg`UPDATE app_deployments SET rollback_of = 'dpl_gone' WHERE id = ${`dpl_old_${id}_9`}`;
      await pg`UPDATE apps SET current_deployment_id = ${`dpl_old_${id}_9`}, current_seq = 9 WHERE id = ${id}`;
      const r = await rig.call('POST', `/${id}/rollback`);
      expect([r.status, r.body.code]).toEqual([409, 'no_rollback_target']);
    } finally {
      await pg`UPDATE apps SET current_deployment_id = NULL WHERE id = ${id}`;
      await drop(id);
    }
  });

  dbTest('the sweep takes the apps in turn, so a pass of a few reaches them all', async () => {
    const { pruneOldDeployments } = await import('./worker');
    const ids = [await bare(), await bare(), await bare()];
    try {
      for (const id of ids) for (const seq of [1, 2]) await insert(id, seq, { daysOld: 100 });
      const [{ n }] = await pg`SELECT count(DISTINCT app_id)::int AS n FROM app_deployments` as any;
      const gone: number[] = [];
      for (let i = 0; i < 2 * n + 2 && gone.reduce((a, b) => a + b, 0) < 3; i++) gone.push(await pruneOldDeployments(1));
      expect(Math.max(...gone)).toBe(1);
      for (const id of ids) expect(await seqs(id)).toEqual([2]);
    } finally { for (const id of ids) await drop(id); }
  });

  dbTest('a rollback never gets a template that is being deleted, and one that comes first keeps it', async () => {
    const { __setAppsPlatformForTests, __setAppsPauseForTests } = await import('./worker');
    const { platform } = await import('./platform');
    Object.assign(TUNING, { drainMs: 0, keepReleases: 1 });
    const looking = gate(), deleting = gate();
    let deletes = 0;
    try {
      const a = await rig.create('web:1', 'v1');
      const v1 = await rig.ended(a.d);
      await rig.settled(a.id);
      const deploy = async (n: number) => rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: `web:${n}` } })).body.deployment.id);
      const back = () => rig.call('POST', `/${a.id}/rollback`, { to_release: 1 });
      const templates = async () => (await rig.templates()).map((t) => t.id);

      // The clean-up is about to look at what the app needs; the rollback is in first.
      __setAppsPauseForTests(async (point, d) => { if (point === 'release:vm-gone' && d.id === a.d) await looking.pass(); });
      await deploy(2);
      await looking.reached;
      const first = await back();
      expect(first.status).toBe(202);
      looking.open();
      expect(await rig.ended(first.body.deployment.id)).toMatchObject({ status: 'live', template_id: v1.template_id });
      __setAppsPauseForTests(null);
      await rig.settled(a.id);
      expect(await templates()).toEqual([v1.template_id]);

      // It has decided, and is about to delete. The first try fails, as one whose worker died: it is still deleted.
      __setAppsPlatformForTests({ deleteTemplate: async (d, id) => {
        if (id === v1.template_id && !deletes++) { await deleting.pass(); throw new Error('cut off'); }
        return platform.deleteTemplate(d, id);
      } });
      const v4 = await deploy(4);
      await deleting.reached;
      const late = await back();
      expect([late.status, late.body.code]).toEqual([409, 'no_rollback_target']);
      deleting.open();
      await rig.settled(a.id);
      expect(await templates()).toEqual([v4.template_id]);
      expect(await rig.app(a.id)).toMatchObject({ current_deployment_id: v4.id });
      __setAppsPlatformForTests(null);
      await drop(a.id);
    } finally { looking.open(); deleting.open(); __setAppsPauseForTests(null); __setAppsPlatformForTests(null); Object.assign(TUNING, { drainMs: 1500, keepReleases: 10 }); }
  });

  dbTest('an edited release does not take a template that went while it was looking for one', async () => {
    const { __setAppsPlatformForTests, __setAppsPauseForTests } = await import('./worker');
    const { platform } = await import('./platform');
    TUNING.drainMs = 0;
    const cleaning = gate(), found = gate();
    try {
      rig.answers.set('v1', { status: 500 });
      __setAppsPauseForTests(async (point) => { if (point === 'release:vm-gone') await cleaning.pass(); });
      const a = await rig.create('web:1', 'v1');
      const bad = await rig.ended(a.d);
      expect(bad.status).toBe('failed');
      await cleaning.reached;
      let looks = 0;
      __setAppsPlatformForTests({ buildState: async (id) => { const s = await platform.buildState(id); if (id === bad.template_id && !looks++) await found.pass(); return s; } });
      const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
      await found.reached; // it is there, and free to use
      cleaning.open();
      await rig.until('the template to go', async () => !(await rig.templates()).some((t) => t.id === bad.template_id));
      found.open();
      const v2 = await rig.ended(d);
      expect(v2.status).toBe('live');
      expect(v2.template_id).not.toBe(bad.template_id);
      await rig.settled(a.id);
      __setAppsPauseForTests(null); __setAppsPlatformForTests(null);
      await drop(a.id);
    } finally { cleaning.open(); found.open(); __setAppsPauseForTests(null); __setAppsPlatformForTests(null); TUNING.drainMs = 1500; }
  });

  // A worker cut off inside a create: its release is cancelled, another worker finds nothing to delete, and only
  // then does the create happen. A stalled process does not renew its lease; this one's is taken from it.
  // The template is made and then deleted. The VM is not made: its create writes the release that owns it.
  for (const [what, call] of [['VM', 'createVm'], ['template', 'startBuild']] as const) {
    dbTest(`a ${what} whose create comes after its release was cancelled, cleaned up and deleted is not left`, async () => {
      const { __setAppsPlatformForTests, kickApps } = await import('./worker');
      const { platform } = await import('./platform');
      Object.assign(TUNING, { drainMs: 0, keepDeployments: 1 });
      const create = gate();
      let answered = false;
      try {
        const a = await rig.create('web:1', 'v1');
        const v1 = await rig.ended(a.d);
        await rig.settled(a.id);
        __setAppsPlatformForTests({ [call]: async (...args: any[]) => { await create.pass(); return (platform[call] as any)(...args).finally(() => { answered = true; }); } });
        const d = (what === 'VM' ? await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })
          : await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:2' } })).body.deployment.id;
        await create.reached;
        expect((await rig.call('POST', `/${a.id}/deployments/${d}/cancel`)).status).toBe(202);
        await pg`UPDATE app_deployments SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ${d}`;
        kickApps();
        await rig.settled(a.id);
        await insert(a.id, 9);
        await sweep();
        expect(await seqs(a.id)).toEqual([1, 2, 9]); // its worker may still be at it
        await pg`UPDATE app_deployments SET finished_at = now() - interval '2 days' WHERE id = ${d}`;
        await sweep();
        expect(await seqs(a.id)).toEqual([1, 9]);

        create.open();
        if (what === 'VM') await rig.until('the create to be answered', async () => answered);
        else await rig.until('the row to come back with the template', async () => (await rig.release(d))?.template_id);
        await rig.settled(a.id);
        expect((await rig.vms()).map((v) => v.id)).toEqual([v1.sandbox_id]);
        expect((await rig.templates()).map((t) => t.id)).toEqual([v1.template_id]);
        if (what === 'VM') expect(await rig.release(d)).toBeUndefined();
        else expect(await rig.release(d)).toMatchObject({ status: 'cancelled', seq: 2, lease_owner: null });
        expect((await rig.app(a.id)).current_deployment_id).toBe(a.d);
        __setAppsPlatformForTests(null);
        await drop(a.id);
      } finally { create.open(); __setAppsPlatformForTests(null); Object.assign(TUNING, { drainMs: 1500, keepDeployments: 200 }); }
    });
  }

  // The same create, finishing while the other worker's cleanup is between looking for the resource and writing that it is gone.
  dbTest('a template made while its release is being cleaned up is not written off as gone', async () => {
    const { __setAppsPlatformForTests, kickApps } = await import('./worker');
    const { platform } = await import('./platform');
    TUNING.drainMs = 0;
    const create = gate(), look = gate();
    try {
      const a = await rig.create('web:1', 'v1');
      const v1 = await rig.ended(a.d);
      await rig.settled(a.id);
      __setAppsPlatformForTests({
        startBuild: async (...args) => { await create.pass(); return platform.startBuild(...args); },
        findBuild: async (...args) => { const id = await platform.findBuild(...args); await look.pass(); return id; },
      });
      const d = (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:2' } })).body.deployment.id;
      await create.reached;
      expect((await rig.call('POST', `/${a.id}/deployments/${d}/cancel`)).status).toBe(202);
      await pg`UPDATE app_deployments SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ${d}`;
      kickApps();
      await look.reached; // it found nothing
      create.open();
      await rig.until('what was made to be written down', async () => (await rig.release(d)).template_id);
      look.open();
      await rig.settled(a.id);
      expect((await rig.vms()).map((v) => v.id)).toEqual([v1.sandbox_id]);
      expect((await rig.templates()).map((t) => t.id)).toEqual([v1.template_id]);
      __setAppsPlatformForTests(null);
      await drop(a.id);
    } finally { create.open(); look.open(); __setAppsPlatformForTests(null); TUNING.drainMs = 1500; }
  });

  dbTest('two workers cut off in one create put the deleted release back once, and both let go of it', async () => {
    const { __setAppsPlatformForTests, kickApps } = await import('./worker');
    const { platform } = await import('./platform');
    Object.assign(TUNING, { drainMs: 0, keepDeployments: 1 });
    const create = gate();
    const warned: string[] = [], warn = console.warn;
    try {
      const a = await rig.create('web:1', 'v1');
      const v1 = await rig.ended(a.d);
      await rig.settled(a.id);
      let inside = 0;
      __setAppsPlatformForTests({ startBuild: async (...args) => { inside++; await create.pass(); return platform.startBuild(...args); } });
      const d = (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:2' } })).body.deployment.id;
      const cutOff = () => pg`UPDATE app_deployments SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ${d}`;
      for (const n of [1, 2]) {
        kickApps();
        await rig.until(`worker ${n} in the create`, async () => inside === n);
        await cutOff();
      }
      expect((await rig.call('POST', `/${a.id}/deployments/${d}/cancel`)).status).toBe(202);
      kickApps();
      await rig.settled(a.id);
      await insert(a.id, 9);
      await pg`UPDATE app_deployments SET finished_at = now() - interval '2 days' WHERE id = ${d}`;
      await sweep();
      expect(await seqs(a.id)).toEqual([1, 9]);

      console.warn = (...x: any[]) => { warned.push(x.join(' ')); };
      // A row of the same id, not committed: neither sees it, and both inserts wait for it to go.
      await pg.begin(async (tx) => {
        await tx`INSERT INTO app_deployments (id, app_id, org_id, seq, source) VALUES (${d}, ${a.id}, ${rig.org}, 2, '{}')`;
        create.open();
        await rig.until('both to be putting it back', async () => (await pg`
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE 'insert into "app_deployments"%'`).length === 2);
        throw new Error('undo');
      }).catch((e: any) => { if (e.message !== 'undo') throw e; });
      await rig.until('the row to come back', async () => (await rig.release(d))?.template_id);
      await rig.settled(a.id);
      expect(warned.filter((w) => w.includes(d))).toEqual([]);
      expect((await rig.templates()).map((t) => t.id)).toEqual([v1.template_id]);
      expect(await seqs(a.id)).toEqual([1, 2, 9]);
      __setAppsPlatformForTests(null);
      await drop(a.id);
    } finally { create.open(); console.warn = warn; __setAppsPlatformForTests(null); Object.assign(TUNING, { drainMs: 1500, keepDeployments: 200 }); }
  });

  // Nothing the dead worker knew is needed to find its VM: not even the create's key, which is kept for a day.
  dbTest('a VM whose worker died before it wrote it down is found and deleted', async () => {
    const { __setAppsPlatformForTests, kickApps } = await import('./worker');
    const { platform } = await import('./platform');
    TUNING.drainMs = 0;
    const made = gate();
    try {
      const a = await rig.create('web:1', 'v1');
      const v1 = await rig.ended(a.d);
      await rig.settled(a.id);
      __setAppsPlatformForTests({ createVm: async (...args) => { await platform.createVm(...args); await made.pass(); return new Promise<string>(() => {}); } });
      const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
      await made.reached;
      expect(await rig.vms()).toHaveLength(2);
      made.open();
      __setAppsPlatformForTests(null);
      await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${rig.org}`;
      expect((await rig.call('POST', `/${a.id}/deployments/${d}/cancel`)).status).toBe(202);
      await pg`UPDATE app_deployments SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ${d}`;
      kickApps();
      await rig.settled(a.id);
      expect((await rig.vms()).map((v) => v.id)).toEqual([v1.sandbox_id]);
      await drop(a.id);
    } finally { made.open(); __setAppsPlatformForTests(null); TUNING.drainMs = 1500; }
  });

  dbTest('a worker that dies in a create its release did not wait for leaves no VM', async () => {
    const { __setAppsPlatformForTests, kickApps } = await import('./worker');
    const { platform } = await import('./platform');
    TUNING.drainMs = 0;
    const create = gate();
    let ended: Promise<unknown> | undefined;
    try {
      const a = await rig.create('web:1', 'v1');
      const v1 = await rig.ended(a.d);
      await rig.settled(a.id);
      __setAppsPlatformForTests({ createVm: async (...args) => { await create.pass(); ended = platform.createVm(...args).catch((e) => e); await ended; return new Promise<string>(() => {}); } });
      const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
      await create.reached;
      expect((await rig.call('POST', `/${a.id}/deployments/${d}/cancel`)).status).toBe(202);
      await pg`UPDATE app_deployments SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ${d}`;
      __setAppsPlatformForTests(null);
      kickApps();
      await rig.settled(a.id);
      const booked = async () => (await pg`SELECT cpu_allocated, ram_allocated_mb FROM hosts WHERE id = ${rig.host}`)[0];
      const before = await booked();
      create.open();
      await rig.until('the create to be answered', async () => ended !== undefined);
      await ended;
      await rig.settled(a.id);
      expect((await rig.vms()).map((v) => v.id)).toEqual([v1.sandbox_id]);
      expect((await pg`SELECT count(*)::int AS n FROM sandbox_idempotency_keys WHERE key = ${`app-release-${d}`}`)[0]!.n).toBe(0);
      expect(await booked()).toEqual(before);
      expect((await rig.app(a.id)).current_deployment_id).toBe(a.d);
      await drop(a.id);
    } finally { create.open(); __setAppsPlatformForTests(null); TUNING.drainMs = 1500; }
  });

  dbTest('a worker that comes late to a release that has its VM makes no second one', async () => {
    const { __setAppsPlatformForTests, kickApps } = await import('./worker');
    const { platform } = await import('./platform');
    TUNING.drainMs = 0;
    const create = gate();
    let calls = 0, late: Promise<unknown> | undefined;
    try {
      const a = await rig.create('web:1', 'v1');
      await rig.ended(a.d);
      await rig.settled(a.id);
      rig.holdBoots = true;
      __setAppsPlatformForTests({ createVm: async (...args) => {
        if (calls++) return platform.createVm(...args);
        await create.pass();
        return late = platform.createVm(...args);
      } });
      const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'v2' } } })).body.deployment.id;
      await create.reached;
      await pg`UPDATE app_deployments SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ${d}`;
      kickApps();
      await rig.until('another worker to make it', async () => (await rig.release(d)).sandbox_id);
      const { sandbox_id: vm } = await rig.release(d);
      await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${rig.org}`; // a day later
      create.open();
      await rig.until('the late create to be answered', async () => late !== undefined);
      await late!.catch(() => {});
      expect(await rig.vms()).toHaveLength(2);
      rig.holdBoots = false;
      expect(await rig.ended(d)).toMatchObject({ status: 'live', sandbox_id: vm });
      await rig.settled(a.id);
      expect((await rig.vms()).map((v) => v.id)).toEqual([vm]);
      await drop(a.id);
    } finally { rig.holdBoots = false; create.open(); __setAppsPlatformForTests(null); TUNING.drainMs = 1500; }
  });

  dbTest('a deploy that found its app before the delete still counts from the last release', async () => {
    const { db } = await import('../db/client');
    const { lockApp } = await import('./deploys');
    const id = await bare();
    const deploy = gate();
    try {
      for (const seq of [1, 2, 3, 4, 5]) await insert(id, seq, { daysOld: 100 });
      // A deploy between reading the app and reading its last number.
      const counted = db.transaction(async (tx) => {
        await lockApp(tx, id);
        await deploy.pass();
        return Number(((await tx.execute(sql`SELECT max(seq) AS seq FROM app_deployments WHERE app_id = ${id}`)) as any)[0].seq);
      });
      await deploy.reached;
      await pg`UPDATE apps SET deleted_at = now() WHERE id = ${id}`;
      let swept = false;
      const sweeping = sweep().then(() => { swept = true; });
      await rig.until('the sweep to wait or finish', async () => swept || (await pg`
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'`).length > 0);
      deploy.open();
      expect(await counted).toBe(5);
      await sweeping;
      expect(await seqs(id)).toEqual([]);
    } finally { deploy.open(); await pg`DELETE FROM app_deployments WHERE app_id = ${id}`; }
  });

  dbTest('a deleted app keeps no release once all it held is gone', async () => {
    Object.assign(TUNING, { drainMs: 0 });
    try {
      const a = await rig.create('web:1', 'v1');
      await rig.ended(a.d);
      await rig.settled(a.id);
      await insert(a.id, 2);
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
      await insert(a.id, 3, { sandbox: 'sbx_left', vmRetired: false }); // not given back yet: it has to be found
      await pg`UPDATE app_deployments SET finished_at = now() - interval '2 days' WHERE app_id = ${a.id}`;
      await sweep();
      expect(await seqs(a.id)).toEqual([3]);
      await pg`UPDATE app_deployments SET vm_retired_at = now() WHERE app_id = ${a.id}`;
      await sweep();
      expect(await seqs(a.id)).toEqual([]);
      expect((await rig.app(a.id)).deleted_at).not.toBeNull(); // its slug is still held
    } finally { TUNING.drainMs = 1500; }
  });

  dbTest('a release going live prunes its app\'s old rows', async () => {
    TUNING.keepDeployments = 2;
    const id = await bare();
    try {
      for (const seq of [1, 2, 3, 4]) await insert(id, seq);
      const d = await rig.ended((await rig.call('POST', `/${id}/deploy`, { source: { kind: 'image', image: 'web:1' } })).body.deployment.id);
      expect([d.status, d.seq]).toEqual(['live', 5]);
      await rig.settled(id);
      expect(await seqs(id)).toEqual([4, 5]);
    } finally {
      TUNING.keepDeployments = 200;
      await drop(id);
    }
  });
});
