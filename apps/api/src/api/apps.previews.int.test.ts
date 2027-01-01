// GET /v1/apps/:id/previews over a real Postgres: which pull requests are listed and what is said of each, what a preview
// is given, and what it costs. The rows are made here; apps/previewLife.int.test.ts asks about a preview that is served.
// Run: bun test src/api/apps.previews.int.test.ts
import { afterAll, afterEach, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.PT_SBX_DOMAIN ||= 'sbx.test';
let home = true;
const region = { ...await import('../cpRegion') };
mock.module('../cpRegion', () => ({ ...region, isHomeRegion: () => home }));
const { appsRoute } = await import('./apps');
const { apiOnError } = await import('../apiOnError');
const { sealEnv } = await import('../apps/env');
const { K, __resetPolicyForTest, __setConfigValueForTest: set, __setPolicyForTest: price } = await import('../config');

const pg = intPg(2), REPO = 700, HOUR = 3_600_000, [A, B, C] = ['a', 'b', 'c'].map((x) => x.repeat(40)) as [string, string, string];
const FROM = { kind: 'git', repo: 'https://github.com/acme/web.git', connection_id: 'gc_previews' };
let acme = '', other = '', org = '', template = '', n = 0;
const api = new Hono<{ Variables: { auth: any } }>();
api.use('*', async (c, next) => { c.set('auth', { orgId: org, role: 'org', userId: null, apiKeyId: null }); await next(); });
api.route('/', appsRoute);
api.onError(apiOnError);
const ask = async (id: string) => { const r = await api.request(`/${id}/previews`); return { status: r.status, body: await r.json() as any }; };
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);

/** An app with previews on; what is given is written over that. `on`: null = they never were. */
async function app(over: object = {}, on: object | null = {}, of = acme): Promise<string> {
  const id = `app_${process.pid}_${++n}`, previews = { on_since: ago(48).toISOString(), on_by: null, repo: { repositoryId: REPO, installationId: 90 }, address: FROM.repo, connection_id: FROM.connection_id, runtime_env: {}, build_env: {}, ...on };
  await pg`INSERT INTO apps ${pg({ id, org_id: of, slug: id.replaceAll('_', '-'), source: pg.json(FROM), port: 80, previews: on && pg.json(previews as any), ...over } as any)}`;
  return id;
}
type Release = { status: string; sha: string; [k: string]: unknown };
/** A preview of app `of` for a pull request, with these releases; the last one that is live serves. */
async function preview(of: string, number: number, releases: Release[], over: object = {}): Promise<string> {
  const id = `${of}_pr${number}`, live = releases.findLastIndex((r) => r.status === 'live');
  await pg`INSERT INTO apps ${pg({ id, org_id: acme, slug: id.replaceAll('_', '-'), source: pg.json(FROM), port: 80, state: 'running', preview_of: of, preview_repository: REPO, preview_number: number, current_deployment_id: live < 0 ? null : `dpl_${id}_${live}`, ...over } as any)}`;
  for (const [i, { status, sha, ...rest }] of releases.entries()) {
    await pg`INSERT INTO app_deployments ${pg({ id: `dpl_${id}_${i}`, app_id: id, org_id: acme, seq: i + 1, source: pg.json(FROM), status, commit: pg.json({ sha, branch: 'feature', message: 'More', author: 'ada', repo: { repositoryId: REPO, installationId: 90 } }), ...rest } as any)}`;
  }
  return id;
}
const SAID = { open: true, fork: false, base: 'main', default_branch: 'main', branch: 'feature', sha: C, title: 'More', author: 'ada' };
/** What is written of a pull request: for each app, and what is given besides. */
const row = (number: number, of: object, { said = {}, ...over }: { said?: object | null; [k: string]: unknown } = {}) =>
  pg`INSERT INTO app_pull_requests ${pg({ repository_id: REPO, number, org_id: acme, installation_id: 90, event_at: ago(1), apps: pg.json(of as any), said: said && pg.json({ ...SAID, ...said }), ...over } as any)}`;

beforeAll(async () => {
  if (!DB_READY) return;
  org = acme = await makeOrg(pg); other = await makeOrg(pg); template = await makeTemplate(pg);
  set(K.APPS_ENABLED, true);
  set(K.ORG_OVERRIDES, { [acme]: { apps: true }, [other]: { apps: true } });
});
afterEach(async () => {
  home = true; org = acme;
  __resetPolicyForTest();
  for (const k of [K.BUILD_MINUTE_PRICE, K.BILL_STORAGE]) set(k, undefined);
  if (!DB_READY) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${acme})`;
  for (const of of [acme, other]) for (const t of ['app_pull_requests', 'apps', 'git_connections', 'sandboxes']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${of}`;
});
afterAll(async () => {
  for (const k of [K.APPS_ENABLED, K.ORG_OVERRIDES]) set(k, undefined);
  if (DB_READY) {
    for (const of of [acme, other]) await cleanupOrg(pg, of);
    await pg`DELETE FROM templates WHERE id = ${template}`;
  }
  await pg.end();
});

dbTest('what a preview costs, at two sizes, and what the previews of an app are held to', async () => {
  const usual = await app({ sleep_after_minutes: 0 }, null), large = await app({ cpu: 4, ram_mb: 6144, disk_gb: 10, sleep_after_minutes: 5 }), always = await app({ cpu: 2, sleep_after_minutes: 60 });
  price(K.CPU_PRICE, 7); price(K.RAM_PRICE, 11); price(K.STORAGE_PRICE, 13);
  set(K.BUILD_MINUTE_PRICE, 17); set(K.BILL_STORAGE, true);
  const said = (await Promise.all([usual, large, always].map(ask))).map((r) => r.body), usd = (micros: number) => micros / 1e6;
  expect(said.map(({ estimate: { note, ...e } }) => e)).toEqual([
    { cpu: 1, ram_mb: 512, disk_gb: 2, running_usd_per_hour: usd(7 * 3600 + 11 * 1800 + 26), asleep_usd_per_day: usd(24 * 26), build_usd_per_minute: usd(17) },
    { cpu: 4, ram_mb: 6144, disk_gb: 10, running_usd_per_hour: usd(28 * 3600 + 66 * 3600 + 130), asleep_usd_per_day: usd(24 * 130), build_usd_per_minute: usd(17) },
    { cpu: 2, ram_mb: 512, disk_gb: 2, running_usd_per_hour: usd(14 * 3600 + 11 * 1800 + 26), asleep_usd_per_day: usd(24 * 26), build_usd_per_minute: usd(17) },
  ]);
  for (const what of ['estimate', 'draft', 'every push', 'cancelled', 'no monthly maximum']) expect(said[0].estimate.note).toContain(what);
  const same = { organization_at_once: 20, deploys_per_day: 100, build_minutes_per_day: 240, minutes_per_build: 30, keep_days: 14 };
  // Half of 32 vCPU, 64 GB and 320 GB, and two VMs each.
  expect(said.map((s) => s.limits)).toEqual([{ ...same, at_once: 8, sleep_after_minutes: 15 }, { ...same, at_once: 2, sleep_after_minutes: 5 }, { ...same, at_once: 4, sleep_after_minutes: 15 }]);
  // While disks are not billed, one that sleeps costs nothing.
  set(K.BILL_STORAGE, false);
  expect((await ask(usual)).body.estimate).toMatchObject({ running_usd_per_hour: usd(7 * 3600 + 11 * 1800), asleep_usd_per_day: 0 });
});

dbTest('each pull request with its preview, or what it waits for, in the order in which they start', async () => {
  // The app has named its second port anew since the first preview was deployed.
  const web = await app({ ports: pg.json({ console: 9000 }) }), docs = await app(), at = ago(1), four = ago(4), waits = (code: string) => ({ [web]: { waits: code } }), held = { [web]: { held: C } };
  const vm = await makeSandbox(pg, { orgId: acme, templateId: template }, { state: 'stopped' });
  const runs = await preview(web, 1, [{ status: 'superseded', sha: B }, { status: 'live', sha: A }], { current_sandbox_id: vm, sleep_after_minutes: 15, ports: pg.json({ admin: 9000 }) });
  const fails = await preview(web, 2, [{ status: 'live', sha: A }, { status: 'failed', sha: B, error: pg.json({ code: 'build_failed', step: 'build', message: 'it did not build', hint: null }) }], { state: 'degraded' });
  const first = await preview(web, 3, [{ status: 'building', sha: C }], { state: 'deploying' });
  await pg`INSERT INTO app_runtime (app_id, health) VALUES (${runs}, 'healthy')`;
  await row(1, { [web]: { preview: runs }, [docs]: { waits: 'turn' } }, { event_at: ago(30), said: { sha: A } });
  await row(2, { [web]: { preview: fails, waits: 'at_work' } }, { event_at: ago(2), said: { title: 'Fewer', author: null } });
  await row(3, { [web]: { preview: first } }, { event_at: ago(0) });
  await row(4, waits('turn'), { event_at: at });
  await row(9, waits('something_newer'), { event_at: four });
  await row(5, waits('insufficient_credits'), { event_at: four });
  await row(6, waits('pool'), { event_at: ago(2) });
  await row(7, held, { event_at: ago(50) });
  await row(8, held, { event_at: ago(40), said: null });
  // What it had when it was open before, and what the app had of a repository that it was built from before.
  await preview(web, 4, [{ status: 'live', sha: A }], { deleted_at: ago(2) });
  await preview(web, 5, [{ status: 'live', sha: A }], { preview_repository: REPO + 1 });
  // Closed, for another app, for none; and whatever another organization has of the same repository.
  await row(20, held, { said: { open: false } }); await row(21, waits('turn'), { said: { open: false } }); await row(22, { [docs]: { waits: 'turn' } }); await row(23, {});
  await row(24, waits('turn'), { org_id: other }); await row(25, waits('turn'), { repository_id: REPO + 1 });

  const { total, pull_requests: all } = (await ask(web)).body, by = (number: number) => all.find((p: any) => p.number === number);
  expect([total, all.map((p: any) => p.number)]).toEqual([9, [3, 2, 1, 5, 9, 6, 4, 8, 7]]);
  expect(by(1)).toEqual({
    number: 1, url: 'https://github.com/acme/web/pull/1', title: 'More', author: 'ada', branch: 'feature', sha: A, updated_at: expect.any(String), waits: null, held: false,
    preview: { id: runs, slug: runs.replaceAll('_', '-'), url: `https://${runs.replaceAll('_', '-')}.apps.${process.env.PT_SBX_DOMAIN}/`, port_urls: { admin: `https://${runs.replaceAll('_', '-')}--admin.apps.${process.env.PT_SBX_DOMAIN}/` }, state: 'sleeping', health: 'sleeping', live_sha: A, deployment: expect.objectContaining({ id: `dpl_${runs}_1`, seq: 2, status: 'live', commit: { sha: A, branch: 'feature', message: 'More', author: 'ada' } }) },
  });
  // What was live before goes on, and the commit after the one that failed is in line.
  expect(by(2)).toMatchObject({ title: 'Fewer', author: null, sha: C, held: false, waits: { code: 'at_work', until: null }, preview: { id: fails, port_urls: {}, state: 'degraded', live_sha: A, deployment: { status: 'failed', error: { message: 'it did not build' }, commit: { sha: B } } } });
  expect(by(3)).toMatchObject({ waits: null, preview: { id: first, state: 'deploying', health: 'unknown', live_sha: null, deployment: { status: 'building' } } });
  // A day after it was heard of last it is out of the line.
  expect(by(4)).toEqual({ number: 4, url: 'https://github.com/acme/web/pull/4', title: 'More', author: 'ada', branch: 'feature', sha: C, updated_at: at.toISOString(), preview: null, held: false, waits: { code: 'turn', message: 'It is in line: what came before it starts first.', until: new Date(at.getTime() + 24 * HOUR).toISOString() } });
  expect([by(5), by(6), by(9)].map((p) => p.waits.message)).toEqual(['The organization has no credits left.', expect.stringContaining('half of its pool'), 'It cannot be deployed yet.']);
  expect([by(7), by(8)].map((p) => [p.held, p.waits, p.preview, p.sha, p.title])).toEqual([[true, null, null, C, 'More'], [true, null, null, null, null]]);
  expect((await ask(docs)).body.pull_requests.map((p: any) => [p.number, p.preview, p.waits.code])).toEqual([[1, null, 'turn'], [22, null, 'turn']]);
});

dbTest('200 are listed at most, with how many there are', async () => {
  const web = await app();
  await pg`INSERT INTO app_pull_requests (repository_id, number, org_id, installation_id, event_at, apps, said) SELECT ${REPO}, i, ${acme}, 90, now() - i * interval '1 second', ${pg.json({ [web]: { waits: 'turn' } })}, ${pg.json(SAID)} FROM generate_series(1, 230) i`;
  const { total, pull_requests: all } = (await ask(web)).body;
  expect([total, all.length, all[0].number, all[199].number]).toEqual([230, 200, 230, 31]);
});

dbTest('whether they are on, and if not why; then nothing waits, and only what is still there is listed', async () => {
  const cases: [string, any, object | null, unknown[]][] = [
    ['on', {}, {}, [true, null, [1, 2]]],
    ['never turned on', {}, null, [false, null, []]],
    ['turned off', {}, { on_since: null }, [false, null, [1]]],
    ['built from another repository', { source: { ...FROM, repo: 'https://github.com/acme/api' } }, {}, [false, 'moved', [1]]],
    ['through another connection', { source: { ...FROM, connection_id: 'gc_other' } }, {}, [false, 'moved', [1]]],
    ['from an image', { source: { kind: 'image', image: 'web:1' } }, {}, [false, 'moved', [1]]],
    ['the connection was removed', { gone: true }, {}, [false, 'disconnected', [1]]],
  ];
  const got: unknown[] = [];
  for (const [what, { source, gone }, on] of cases) {
    const id = await app(source && { source: pg.json(source) }, on);
    await pg`INSERT INTO git_connections (id, org_id, provider, kind, installation_id, deleted_at) VALUES (${FROM.connection_id}, ${acme}, 'github', 'github_app_installation', 90, ${gone ? new Date() : null})`;
    await row(1, { [id]: { preview: await preview(id, 1, [{ status: 'live', sha: A }]), waits: 'turn' } }); await row(2, { [id]: { waits: 'turn' } });
    const { status, body } = await ask(id);
    got.push([what, status, body.enabled, body.paused_by, body.pull_requests.map((p: any) => p.number)]);
    if (on) expect(body.pull_requests[0].waits?.code).toBe(body.enabled ? 'turn' : undefined);
    for (const t of ['app_pull_requests', 'apps', 'git_connections']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${acme}`;
  }
  expect(got).toEqual(cases.map(([what, , , [enabled, by, listed]]) => [what, 200, enabled, by, listed]));
});

dbTest('what previews are given, which of the app\'s variables they lack, by name, and nothing that is secret', async () => {
  const own = sealEnv({ DATABASE_URL: { value: 'postgres://production', secret: true }, MODE: { value: 'the-app-alone' }, constructor: { value: 'x' }, STAGE: { value: 'production' } });
  const chosen = sealEnv({ STAGE: { value: 'preview' }, KEY: { value: 'a-key-for-previews', secret: true } }), built = sealEnv({ NPM_TOKEN: { value: 'a-token-for-builds', secret: true } });
  const web = await app({ runtime_env: pg.json(own), build_env: pg.json({ ...built, CHANNEL: 'the-app-alone' }), access_mode: 'token', access_secret_enc: pg.json({ n: 'nonce-of-access', c: 'cipher-of-access' }), source: pg.json({ ...FROM, token_enc: { n: 'nonce-of-git', c: 'cipher-of-git' } }) }, { runtime_env: chosen, build_env: built });
  const id = await preview(web, 1, [{ status: 'live', sha: A, env_snapshot: pg.json(chosen), build_env: pg.json(built) }], { runtime_env: pg.json(chosen), build_env: pg.json(built), access_secret_enc: pg.json({ n: 'nonce-of-access', c: 'cipher-of-access' }) });
  await row(1, { [web]: { preview: id } });
  const { body } = await ask(web), all = JSON.stringify(body);
  expect(body).toMatchObject({ runtime_env: { STAGE: { secret: false, value: 'preview' }, KEY: { secret: true } }, build_env: { NPM_TOKEN: { secret: true } }, missing: { runtime_env: ['DATABASE_URL', 'MODE', 'constructor'], build_env: ['CHANNEL'] } });
  expect(body.pull_requests[0].preview.deployment.env_snapshot).toEqual(body.runtime_env);
  const secrets = [...Object.values({ ...own, ...chosen, ...built }), { secret: { n: 'nonce-of-access', c: 'cipher-of-access' } }, { secret: { n: 'nonce-of-git', c: 'cipher-of-git' } }].flatMap((v: any) => (v.secret ? [v.secret.n, v.secret.c] : []));
  expect(secrets).toHaveLength(10);
  for (const not of [...secrets, 'postgres://production', 'a-key-for-previews', 'a-token-for-builds', 'the-app-alone']) expect([not, all.includes(not)]).toEqual([not, false]);
  // Of an app that has none turned on they would be given nothing.
  expect((await ask(await app({ runtime_env: pg.json(own) }, null))).body).toMatchObject({ runtime_env: {}, build_env: {}, missing: { runtime_env: ['DATABASE_URL', 'MODE', 'STAGE', 'constructor'], build_env: [] } });
});

dbTest('nobody else is told, nor is a region that has no previews', async () => {
  const web = await app();
  org = other;
  expect(await ask(web)).toEqual({ status: 404, body: { error: 'app not found' } });
  org = acme; home = false;
  expect(await ask(web)).toMatchObject({ status: 409, body: { code: 'region_unsupported' } });
  home = true;
  set(K.ORG_OVERRIDES, { [acme]: { apps: false } });
  try { expect((await ask(web)).status).toBe(404); } finally { set(K.ORG_OVERRIDES, { [acme]: { apps: true }, [other]: { apps: true } }); }
});
