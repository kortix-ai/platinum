// Which release rows an app keeps, and that nothing a kept one needs goes with
// the others. A file of its own: builds are paced per org, and deploy.int.test.ts
// uses up its org's. Run: bun test src/apps/retention.int.test.ts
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
afterEach(() => { rig.builds.clear(); rig.answers.clear(); });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

describe('old release rows', () => {
  type Row = { status?: string; sandbox?: string; vmRetired?: boolean; template?: string; templateDeleted?: boolean; runAt?: 'later'; daysOld?: number };
  /** A release row as one long finished leaves it: VM retired, template given up, nothing due. */
  const insert = (appId: string, seq: number, r: Row = {}) => pg`
    INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, sandbox_id, vm_retired_at, template_id, template_deleted_at, run_at, created_at)
    VALUES (${`dpl_old_${appId}_${seq}`}, ${appId}, ${rig.org}, ${seq}, ${pg.json({ kind: 'image', image: 'web:1' })}, ${r.status ?? 'failed'},
            ${r.sandbox ?? null}, ${r.vmRetired === false ? null : new Date()}, ${r.template ?? null}, ${r.templateDeleted === false ? null : new Date()},
            ${r.runAt ? new Date(Date.now() + 3_600_000) : null}, now() - make_interval(days => ${r.daysOld ?? 0}))`;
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
      await insert(id, 2, { status: 'superseded', template: 'tpl_kept', templateDeleted: false }); // kept to roll back to
      await insert(id, 3, { sandbox: 'sbx_retiring', vmRetired: false });              // its VM is not gone yet
      await insert(id, 4, { status: 'superseded' });                                   // what the URL points at
      await insert(id, 5, { status: 'queued' });
      await insert(id, 6, { status: 'cancelled', runAt: 'later' });                    // due again
      await insert(id, 7);                                                             // 6th newest: goes
      await insert(id, 8);                                                             // 5th newest: stays
      await insert(id, 9, { daysOld: 91 });                                            // too old: goes
      await insert(id, 10, { status: 'superseded', daysOld: 89 });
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
      const [{ n }] = await pg`SELECT count(*)::int AS n FROM apps` as any;
      const gone: number[] = [];
      for (let i = 0; i < 2 * n + 2 && gone.reduce((a, b) => a + b, 0) < 3; i++) gone.push(await pruneOldDeployments(1));
      expect(Math.max(...gone)).toBe(1);
      for (const id of ids) expect(await seqs(id)).toEqual([2]);
    } finally { for (const id of ids) await drop(id); }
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
