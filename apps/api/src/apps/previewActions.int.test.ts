// What can be done to a preview, and what leaves previews out. No code makes one yet: an app is turned into one by hand.
// The real routes over a real Postgres (apps/testRig.ts).
// Run: bun test src/apps/previewActions.int.test.ts
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, spyOn } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const agent = { ...await import('../invmAgent') };
mock.module('../invmAgent', () => ({ ...agent, execInvm: async () => ({ ok: true, exit_code: 0, stdout: 'here', stderr: '' }) }));
const pg = intPg(4), rig = new Rig(pg);
let monitorPass: typeof import('./monitor').monitorPass;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  ({ monitorPass } = await import('./monitor'));
});
afterEach(async () => {
  rig.builds.clear(); rig.answers.clear();
  if (DB_READY) for (const { id } of await pg`SELECT id FROM apps WHERE org_id = ${rig.org} AND deleted_at IS NULL`) { await rig.call('DELETE', `/${id}`); await rig.settled(id); }
});
afterAll(async () => {
  if (DB_READY) { await pg`DELETE FROM git_connections WHERE org_id = ${rig.org}`; await rig.down(); }
  await pg.end();
});

const live = async (release: string) => {
  const a = await rig.create('web:1', release), d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  await rig.settled(a.id);
  return { ...a, vm: d.sandbox_id as string };
};
const makePreview = (id: string, of = 'app_parent') => pg`UPDATE apps SET preview_of = ${of}, preview_repository = 700, preview_number = 12 WHERE id = ${id}`;

/** What only looks at an app, and what changes it. */
const looks = (d: string) => ['', '/deployments', `/deployments/${d}`, `/deployments/${d}/logs`, '/domains', '/metrics', '/logs', '/alerts'];
const CHANGES: [string, string, unknown?][] = [
  ['PATCH', '', { name: 'other' }], ['PATCH', '', { access_mode: 'token', access_secret: 'a-long-enough-token-0123456789' }],
  ['PATCH', '', { runtime_env: { RELEASE: { value: 'z' } }, volumes: {}, auto_deploy: true }],
  ['POST', '/deploy', {}], ['POST', '/deploy', { source: { kind: 'image', image: 'web:3' } }], ['POST', '/rollback', {}],
  ['POST', '/restart'], ['POST', '/stop'], ['POST', '/start'], ['POST', '/domains', { hostname: 'www.previewed.com' }],
  ['PUT', '/alerts/app_down', { on: false }], ['DELETE', '/alerts/app_down'],
];

dbTest('a preview is looked at, run a command in, cancelled and deleted; anything else is refused and changes nothing', async () => {
  const a = await live('x');
  await rig.ended(await rig.deploy(a.id, 'web:2')); // so that there is a release to roll back to
  await rig.settled(a.id);
  rig.builds.set('docker.io/library/long:1', { ms: 60_000 });
  const building = await rig.deploy(a.id, 'long:1');
  await makePreview(a.id);
  const written = async () => [await rig.app(a.id), await pg`SELECT id, status FROM app_deployments WHERE app_id = ${a.id} ORDER BY seq`, await rig.vms(), await pg`SELECT id FROM app_custom_domains WHERE app_id = ${a.id}`];
  await rig.until('it to build', async () => (await rig.release(building)).status === 'building');
  const before = await written();
  for (const [method, path, body] of CHANGES) {
    const r = await rig.call(method, `/${a.id}${path}`, body);
    expect([method, path, r.status, r.body.code]).toEqual([method, path, 409, 'app_is_preview']);
  }
  for (const path of looks(a.d)) expect([path, (await rig.call('GET', `/${a.id}${path}`)).status]).toEqual([path, 200]);
  expect((await rig.call('GET', `/${a.id}/alerts`)).body.alerts).toEqual([]);
  expect((await rig.call('POST', `/${a.id}/exec`, { cmd: ['true'] })).body).toMatchObject({ exit_code: 0, stdout: 'here' });
  expect(await written()).toEqual(before);
  expect((await rig.call('POST', `/${a.id}/deployments/${building}/cancel`)).status).toBe(202);
  expect((await rig.call('DELETE', `/${a.id}`)).status).toBe(200);
  expect(await rig.app(a.id)).toMatchObject({ preview_of: 'app_parent', current_sandbox_id: null, deleted_at: expect.any(Date) });
});

dbTest('a preview is kept up as any app is: restarted when it is unhealthy, given another VM when it lost its own', async () => {
  const sick = await live('sick'), lost = await live('x');
  await makePreview(sick.id, 'app_one'); await makePreview(lost.id, 'app_two');
  rig.answers.set('sick', { down: true });
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${lost.vm}`;
  const look = (s: number) => monitorPass(new Date(Date.now() + s * 1000));
  const isNow = (state: string) => rig.until(`the unhealthy one's VM: ${state}`, async () => (await pg`SELECT state FROM sandboxes WHERE id = ${sick.vm}`)[0]!.state === state);
  for (const s of [0, 30, 61]) await look(s);
  await isNow('stopped');
  await look(62);
  await isNow('running');
  const app = await rig.until('another VM', async () => { const x = await rig.app(lost.id); return x.current_seq === 2 && x; });
  expect(app.current_sandbox_id).not.toBe(lost.vm);
  expect((await rig.visit(lost.slug)).body).toBe(`sandbox ${app.current_sandbox_id}`);
});

dbTest("an organization's list of apps, its newest releases and its limit leave previews out", async () => {
  const { patchOrgOverride } = await import('../config');
  const parent = await live('x'), preview = await live('y');
  await makePreview(preview.id, parent.id);
  expect((await rig.call('GET', '/')).body.map((a: any) => a.id)).toEqual([parent.id]);
  expect((await rig.call('GET', '/deployments')).body.map((d: any) => d.app.id)).toEqual([parent.id]);
  const { old } = await patchOrgOverride(rig.org, { set: { apps: 2 } }, 'apps-rig');
  try {
    const more = () => rig.call('POST', '/', { slug: rig.slug(), port: 80 });
    expect((await more()).status).toBe(201);
    expect(await more()).toMatchObject({ status: 429, body: { code: 'org_app_quota_exceeded', used: 2 } });
  } finally { await patchOrgOverride(rig.org, { set: { apps: old.apps as number } }, 'apps-rig'); }
});

dbTest('a push deploys the app and leaves its preview alone, which has no address for pushes to show', async () => {
  using _ = spyOn(await import('./git'), 'resolveCommit').mockImplementation(async (_org, _source, known) => known ?? null);
  const { K, __setConfigValueForTest: set } = await import('../config');
  const { handleGitPush, handleGithubAppWebhook } = await import('../api/apps');
  const { resolveAppsRootSecret } = await import('../bootSecrets');
  const parent = await live('x'), preview = await live('y'), connection = `gc_${rig.slug()}`, secret = 'webhook-secret-of-this-test';
  set(K.GITHUB_WEBHOOK_SECRET, secret);
  await pg`INSERT INTO git_connections (id, org_id, kind, installation_id) VALUES (${connection}, ${rig.org}, 'github_app_installation', 90)`;
  await pg`UPDATE apps SET source = ${pg.json({ kind: 'git', repo: 'https://github.com/acme/web', connection_id: connection })} WHERE id IN (${parent.id}, ${preview.id})`;
  await makePreview(preview.id, parent.id);
  const web = new Hono().post('/v1/apps/github/webhook', handleGithubAppWebhook).post('/v1/apps/:id/git-push', handleGitPush);
  const push = async (path: string, key: string) => {
    const raw = JSON.stringify({ ref: 'refs/heads/main', after: 'a'.repeat(40), repository: { full_name: 'acme/web', default_branch: 'main' }, installation: { id: 90 } });
    const r = await web.request(path, { method: 'POST', body: raw, headers: { 'x-github-event': 'push', 'x-hub-signature-256': `sha256=${createHmac('sha256', key).update(raw).digest('hex')}` } });
    return { status: r.status, body: await r.json() as any };
  };
  const all = await push('/v1/apps/github/webhook', secret);
  expect(all).toMatchObject({ status: 200, body: { apps: [{ app: parent.id, deploying: true }] } });
  expect(all.body.apps).toHaveLength(1);
  expect((await rig.call('GET', `/${parent.id}`)).body.git_webhook.path).toBe(`/v1/apps/${parent.id}/git-push`);
  expect((await rig.call('GET', `/${preview.id}`)).body).not.toHaveProperty('git_webhook');
  // Signed as its own webhook would be, all the same.
  const own = createHmac('sha256', resolveAppsRootSecret()).update(`app-git-webhook:${preview.id}`).digest('hex').slice(0, 32);
  expect(await push(`/v1/apps/${preview.id}/git-push`, own)).toMatchObject({ status: 409, body: { code: 'app_is_preview' } });
  expect(await pg`SELECT trigger FROM app_deployments WHERE app_id = ${preview.id}`).toHaveLength(1);
});

dbTest("what an owner chose for an app's previews stays in the app's row: in no answer, audit entry, log line or release", async () => {
  const a = await live('x');
  const kept = { on_since: '2026-12-27T00:00:00Z', on_by: 'mark-who', repo: { repositoryId: 700, installationId: 90 }, address: 'https://github.com/mark-repo/web', connection_id: 'mark-connection',
    runtime_env: { PLAIN: { value: 'mark-plain' }, SEALED: { secret: { n: 'mark-n', c: 'mark-c' } } }, build_env: { BUILD: { value: 'mark-build' } } };
  await pg`UPDATE apps SET previews = ${pg.json(kept)} WHERE id = ${a.id}`;
  const said: string[] = [], answers: string[] = [];
  (await import('./accessChange')).installAccessChangeWake({ onDbWake: () => () => {}, publishDbWake: (channel, m) => { said.push(`${channel} ${JSON.stringify(m)}`); } });
  const printed = (['log', 'warn', 'error'] as const).map((k) => spyOn(console, k).mockImplementation((...args: unknown[]) => { said.push(Bun.inspect(args, { depth: 9 })); }));
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await rig.call(method, path, body);
    expect(r.status).toBeLessThan(300);
    answers.push(JSON.stringify(r.body));
    if (r.body.deployment) await rig.ended(r.body.deployment.id);
    await rig.settled(a.id);
    return r;
  };
  try {
    for (const [method, path, body] of CHANGES) await call(method, `/${a.id}${path}`, body);
    for (const path of looks(a.d)) await call('GET', `/${a.id}${path}`);
    for (const path of ['/', '/deployments']) await call('GET', path);
    await call('POST', `/${a.id}/exec`, { cmd: ['true'] });
    await monitorPass();
    expect((await rig.app(a.id)).previews).toEqual(kept);
    await call('DELETE', `/${a.id}`);
  } finally { for (const p of printed) p.mockRestore(); }
  await (await import('../audit')).flushAudit();
  const audited = await pg`SELECT action, e::text AS all FROM audit_events e WHERE org_id = ${rig.org} AND resource_id = ${a.id}`;
  expect(audited.map((e) => e.action)).toContain('app.update');
  expect(said.some((s) => s.startsWith('pt_app_route'))).toBe(true);
  const sent = await pg`SELECT payload::text AS all FROM host_commands WHERE host_id = ${rig.host} UNION ALL SELECT d::text FROM app_deployments d WHERE app_id = ${a.id}`;
  for (const text of [...answers, ...said, ...audited.map((e) => e.all), ...sent.map((s) => s.all)]) expect(text).not.toContain('mark-');
});
