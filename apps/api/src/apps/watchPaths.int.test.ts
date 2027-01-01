// A push that touches none of an app's watch paths: over the repository's own webhook and its signature, the routes, the
// queue and a real Postgres (testRig.ts says what stands in for a host). What a push has to say: watchPaths.test.ts.
// Run: bun test src/apps/watchPaths.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg), hooks = new Hono<any>();
const SOURCE = { kind: 'git', repo: 'https://github.com/acme/mono' };
const [A, B, C, D, E] = ['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(40)) as [string, string, string, string, string];
let head = A, branch: { mockRestore(): void } | undefined;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  branch = spyOn(await import('./git'), 'resolveCommit').mockImplementation(async () => ({ sha: head, branch: 'main', message: `commit ${head[0]}`, author: 'ada' }));
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  hooks.post('/:id', (await import('../api/apps')).handleGitPush);
});
afterAll(async () => { branch?.mockRestore(); if (DB_READY) await rig.down(); await pg.end(); });

const app = async (extra: object = {}) => {
  head = A;
  const r = (await rig.call('POST', '/', { slug: rig.slug(), port: 3000, source: SOURCE, ...extra })).body;
  await rig.ended(r.deployment.id);
  return r.id as string;
};
/** What a push of one commit with these files is answered, when the branch is at it. */
async function push(id: string, before: string, after: string, files: string[], over: object = {}): Promise<any> {
  head = after;
  const { secret } = (await rig.call('GET', `/${id}`)).body.git_webhook;
  const raw = JSON.stringify({ ref: 'refs/heads/main', before, after, forced: false, repository: { id: 1, default_branch: 'main' }, commits: [{ id: after, added: [], removed: [], modified: files }], ...over });
  const r: any = await (await hooks.request(`/${id}`, { method: 'POST', body: raw, headers: { 'x-github-event': 'push', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` } })).json();
  if (r.deployment) await rig.ended(r.deployment.id);
  return r.deploying ?? r.ignored;
}
const view = async (id: string) => (await rig.call('GET', `/${id}`)).body;
const releases = async (id: string) => (await view(id)).deployments.map((d: any) => d.commit.sha[0]).reverse().join('');
const LEFT = (sha: string) => `commit ${sha.slice(0, 7)} changes nothing in the paths that this app watches`;

dbTest('makes no release and is shown as the last push that was left out; one that touches a path deploys', async () => {
  const id = await app({ watch_paths: ['/apps/web/', 'go.mod'] });
  expect([(await view(id)).watch_paths, (await view(id)).skipped_push]).toEqual([['apps/web', 'go.mod'], null]);
  expect(await push(id, A, B, ['docs/a.md', 'apps/api/x.ts'])).toBe(LEFT(B));
  expect((await view(id)).skipped_push).toEqual({ sha: B, message: 'commit b', author: 'ada', files: 2, at: expect.any(String) });
  expect(await push(id, B, C, ['docs/b.md'])).toBe(LEFT(C));
  expect([await releases(id), (await view(id)).skipped_push.sha]).toEqual(['a', C]);
  expect(await push(id, C, D, ['docs/b.md', 'apps/web/page.tsx'])).toBe(true);
  expect([await releases(id), (await view(id)).skipped_push]).toEqual(['ad', null]);
});

dbTest('any doubt deploys: a push that was missed, a forced one, paths that changed since, a release that failed', async () => {
  const id = await app({ watch_paths: ['apps/web'] });
  expect(await push(id, B, C, ['docs/a.md'])).toBe(true);
  expect(await push(id, C, D, ['docs/a.md'], { forced: true })).toBe(true);
  expect(await push(id, D, E, ['docs/a.md'])).toBe(LEFT(E));
  // Nothing is built for the edit, and what was left out by the old paths is not taken as looked at.
  const edit = await rig.call('PATCH', `/${id}`, { watch_paths: ['docs'] });
  expect([edit.body.redeploy_queued, edit.body.watch_paths]).toEqual([false, ['docs']]);
  expect(await push(id, E, B, ['apps/web/x'])).toBe(true);
  expect(await releases(id)).toBe('acdb');
  await pg`UPDATE app_deployments SET status = 'failed' WHERE app_id = ${id} AND seq = 4`;
  expect(await push(id, B, C, ['apps/web/x'])).toBe(true);
});

dbTest('none named, every push deploys; they are for an app from a repository', async () => {
  const id = await app();
  expect([(await view(id)).watch_paths, await push(id, A, B, ['docs/a.md'])]).toEqual([[], true]);
  expect((await rig.call('PATCH', `/${id}`, { watch_paths: ['docs'] })).status).toBe(200);
  expect((await rig.call('PATCH', `/${id}`, { watch_paths: [] })).body.watch_paths).toEqual([]);
  expect(await push(id, B, C, ['README.md'])).toBe(true);
  const image = { slug: rig.slug(), port: 80, source: { kind: 'image', image: 'web:1' } };
  expect((await rig.call('POST', '/', { ...image, watch_paths: ['a'] })).status).toBe(400);
  const { id: other } = (await rig.call('POST', '/', image)).body;
  expect((await rig.call('PATCH', `/${other}`, { watch_paths: ['a'] })).status).toBe(400);
  expect((await rig.call('PATCH', `/${id}`, { watch_paths: ['*.ts'] })).status).toBe(400);
});
