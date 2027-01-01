// A repository URL with a credential in it: an app refuses one, and a template
// build clones with it but keeps only the address. Over the real routes, worker
// and a real Postgres (apps/testRig.ts). Run: bun test src/apps/repoUrl.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
beforeAll(async () => { if (DB_READY) await rig.up(); });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const PLAIN = 'https://git.test/a/b';
const carrying = ['https://bob:pw-canary@git.test/a/b', 'https://pw-canary@git.test/a/b', `${PLAIN}?access_token=pw-canary`, `${PLAIN}?x=pw-canary`, `${PLAIN}#pw-canary`];
const refused = (r: { status: number; body: any }) => {
  expect([r.status, r.body.code]).toEqual([400, 'bad_source']);
  for (const field of ['source.repo', 'source.token', 'source.connection_id', 'source.ref']) expect(r.body.hint).toContain(field);
  expect(JSON.stringify(r.body)).not.toContain('pw-canary');
};

dbTest('an app refuses it on create, edit and deploy, and nothing of the request is kept', async () => {
  const count = async () => (await pg`SELECT count(*)::int AS n FROM apps WHERE org_id = ${rig.org}`)[0]!.n;
  const before = await count();
  for (const repo of carrying) refused(await rig.call('POST', '/', { slug: rig.slug(), port: 80, source: { kind: 'git', repo } }));
  expect(await count()).toBe(before);
  const { id } = (await rig.call('POST', '/', { slug: rig.slug(), port: 80 })).body;
  for (const repo of carrying) {
    refused(await rig.call('PATCH', `/${id}`, { source: { kind: 'git', repo } }));
    refused(await rig.call('POST', `/${id}/deploy`, { source: { kind: 'git', repo } }));
  }
  expect((await rig.app(id)).source).toEqual({ kind: 'image', image: '' });
  await rig.call('DELETE', `/${id}`);
});

dbTest('an app that has one all the same is refused until it is given the address, and never shows the rest', async () => {
  const { id } = (await rig.call('POST', '/', { slug: rig.slug(), port: 80 })).body;
  const ref = 'a'.repeat(40);
  for (const repo of carrying) {
    await pg`UPDATE apps SET source = ${pg.json({ kind: 'git', repo, ref })} WHERE id = ${id}`;
    const shown = (await rig.call('GET', `/${id}`)).body;
    expect(shown.source).toEqual({ kind: 'git', repo: PLAIN, ref, has_token: false });
    expect(JSON.stringify([shown, (await rig.call('GET', '/')).body])).not.toContain('pw-canary');
    refused(await rig.call('PATCH', `/${id}`, { port: 81 }));
    refused(await rig.call('POST', `/${id}/deploy`));
  }
  expect((await rig.app(id)).port).toBe(80);
  const r = await rig.call('PATCH', `/${id}`, { port: 81, source: { kind: 'git', repo: PLAIN, ref } });
  expect([r.status, r.body.port, r.body.source.repo]).toEqual([200, 81, PLAIN]);
  await rig.call('DELETE', `/${id}`);
});

dbTest('a template build clones with it; the template and the audit log keep the address', async () => {
  const { templatesRoute } = await import('../api/templates');
  const { flushAudit } = await import('../audit');
  const api = new Hono<{ Variables: { auth: any } }>();
  api.use('*', async (c, next) => { c.set('auth', { orgId: rig.org, role: 'org', apiKeyId: null, userId: undefined }); await next(); });
  api.route('/', templatesRoute);
  // One longer than the column keeps: what is left of it is still only the address.
  const long = `https://bob:${'pw-canary'.repeat(40)}@git.test/a/b`;
  for (const [i, repo] of [...carrying, long].entries()) {
    const r = await api.request('/from-git', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `repo-url-${process.pid}-${i}`, repo }) });
    expect(r.status).toBe(202);
    const { id } = await r.json() as any;
    const built = await rig.until('the build to reach the host', async () => rig.built.get(id));
    expect([built.op, built.repo]).toEqual(['template.build_from_git', repo]);
    const [row] = await pg`SELECT image FROM templates WHERE id = ${id}`;
    expect(row!.image).toBe(`git:${PLAIN}`);
    await flushAudit();
    const audit = await pg`SELECT metadata FROM audit_events WHERE resource_id = ${id} AND action = 'template.build'`;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({ source: 'git', repo: PLAIN });
    await pg`UPDATE templates SET state = 'deprecated' WHERE id = ${id}`; // the org may hold two
  }
});
