// Apps rollout state, against a REAL Postgres.
//
// deploy() is an in-process orchestrator: the app goes 'deploying' and the
// deployment row walks building -> booting -> live in memory. A control plane
// that restarts mid-rollout (every blue/green swap is one) left the app
// 'deploying' and the deployment 'building'/'booting' forever, because nothing
// ever reaped them. Every writer was also `WHERE id = …`, so a delete during a
// rollout was undone by the flip to 'running', and two concurrent deploys both
// flipped from the same captured VM, leaking one VM and leaving two 'live'.
//
// Run: `bun test src/apps/rollout.state.int.test.ts`
import { afterAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { reapStaleAppDeployments, DEPLOY_STALE_MS } from './rollout';
import { flipApp, moveDeployment } from './state';

const pg = intPg(2);
const orgs: string[] = [];
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const staleAgo = `${Math.ceil(DEPLOY_STALE_MS / 60_000) + 5} minutes`;

async function app(opts: { state?: string; currentSandboxId?: string | null; currentDeploymentId?: string | null; updatedAgo?: string; deleted?: boolean } = {}): Promise<string> {
  const orgId = await makeOrg(pg);
  orgs.push(orgId);
  const id = uniq('app');
  await pg`INSERT INTO apps (id, org_id, slug, source, port, state, current_sandbox_id, current_deployment_id, updated_at, deleted_at)
           VALUES (${id}, ${orgId}, ${id.toLowerCase().replace(/_/g, '-')}, ${pg.json({ kind: 'image', image: 'nginx:1' })}, 80,
                   ${opts.state ?? 'deploying'}, ${opts.currentSandboxId ?? null}, ${opts.currentDeploymentId ?? null},
                   now() - ${opts.updatedAgo ?? '0 minutes'}::interval, ${opts.deleted ? new Date() : null})`;
  return id;
}
async function deployment(appId: string, opts: { status?: string; createdAgo?: string; seq?: number } = {}): Promise<string> {
  const id = uniq('dpl');
  const [{ org_id }] = await pg`SELECT org_id FROM apps WHERE id = ${appId}`;
  await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, created_at)
           VALUES (${id}, ${appId}, ${org_id}, ${opts.seq ?? seq++}, ${pg.json({ kind: 'image', image: 'nginx:1' })},
                   ${opts.status ?? 'building'}, now() - ${opts.createdAgo ?? '0 minutes'}::interval)`;
  return id;
}
const appRow = async (id: string) => (await pg`SELECT * FROM apps WHERE id = ${id}`)[0];
const dplStatus = async (id: string) => (await pg`SELECT status, error_message FROM app_deployments WHERE id = ${id}`)[0];

afterAll(async () => {
  if (DB_READY) {
    for (const o of orgs) {
      await pg`DELETE FROM app_deployments WHERE org_id = ${o}`;
      await pg`DELETE FROM apps WHERE org_id = ${o}`;
      await cleanupOrg(pg, o);
    }
  }
  await pg.end();
});

describe('a rollout abandoned by a restart is reaped', () => {
  dbTest('a stale building deployment fails, and an app with no live VM settles to failed', async () => {
    const a = await app({ updatedAgo: staleAgo });
    const d = await deployment(a, { status: 'building', createdAgo: staleAgo });
    await reapStaleAppDeployments();
    expect((await dplStatus(d)).status).toBe('failed');
    expect((await dplStatus(d)).error_message).toMatch(/abandoned/);
    expect((await appRow(a)).state).toBe('failed');
  });

  dbTest('an app that still has its previous VM settles back to running', async () => {
    const a = await app({ updatedAgo: staleAgo, currentSandboxId: 'sbx_still_serving' });
    const d = await deployment(a, { status: 'booting', createdAgo: staleAgo });
    await reapStaleAppDeployments();
    expect((await dplStatus(d)).status).toBe('failed');
    expect((await appRow(a)).state).toBe('running');
  });

  dbTest('a deployment still inside its bound is left alone', async () => {
    const a = await app();
    const d = await deployment(a, { status: 'building' });
    await reapStaleAppDeployments();
    expect((await dplStatus(d)).status).toBe('building');
    expect((await appRow(a)).state).toBe('deploying');
  });

  dbTest('a deleted app is not brought back to running', async () => {
    const a = await app({ state: 'stopped', deleted: true, updatedAgo: staleAgo, currentSandboxId: null });
    const d = await deployment(a, { status: 'booting', createdAgo: staleAgo });
    await reapStaleAppDeployments();
    expect((await dplStatus(d)).status).toBe('failed');
    expect((await appRow(a)).state).toBe('stopped');
  });

  dbTest('an app stuck deploying with no in-flight deployment at all settles too', async () => {
    const a = await app({ updatedAgo: staleAgo, currentSandboxId: 'sbx_serving' });
    await deployment(a, { status: 'failed', createdAgo: staleAgo });
    await reapStaleAppDeployments();
    expect((await appRow(a)).state).toBe('running');
  });
});

describe('guarded transitions', () => {
  dbTest('a failed deployment cannot go live', async () => {
    const a = await app();
    const d = await deployment(a, { status: 'failed' });
    expect(await moveDeployment(d, 'live')).toBe(false);
    expect((await dplStatus(d)).status).toBe('failed');
  });

  dbTest('the flip refuses a deleted app', async () => {
    const a = await app({ state: 'stopped', deleted: true });
    const d = await deployment(a, { status: 'booting' });
    expect(await flipApp(a, d, 'sbx_new')).toEqual({ ok: false, reason: 'deleted' });
    const r = await appRow(a);
    expect(r.state).toBe('stopped');
    expect(r.current_sandbox_id).toBeNull();
  });

  dbTest('two flips in a row each hand back the VM they replaced, so none leaks', async () => {
    const a = await app({ currentSandboxId: 'sbx_old', currentDeploymentId: 'dpl_old' });
    const d1 = await deployment(a, { status: 'booting' });
    const d2 = await deployment(a, { status: 'booting' });
    expect(await flipApp(a, d1, 'sbx_1')).toEqual({ ok: true, oldSandboxId: 'sbx_old', oldDeploymentId: 'dpl_old' });
    expect(await flipApp(a, d2, 'sbx_2')).toEqual({ ok: true, oldSandboxId: 'sbx_1', oldDeploymentId: d1 });
    expect((await appRow(a)).current_sandbox_id).toBe('sbx_2');
  });
});
