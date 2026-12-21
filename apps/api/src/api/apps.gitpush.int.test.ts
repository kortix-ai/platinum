// A git push must not start compute the native API would refuse (security
// review M5).
//
// POST /v1/apps/:id/git-push is registered BEFORE the /v1 authMiddleware
// (server.ts, same pattern as the Stripe webhook), so the spend gate there —
// tombstone 410, suspension 403, org hard limit 402, per-user cap 402 — never
// runs for it. The handler then queues a release, and the worker drives the
// template and sandbox routes through an in-process loopback (apps/loopback.ts)
// that skips every middleware too. Only
// the create handler's own credit gate remained, and it fires AFTER the
// template build, which is compute in its own right.
//
// Real database, real gate state (usage limit + spend rows, user cap, tombstone,
// suspension, balance). What is being asserted is whether the push QUEUES a
// release: no worker runs here, so nothing takes it off the queue.
//
// Run: bun test src/api/apps.gitpush.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHmac } from 'node:crypto';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from '../test/factories';

process.env.EDGE_HINT_SECRET = 'gitpush-int-test-root';
process.env.MAILTRAP_API_TOKEN = '';

const { Hono } = await import('hono');
const { handleGitPush, appsRoute } = await import('./apps');
const { documented } = await import('../apps/documented');
const { setConfig, resetConfig, patchOrgOverride, K } = await import('../config');
const { setUsageLimits } = await import('../spendLimits');
const { setUserLimit } = await import('../userSpendLimits');
const { invalidateOrgTombstone } = await import('../orgTombstone');
const { invalidateOrgSuspension } = await import('../orgSuspension');

const ACTOR = 'apps-gitpush-int-test';
const app = new Hono();
app.post('/v1/apps/:id/git-push', handleGitPush);

let pg: ReturnType<typeof postgres> | null = null;
const orgs: string[] = [];
const P = `${process.pid}_${Date.now().toString(36)}`;
let n = 0;

async function orgWithApp(opts: { createdBy?: string; granted?: boolean } = {}): Promise<{ org: string; appId: string }> {
  const org = await makeOrg(pg!);
  orgs.push(org);
  if (opts.granted !== false) await patchOrgOverride(org, { set: { apps: true } }, ACTOR);
  const appId = `app_gp_${P}_${n++}`;
  await pg!`INSERT INTO apps (id, org_id, slug, source, port, created_by)
            VALUES (${appId}, ${org}, ${appId.replace(/_/g, '-').toLowerCase()},
                    ${pg!.json({ kind: 'git', repo: 'https://github.com/x/y', ref: 'main' })}, 8080, ${opts.createdBy ?? null})`;
  return { org, appId };
}

/** The releases queued for an app. */
const queuedFor = (appId: string) => pg!`SELECT trigger, status, commit->>'sha' AS sha FROM app_deployments WHERE app_id = ${appId} ORDER BY seq`;
const ONE = [{ trigger: 'push', status: 'queued', sha: 'a'.repeat(40) }];

async function push(appId: string, event = 'push') {
  const raw = JSON.stringify({ ref: 'refs/heads/main', after: 'a'.repeat(40) });
  const secret = createHmac('sha256', process.env.EDGE_HINT_SECRET!).update('app-git-webhook:' + appId).digest('hex').slice(0, 32);
  const sig = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  const res = await app.request(`/v1/apps/${appId}/git-push`, {
    method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig, 'x-github-event': event },
  });
  return { status: res.status, body: await res.json() as any };
}

// 1000 vCPU-seconds at 10 µ$ = 10,000 µ$ of period spend, attributed to `user`.
async function seedSpend(org: string, user: string | null) {
  await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, quantity, unit_price_micros, ts)
            VALUES (${'be_gp_' + Math.random().toString(36).slice(2)}, ${org}, 'sbx_gp', ${user},
                    'sandbox.uptime', 'cpu', 1000, 10, now())`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await setConfig(K.APPS_ENABLED, true, ACTOR);
});

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.APPS_ENABLED, ACTOR).catch(() => {});
  await resetConfig(K.BILLING_ENFORCED, ACTOR).catch(() => {});
  for (const org of orgs) {
    await patchOrgOverride(org, { unset: ['apps'] }, ACTOR).catch(() => {});
    await pg`DELETE FROM apps WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

dbTest('a healthy org: the push deploys (no regression for the legit path)', async () => {
  const { org, appId } = await orgWithApp();
  const r = await push(appId);
  expect(r.status).toBe(200);
  expect(r.body.deploying).toBe(true);
  expect([...await queuedFor(appId)]).toEqual(ONE);
});

dbTest('an org without the Apps grant: its webhook is a 404 and starts nothing', async () => {
  const { appId } = await orgWithApp({ granted: false });
  const r = await push(appId);
  expect(r.status).toBe(404);
  expect(await queuedFor(appId)).toHaveLength(0);
});

dbTest('a ping still answers for a gated org (setting the webhook up is not spend)', async () => {
  const { org, appId } = await orgWithApp();
  await pg!`INSERT INTO org_tombstones (org_id, deleted_at) VALUES (${org}, now())`;
  invalidateOrgTombstone(org);
  const r = await push(appId, 'ping');
  expect(r.status).toBe(200);
  expect(r.body.pong).toBe(true);
  expect(await queuedFor(appId)).toHaveLength(0);
});

dbTest('over the org hard limit: 402 usage_limit_exceeded, no rollout', async () => {
  const { org, appId } = await orgWithApp();
  await seedSpend(org, null);
  await setUsageLimits(org, 5_000, null);         // $0.005 cap, $0.01 spent
  const r = await push(appId);
  expect(r.status).toBe(402);
  expect(r.body.code).toBe('usage_limit_exceeded');
  expect(await queuedFor(appId)).toHaveLength(0);
});

dbTest("the app creator over their personal cap: 402 user_usage_limit_exceeded, no rollout", async () => {
  const user = `usr_gp_${P}`;
  const { org, appId } = await orgWithApp({ createdBy: user });
  await seedSpend(org, user);
  await setUserLimit(org, user, 5_000);
  const r = await push(appId);
  expect(r.status).toBe(402);
  expect(r.body.code).toBe('user_usage_limit_exceeded');
  expect(await queuedFor(appId)).toHaveLength(0);
});

dbTest('a soft-deleted org: 410 organization_deleted, no rollout', async () => {
  const { org, appId } = await orgWithApp();
  await pg!`INSERT INTO org_tombstones (org_id, deleted_at) VALUES (${org}, now())`;
  invalidateOrgTombstone(org);
  const r = await push(appId);
  expect(r.status).toBe(410);
  expect(r.body.code).toBe('organization_deleted');
  expect(await queuedFor(appId)).toHaveLength(0);
});

dbTest('a suspended org: 403 organization_suspended, no rollout', async () => {
  const { org, appId } = await orgWithApp();
  await pg!`INSERT INTO org_suspensions (org_id, reason, expires_at) VALUES (${org}, 'abuse review', now() + interval '1 day')`;
  invalidateOrgSuspension(org);
  const r = await push(appId);
  expect(r.status).toBe(403);
  expect(r.body.code).toBe('organization_suspended');
  expect(await queuedFor(appId)).toHaveLength(0);
});

dbTest('billing enforced and the wallet is empty: 402 insufficient_credits, no rollout; a funded org still deploys', async () => {
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  try {
    const empty = await orgWithApp();
    await makeCreditAccount(pg!, empty.org, 0);
    const r = await push(empty.appId);
    expect(r.status).toBe(402);
    expect(r.body.code).toBe('insufficient_credits');
    expect(await queuedFor(empty.appId)).toHaveLength(0);

    const funded = await orgWithApp();
    await makeCreditAccount(pg!, funded.org, 10_000_000);
    const ok = await push(funded.appId);
    expect(ok.status).toBe(200);
    expect([...await queuedFor(funded.appId)]).toEqual(ONE);
  } finally {
    await resetConfig(K.BILLING_ENFORCED, ACTOR);
  }
});

// The webhook secret signs a redeploy. GET /v1/apps/:id shows it to whoever can
// write the app (a session, an apps:write key), never to a read-only credential.
async function getAs(org: string, appId: string, scopes: string[] | undefined) {
  const view = new Hono<any>();
  view.use('*', async (c: any, next: any) => { c.set('auth', { orgId: org, role: 'org', userId: null, apiKeyId: 'k_test', scopes }); await next(); });
  view.use('*', documented);
  view.route('/v1/apps', appsRoute);
  const res = await view.request(`/v1/apps/${appId}`);
  return { status: res.status, body: await res.json() as any };
}

dbTest('GET app: an apps:read credential sees the webhook path, not its secret', async () => {
  const { org, appId } = await orgWithApp();
  const ro = await getAs(org, appId, ['apps:read']);
  expect(ro.status).toBe(200);
  expect(ro.body.git_webhook.path).toBe(`/v1/apps/${appId}/git-push`);
  expect(ro.body.git_webhook.secret).toBeNull();
  for (const scopes of [undefined, ['apps:write'], ['*']]) {
    const rw = await getAs(org, appId, scopes);
    expect(rw.status).toBe(200);
    expect(rw.body.git_webhook.secret).toMatch(/^[0-9a-f]{32}$/);
  }
});
