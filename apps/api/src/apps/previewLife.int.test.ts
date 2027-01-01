// A pull request from its opening to its end, as whole deploys: GitHub's messages, the leader's loop, the queue, the worker
// and the proxy are real (apps/testRig.ts), and GitHub is stood in for, at fetch. previewPass.int.test.ts has each thing
// that can happen to one, without a deploy.
// Run: bun test src/apps/previewLife.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { K, __setConfigValueForTest as set } from '../config';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { previewSlug } from './previewName';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg), REPO = 700, INSTALLED = 90, ADDRESS = 'https://github.com/acme/web', A = 'a'.repeat(40), B = 'b'.repeat(40);
/** What GitHub says of each pull request, and the comments that were made on them. */
const pulls = new Map<number, { sha: string; state: string }>(), comments: { n: number; body: string }[] = [], real = globalThis.fetch;
const github = spyOn(globalThis, 'fetch').mockImplementation((async (to: any, init: any) => {
  const u = new URL(String(to?.url ?? to)), n = Number(/^\/repositories\/700\/pulls\/(\d+)$/.exec(u.pathname)?.[1]), pull = pulls.get(n);
  if (u.hostname !== 'api.github.com') return real(to, init);
  if (u.pathname.endsWith('/access_tokens')) return Response.json({ token: `token-for-${JSON.parse(init.body).repository_ids}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
  const [, on, id] = /^\/repositories\/700\/issues\/(?:(\d+)\/comments|comments\/(\d+))$/.exec(u.pathname) ?? [], body = init.body && JSON.parse(init.body).body;
  if (on && init.method === 'GET') return Response.json([]);
  if (on) return Response.json({ id: comments.push({ n: Number(on), body }) }, { status: 201 });
  if (id) { comments[Number(id) - 1]!.body = body; return Response.json({ id: Number(id) }); }
  return pull ? Response.json({ number: n, state: pull.state, title: 'Faster', user: { login: 'ada' }, head: { ref: 'feature', sha: pull.sha, repo: { id: REPO } }, base: { ref: 'main', repo: { id: REPO, default_branch: 'main' } } })
    : Response.json({ message: 'Not Found' }, { status: 404 });
}) as any);
let leads = true, previewMessage: typeof import('./previews').previewMessage;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${`gc_${rig.org}`}, ${rig.org}, 'github', 'github_app_installation', ${INSTALLED})`;
  for (const k of [K.GITHUB_APP_ID, K.GITHUB_APP_SLUG, K.GITHUB_APP_CLIENT_ID, K.GITHUB_APP_CLIENT_SECRET]) set(k, 'previews');
  set(K.GITHUB_APP_PRIVATE_KEY, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  ({ previewMessage } = await import('./previews'));
  const { PASS, startPreviews } = await import('./previewPass'), { COMMENT } = await import('./previewComment');
  PASS.everyMs = COMMENT.stayMs = 60;
  startPreviews(() => leads);
});
afterEach(async () => {
  if (!DB_READY) return;
  rig.builds.clear();
  // The other test's app is of the same repository. What is left of its previews goes with it.
  for (const { id } of await pg`SELECT id FROM apps WHERE org_id = ${rig.org} AND preview_of IS NULL AND deleted_at IS NULL`) { await rig.call('DELETE', `/${id}`); await rig.settled(id); }
});
afterAll(async () => {
  leads = false;
  if (DB_READY) { await Bun.sleep(200); await pg`DELETE FROM git_connections WHERE org_id = ${rig.org}`; await rig.down(); }
  github.mockRestore();
  await pg.end();
});

/** Something is done to a pull request, and GitHub sends its message. */
async function does(n: number, action: string, sha: string): Promise<void> {
  pulls.set(n, { sha, state: action === 'closed' ? 'closed' : 'open' });
  await previewMessage('pull_request', { action, number: n, pull_request: { state: pulls.get(n)!.state, head: { repo: { id: REPO } } }, repository: { id: REPO }, installation: { id: INSTALLED } });
}
/** An app that is live, with a VM and variables of its own, and has previews on. */
async function app(): Promise<{ id: string; slug: string }> {
  const { id, slug, d } = await rig.create('web:1', 'production', { build_env: { STAGE: { value: 'production' } } });
  await rig.ended(d); await rig.settled(id);
  const source = { kind: 'git', repo: ADDRESS, connection_id: `gc_${rig.org}` };
  const on = { on_since: new Date(Date.now() - 60_000).toISOString(), on_by: null, repo: { repositoryId: REPO, installationId: INSTALLED }, address: ADDRESS, connection_id: source.connection_id, runtime_env: { RELEASE: { value: 'preview' } }, build_env: { STAGE: { value: 'preview' } } };
  await pg`UPDATE apps SET source = ${pg.json(source)}, previews = ${pg.json(on)} WHERE id = ${id}`;
  return { id, slug };
}
/** The one comment on a pull request, once it says this. */
const says = (n: number, what: string) => rig.until(`the comment to say ${what}`, async () => {
  const its = comments.filter((c) => c.n === n);
  expect(its.length).toBeLessThan(2);
  return its[0]?.body.includes(what) && its[0].body;
});
const releases = (of: string, n: number) => pg`SELECT d.* FROM app_deployments d JOIN apps p ON p.id = d.app_id WHERE p.preview_of = ${of} AND p.preview_number = ${n} ORDER BY d.created_at, d.seq`;
/** The VM that answers at an address, once it is another than `than`. */
const servedBy = (slug: string, than = '') => rig.until(`${slug} to be served`, async () => {
  const r = await rig.visit(slug), vm = r.body.replace('sandbox ', '');
  return r.status === 200 && vm !== than && vm;
});

dbTest('a pull request is served at an address of its own, follows its commits, and leaves nothing behind when it is closed', async () => {
  const web = await app(), slug = previewSlug(web, 7), url = `https://${slug}.apps.sbx.test`, before = await rig.app(web.id), its = (await rig.visit(web.slug)).body;
  expect((await rig.visit(slug)).status).toBe(404);
  await does(7, 'opened', A);
  const first = await servedBy(slug), [d] = await releases(web.id, 7), about = { PT_PREVIEW_PR: '7', PT_PREVIEW_URL: url };
  expect(d).toMatchObject({ status: 'live', trigger: 'push', commit: { sha: A, branch: 'feature', message: 'Faster', author: 'ada' } });
  // Built from its commit with a token for the one repository, and with the variables of previews.
  expect(rig.built.get(d!.template_id)).toMatchObject({ op: 'template.build_from_git', repo: ADDRESS, commit: A, token: 'token-for-700', buildEnv: { ...about, STAGE: 'preview' } });
  expect((await pg`SELECT env_vars FROM sandboxes WHERE id = ${first}`)[0]!.env_vars).toEqual({ PORT: '8080', PT_APP_URL: url, ...about, RELEASE: 'preview' });
  const listed = async () => (await rig.call('GET', `/${web.id}/previews`)).body.pull_requests.map((p: any) => [p.number, p.preview?.url, p.preview?.state, p.preview?.health, p.preview?.live_sha, p.preview?.deployment.status]);
  await rig.settled(d!.app_id);
  expect(await listed()).toEqual([[7, `${url}/`, 'running', 'healthy', A, 'live']]);
  // The pull request links it.
  const link = /\[Open\]\(https:\/\/([^.]+)\.apps\.sbx\.test\)/.exec(await says(7, '| `aaaaaaa` | Deployed | [Open]'));
  expect((await rig.visit(link![1]!)).body).toBe(`sandbox ${first}`);

  await does(7, 'synchronize', B);
  const second = await servedBy(slug, first);
  await rig.settled(d!.app_id);
  expect((await releases(web.id, 7)).map((r) => [r.app_id, r.status, r.commit.sha, r.sandbox_id])).toEqual([[d!.app_id, 'superseded', A, first], [d!.app_id, 'live', B, second]]);
  expect((await rig.vms()).map((v) => `sandbox ${v.id}`)).toEqual([its, `sandbox ${second}`]);
  await says(7, '| `bbbbbbb` | Deployed | [Open]');

  await does(7, 'closed', B);
  await rig.until('the preview to be gone', async () => (await rig.visit(slug)).status === 404);
  expect(await listed()).toEqual([]);
  await rig.settled(d!.app_id);
  await says(7, 'This pull request is closed, so it has no previews.');
  // Its app is as it was, and is all that is left.
  expect([await rig.app(web.id), (await rig.visit(web.slug)).body]).toEqual([before, its]);
  expect([(await rig.vms()).length, (await rig.templates()).length]).toEqual([1, 1]);
});

dbTest('a commit that is pushed while the one before it is built takes its place at once, and one that is closed then ends the build', async () => {
  const web = await app(), slug = previewSlug(web, 8);
  const building = (sha: string) => rig.until(`${sha[0]} to be built`, async () => (await releases(web.id, 8)).at(-1)?.commit.sha === sha && (await releases(web.id, 8)).at(-1)!.status === 'building');
  rig.builds.set(ADDRESS, { ms: 60_000 });
  await does(8, 'opened', A);
  await building(A);
  await does(8, 'synchronize', B);
  await building(B);
  expect((await releases(web.id, 8))[0]).toMatchObject({ status: 'cancelled', error: { code: 'cancelled', message: 'a newer commit was pushed' } });
  await does(8, 'closed', B);
  const [{ app_id: id }] = await releases(web.id, 8) as any;
  await rig.until('the preview to be deleted', async () => (await rig.app(id)).deleted_at);
  await rig.settled(id);
  expect((await releases(web.id, 8)).map((r) => [r.status, r.error?.message])).toEqual([['cancelled', 'a newer commit was pushed'], ['cancelled', 'the app was deleted']]);
  expect([(await rig.visit(slug)).status, (await pg`SELECT 1 FROM app_vms WHERE app_id = ${id}`).length]).toEqual([404, 0]);
});
