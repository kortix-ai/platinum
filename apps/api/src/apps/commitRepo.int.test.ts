// Which repository a release's commit is in, by GitHub's own number of it: the
// address can be given to another repository, the number cannot. Real: the
// routes, the webhooks and their signatures, the queue and the worker. Stood in
// for: github.com (below, at fetch) and the host (testRig.ts).
import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, spyOn } from 'bun:test';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg);
const INSTALLATION = 71_204_120, SECRET = 'commit-repo', BY_APP = `gc_app_${process.pid}`, BY_TOKEN = `gc_pat_${process.pid}`;
const SOURCE = { kind: 'git' as const, repo: 'https://github.com/acme/web', connection_id: BY_APP };
const [ONE, TWO, THREE, FOUR, FIVE, SIX] = ['1', '2', '3', '4', '5', '6'].map((c) => c.repeat(40)) as [string, string, string, string, string, string];

const emitter = { ...await import('../webhookEmitter') };
mock.module('../webhookEmitter', () => ({ ...emitter, assertDeliverableUrl: async (u: string) => [new URL(u).hostname] })); // no DNS

// ── github.com ─────────────────────────────────────────────────────────────
type Repo = { id: number; commits: string[] };
/** The repository that acme/web is the address of, its branch at its last commit, and every one by its number. */
let web: Repo = { id: 1, commits: [ONE] };
/** The name it was given since, if any: from acme/web GitHub then leads there. */
let renamed = '';
const numbered = new Map<number, Repo>();
const pass = (to: Repo) => { web = to; numbered.set(to.id, to); };
/** What its API was asked of repositories, and what it answers instead, by path. */
const asked: string[] = [], instead = new Map<string, (signal: AbortSignal) => Response | Promise<Response>>();
const no = (status: number) => Response.json({ message: 'no' }, { status });
const hangs = (signal: AbortSignal) => new Promise<Response>((_, stop) => signal.addEventListener('abort', () => stop(signal.reason)));
const line = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s;
function github(u: URL, init: RequestInit): Response | Promise<Response> {
  const p = u.pathname;
  if (u.hostname === 'github.com') {
    if (renamed && p.startsWith('/acme/web/')) return new Response(null, { status: 301, headers: { location: `/${renamed}${p.slice('/acme/web'.length)}${u.search}` } });
    const at = web.commits.at(-1);
    return new Response(`${line('# service=git-upload-pack\n')}0000${line(`${at} HEAD\0symref=HEAD:refs/heads/main\n`)}${line(`${at} refs/heads/main\n`)}0000`);
  }
  if (p.endsWith('/access_tokens')) return Response.json({ token: 't', expires_at: new Date(Date.now() + 3600_000).toISOString() });
  asked.push(p);
  const other = instead.get(p);
  if (other) return other(init.signal!);
  if (p === '/repos/acme/web') return Response.json({ id: web.id });
  const [, id, sha] = /^\/(?:repos\/acme\/web|repositories\/(\d+))\/commits\/(\d{40})$/.exec(p) ?? [];
  if (!sha || !(id ? numbered.get(Number(id)) : web)?.commits.includes(sha)) return no(422);
  return Response.json({ sha, commit: { message: `commit ${sha[0]}` }, author: { login: 'ada' } });
}
const real = globalThis.fetch;
const spy = spyOn(globalThis, 'fetch').mockImplementation((async (to: any, init: any) => {
  const u = new URL(to?.url ?? String(to));
  return ['github.com', 'api.github.com'].includes(u.hostname) ? github(u, init) : real(to, init);
}) as any);
const COMMIT = (sha: string, id = 1) => `/repositories/${id}/commits/${sha}`;

// ── the webhooks ───────────────────────────────────────────────────────────
const hooks = new Hono<any>();
const push = (before: string, after: string, over: object = {}) => ({
  ref: 'refs/heads/main', before, after, repository: { id: web.id, full_name: 'acme/web', default_branch: 'main' }, installation: { id: INSTALLATION },
  commits: [], head_commit: { message: 'as pushed', author: { username: 'ada' } }, ...over,
});
async function deliver(path: string, secret: string, payload: object): Promise<any> {
  const raw = JSON.stringify(payload);
  const r = await hooks.request(path, { method: 'POST', body: raw, headers: { 'x-github-event': 'push', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` } });
  return r.json();
}
/** The commit of the release a push made: signed by GitHub for the App, or with the app's own secret. */
const byApp = async (a: { id: string }, payload: object) => (await rig.ended((await deliver('/app', SECRET, payload)).apps.find((x: any) => x.app === a.id).deployment.id)).commit;
const byHook = async (a: { id: string }, payload: object) => {
  const { secret } = (await rig.call('GET', `/${a.id}`)).body.git_webhook;
  asked.length = 0; // Reading an app asks what its connection allows.
  return (await rig.ended((await deliver(`/own/${a.id}`, secret, payload)).deployment.id)).commit;
};
const byHand = async (a: { id: string }) => rig.ended((await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id);
const gone = async (a: { id: string }) => { await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id); };
const at = (repositoryId: number) => ({ repositoryId, installationId: INSTALLATION });

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  const { K, __setConfigValueForTest: set } = await import('../config');
  set(K.GITHUB_APP_ID, '4243'); set(K.GITHUB_WEBHOOK_SECRET, SECRET);
  set(K.GITHUB_APP_PRIVATE_KEY, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const { encryptJson } = await import('../secrets');
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${BY_APP}, ${rig.org}, 'github', 'github_app_installation', ${INSTALLATION})`;
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, token_enc) VALUES (${BY_TOKEN}, ${rig.org}, 'github', 'pat', ${pg.json(encryptJson({ pat: 't' }) as any)})`;
  const { handleGitPush, handleGithubAppWebhook } = await import('../api/apps');
  hooks.post('/app', handleGithubAppWebhook).post('/own/:id', handleGitPush);
});
beforeEach(() => { numbered.clear(); pass({ id: 1, commits: [ONE] }); renamed = ''; instead.clear(); asked.length = 0; });
afterAll(async () => {
  spy.mockRestore();
  if (DB_READY) { await pg`DELETE FROM git_connections WHERE org_id = ${rig.org}`; await rig.down(); }
  await pg.end();
});

dbTest('a push that GitHub signed for the App names its repository; for anything else GitHub is asked', async () => {
  const a = await rig.create('unused', 'who', { source: SOURCE });
  expect([(await rig.ended(a.d)).commit, asked]).toEqual([{ sha: ONE, branch: 'main', message: 'commit 1', author: 'ada', repo: at(1) }, ['/repos/acme/web', COMMIT(ONE)]]);

  asked.length = 0; web.commits.push(TWO);
  expect([await byApp(a, push(ONE, TWO)), asked]).toEqual([{ sha: TWO, branch: 'main', message: 'as pushed', author: 'ada', repo: at(1) }, []]);

  // Whoever may edit the app can sign for its own webhook: the message is taken from it, and the repository is not.
  web.commits.push(THREE);
  const own = push(TWO, THREE, { repository: { id: 999, full_name: 'acme/web', default_branch: 'main' }, installation: { id: 999 } });
  expect([await byHook(a, own), asked]).toEqual([{ sha: THREE, branch: 'main', message: 'as pushed', author: 'ada', repo: at(1) }, ['/repos/acme/web', COMMIT(THREE)]]);

  // The branch is past what was pushed: that is another commit, which the push says nothing of.
  asked.length = 0; web.commits.push(FOUR, FIVE);
  expect([await byApp(a, push(THREE, FOUR)), asked]).toEqual([{ sha: FIVE, branch: 'main', message: 'commit 5', author: 'ada', repo: at(1) }, ['/repos/acme/web', COMMIT(FIVE)]]);
  await gone(a);
});

dbTest('an address given to another repository: each release keeps the number of the one it was made from', async () => {
  const a = await rig.create('unused', 'passed', { source: SOURCE });
  await rig.ended(a.d);
  pass({ id: 2, commits: [TWO] });
  expect((await byHand(a)).commit.repo).toEqual(at(2));
  expect((await rig.release(a.d)).commit.repo).toEqual(at(1));
  // It passes on between two questions: the next one has the address, and has not got the commit.
  instead.set('/repos/acme/web', () => Response.json({ id: 3 }));
  expect((await byHand(a)).commit).toEqual({ sha: TWO, branch: 'main', message: null, author: null });
  await gone(a);
});

dbTest('a push to a renamed repository deploys what is built from its old address, until another one has that', async () => {
  /** What becomes of a push to acme/site, the repository of that number. */
  const site = async (before: string, after: string, id: number | null = 1) =>
    (await deliver('/app', SECRET, push(before, after, { repository: { id, full_name: 'acme/site', default_branch: 'main' } }))).apps;
  const made = async (apps: any[]) => { expect(apps.map((x) => [x.app, x.deploying])).toEqual([[a.id, true]]); return (await rig.ended(apps[0].deployment.id)).commit; };
  const a = await rig.create('unused', 'renamed', { source: SOURCE });
  await rig.ended(a.d);
  renamed = 'acme/site'; web.commits.push(TWO);
  expect(await made(await site(ONE, TWO))).toEqual({ sha: TWO, branch: 'main', message: 'as pushed', author: 'ada', repo: at(1) });

  // Which repository a release is of may be missing: the one before it says so.
  instead.set('/repos/acme/web', () => no(503)); web.commits.push(THREE, FOUR);
  expect(await made(await site(TWO, THREE))).toEqual({ sha: FOUR, branch: 'main', message: 'commit 4', author: 'ada' });
  instead.clear(); web.commits.push(FIVE);
  expect([await site(FOUR, FIVE, 2), await site(FOUR, FIVE, null)]).toEqual([[], []]);
  expect((await made(await site(FOUR, FIVE))).repo).toEqual(at(1));

  // acme/web is made again, and is another repository: its pushes are the app's now, and those to acme/site are not.
  const first = web;
  renamed = ''; pass({ id: 2, commits: [ONE] }); first.commits.push(SIX);
  const b = await rig.create('unused', 'second', { source: SOURCE });
  await rig.ended(b.d);
  expect(await site(FIVE, SIX)).toEqual([{ app: a.id, status: 200, ok: true, ignored: 'the app is built from something else now' }]);
  expect((await byApp(a, push(SIX, ONE))).repo).toEqual(at(2));
  expect(await site(FIVE, SIX)).toEqual([]);

  // Nor does a number count that an app had from an address it is no longer built from.
  await rig.ended((await rig.call('PATCH', `/${a.id}`, { source: { ...SOURCE, repo: 'https://github.com/acme/api' } })).body.deployment.id);
  expect((await site(FIVE, SIX, 2)).map((x: any) => x.app)).toEqual([b.id]);
  await Promise.all([gone(a), gone(b)]);
});

dbTest('what GitHub does not say is left out, and the deploy goes on', async () => {
  const { resolveCommit } = await import('./git'), { PUSH } = await import('../api/apps'), was = { ...PUSH };
  const named = { message: 'commit 1', author: 'ada' }, nothing = { message: null, author: null };
  for (const [what, path, answer, says] of [
    ['no such address', '/repos/acme/web', () => no(404), named], ['an address that fails', '/repos/acme/web', () => no(503), named],
    ['an address cut off', '/repos/acme/web', () => new Response('{"id":'), named], ['an address without a number', '/repos/acme/web', () => Response.json({}), named],
    ['a commit that fails', COMMIT(ONE), () => no(503), nothing], ['a commit cut off', COMMIT(ONE), () => new Response('{"sha":"11'), nothing],
    ['another commit', COMMIT(ONE), () => Response.json({ sha: TWO, commit: { message: 'commit 1' }, author: { login: 'ada' } }), named],
  ] as const) {
    instead.clear(); instead.set(path, answer);
    expect([what, await resolveCommit(rig.org, SOURCE)]).toEqual([what, { sha: ONE, branch: 'main', ...says }]);
  }

  // It hangs, at either question: a push is deployed in the time it has all the same, and still says what it said.
  instead.clear();
  const a = await rig.create('unused', 'slow', { source: SOURCE });
  await rig.ended(a.d);
  try {
    PUSH.answerMs = 1_500;
    for (const [before, after, path] of [[ONE, TWO, '/repos/acme/web'], [TWO, THREE, COMMIT(THREE)]] as const) {
      web.commits.push(after); instead.clear(); instead.set(path, hangs);
      expect(await byHook(a, push(before, after))).toEqual({ sha: after, branch: 'main', message: 'as pushed', author: 'ada' });
    }
  } finally { Object.assign(PUSH, was); }
  await gone(a);
});

dbTest('with a token of one\'s own, or none, there is no number, and GitHub is asked no more than before', async () => {
  const { resolveCommit } = await import('./git'), { encrypt } = await import('../secrets');
  const plain = { kind: 'git' as const, repo: SOURCE.repo }, byName = [`/repos/acme/web/commits/${ONE}`];
  for (const [source, asks] of [[{ ...plain, connection_id: BY_TOKEN }, byName], [{ ...plain, token_enc: encrypt('t') }, byName], [plain, []]] as const) {
    asked.length = 0;
    expect([(await resolveCommit(rig.org, source))!.repo, asked]).toEqual([undefined, [...asks]]);
    // Nor does a push then need it.
    const known = { sha: ONE, branch: 'main', message: 'as pushed', author: 'ada' };
    asked.length = 0;
    expect([await resolveCommit(rig.org, source, known), asked]).toEqual([known, []]);
  }
});

dbTest('a changed variable, a rollback and a recovery keep it; the API does not show it, and no build depends on it', async () => {
  const { rebuild } = await import('./deploys');
  const a = await rig.create('unused', 'kept', { source: SOURCE }), one = await rig.ended(a.d);
  asked.length = 0;
  const edited = await rig.ended((await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'kept2' } } })).body.deployment.id);
  const back = await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id);
  const [live] = await (await import('../db/client')).db.query.appDeployments.findMany({ where: (d, { eq }) => eq(d.id, back.id) });
  const again = await rig.ended((await rebuild(a.id, live!, null))!.id);
  expect([edited, back, again].map((d) => d.commit)).toEqual([one.commit, one.commit, one.commit]);
  expect([one.commit.repo, asked]).toEqual([at(1), []]);

  // GitHub does not say it this time. It is the same commit, so it is the same to build.
  instead.set('/repos/acme/web', () => no(503));
  const silent = await byHand(a);
  expect([silent.commit.repo, silent.build_key]).toEqual([undefined, one.build_key]);

  for (const path of [`/${a.id}`, `/${a.id}/deployments`, `/${a.id}/deployments/${one.id}`, '/deployments']) {
    const said = JSON.stringify((await rig.call('GET', path)).body);
    expect([path, said.includes(`"commit":{"sha":"${ONE}","author":"ada","branch":"main","message":"commit 1"}`), said.includes('repositoryId')]).toEqual([path, true, false]);
  }
  await gone(a);
});
