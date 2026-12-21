// Credentials in a repository URL: refused when sent, and for one stored before
// that, shown and printed nowhere. Over the real routes, worker and a real
// Postgres (apps/testRig.ts). Run: bun test src/apps/repoUrl.int.test.ts
import { afterAll, beforeAll, expect, mock, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
// The guest's log tail is the one input faked here: no VM runs. null = the real call.
let guestLog: string | null = null;
const realInvm = await import('../invmAgent');
const { execInvm } = realInvm; // taken now: the module object shows the mock once there is one
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: (...a: Parameters<typeof execInvm>) =>
    guestLog === null ? execInvm(...a) : Promise.resolve({ stdout: guestLog, stderr: '', exit_code: 0 } as any),
}));

const pg = intPg(4);
const rig = new Rig(pg);
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const carrying = [
  'https://bob:pw@github.com/a/b', 'https://ghp_abc@github.com/a/b', 'https://:pw@github.com/a/b', 'https:///bob:pw@github.com/a/b',
  'https://github.com/a/b?access_token=x', 'https://github.com/a/b?private_token=x', 'https://github.com/a/b?ref=1&Token=x',
  'https://github.com/a/b?x=glpat-x', 'https://github.com/a/b#access_token=x', 'https://github.com/a/b#ghp_abc',
];

dbTest('refused on create, edit and deploy, and the answer points at token, connection_id and ref', async () => {
  const apps = async () => (await pg`SELECT count(*)::int AS n FROM apps WHERE org_id = ${rig.org}`)[0]!.n;
  const before = await apps();
  for (const repo of carrying) {
    const r = await rig.call('POST', '/', { slug: rig.slug(), port: 80, source: { kind: 'git', repo } });
    expect([r.status, r.body.code]).toEqual([400, 'bad_source']);
    for (const field of ['source.token', 'source.connection_id', 'source.ref']) expect(r.body.hint).toContain(field);
  }
  expect(await apps()).toBe(before);
  const { id } = (await rig.call('POST', '/', { slug: rig.slug(), port: 80 })).body;
  for (const repo of carrying) {
    expect((await rig.call('PATCH', `/${id}`, { source: { kind: 'git', repo } })).body.code).toBe('bad_source');
    expect((await rig.call('POST', `/${id}/deploy`, { source: { kind: 'git', repo } })).body.code).toBe('bad_source');
  }
  expect((await rig.app(id)).source).toEqual({ kind: 'image', image: '' });
  await rig.call('DELETE', `/${id}`);
});

dbTest('one stored before still builds, and what it carries is in no response, log, error or template', async () => {
  const { templatesRoute } = await import('../api/templates');
  const api = new Hono<{ Variables: { auth: any } }>();
  api.use('*', async (c, next) => { c.set('auth', { orgId: rig.org, role: 'org', apiKeyId: 'key_ro', scopes: ['templates:read'] }); await next(); });
  api.route('/', templatesRoute);
  const repo = 'https:///bob:legacy-pass@127.0.0.1:9/repo?x=legacy-pat#legacy-fragment', shown = 'https://127.0.0.1:9/repo';
  const carried = ['legacy-pass', 'legacy-pat', 'legacy-fragment'], printed = `cloning ${repo}\nwith legacy-pass, legacy-pat, legacy-fragment\n`;
  const clean = (what: unknown) => { for (const s of carried) expect(JSON.stringify(what)).not.toContain(s); };
  const { id } = (await rig.call('POST', '/', { slug: rig.slug(), port: 80 })).body;
  await pg`UPDATE apps SET source = ${pg.json({ kind: 'git', repo, ref: 'a'.repeat(40) })} WHERE id = ${id}`;

  rig.builds.set(repo, { log: printed });
  const d = await rig.ended((await rig.call('POST', `/${id}/deploy`)).body.deployment.id);
  expect(d.status).toBe('live');
  // The build is asked for what is stored.
  expect(rig.built.get(d.template_id).repo).toBe(repo);
  const [kept] = await pg`SELECT build_log FROM app_deployment_logs WHERE deployment_id = ${d.id}`;
  expect(kept!.build_log).toContain('with [REDACTED], [REDACTED], [REDACTED]\n');
  clean(kept);
  const one = (await rig.call('GET', `/${id}`)).body;
  expect(one.source).toEqual({ kind: 'git', repo: shown, ref: 'a'.repeat(40), has_token: false });
  clean([one, (await rig.call('GET', '/')).body, (await rig.call('GET', `/${id}/deployments/${d.id}`)).body, (await rig.call('GET', `/${id}/deployments/${d.id}/logs`)).body]);
  guestLog = printed;
  const live = (await rig.call('GET', `/${id}/logs`)).body.logs;
  guestLog = null;
  expect(live).toContain('with [REDACTED], [REDACTED], [REDACTED]\n');
  clean(live);

  const detail: any = await (await api.request(`/${d.template_id}`)).json(), list: any = await (await api.request('/')).json();
  expect(detail.image).toBe(`git:${shown}`);
  expect(list.find((t: any) => t.id === d.template_id).image).toBe(`git:${shown}`);
  clean([detail, list]);
  clean(await pg`SELECT metadata FROM audit_events WHERE resource_id = ${d.template_id}`);

  rig.builds.set(repo, { log: printed, fail: 'fatal: legacy-pat was refused' });
  const bad = await rig.ended((await rig.call('POST', `/${id}/deploy`)).body.deployment.id);
  expect(bad.error.message).toBe('fatal: [REDACTED] was refused');
  await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000);
});
