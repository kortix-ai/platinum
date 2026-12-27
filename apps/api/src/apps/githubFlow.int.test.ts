// From "Connect GitHub" to a push that is live, as one flow: the install, what
// it gives access to, an app from a private repository, a push to its branch,
// the release that push makes, and the same push again.
//
// Real: the routes, the signatures, the App's JWT, git's ref advertisement, the
// queue, the worker and the proxy. Stood in for: github.com (below, at fetch:
// it refuses a JWT it cannot verify, a used code and a repository that was not
// granted), the browser's session, and the host (testRig.ts). So it does not
// prove a build, and nothing about github.com itself: verify/apps_github_live.py
// does, against a real App.
import { afterAll, beforeAll, expect, mock, setDefaultTimeout, spyOn } from 'bun:test';
import { createHmac, createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { fakeInstallationToken } from '../test/gitToken';
import { DB_READY, dbTest, intPg } from '../test/integration';
import type { RepoAccess } from './github';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg);
const USER = 'usr_github_flow', INSTALLATION = 71_204_118, SECRET = randomBytes(16).toString('hex');
const APP = { id: '4242', slug: 'platinum-test', client: 'Iv1.flow', clientSecret: randomBytes(8).toString('hex') };
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });

const emitter = { ...await import('../webhookEmitter') };
mock.module('../webhookEmitter', () => ({ ...emitter, assertDeliverableUrl: async (u: string) => [new URL(u).hostname] })); // no DNS
const auth = { ...await import('../auth') };
mock.module('../auth', () => ({ ...auth, authenticateRequest: async () => ({ userId: USER, orgId: rig.org, role: 'org', apiKeyId: null }) }));

const dir = mkdtempSync(join(tmpdir(), 'apps-flow-'));
const git = (...args: string[]): string => {
  const r = Bun.spawnSync(['git', '-C', dir, '-c', 'user.name=ada', '-c', 'user.email=a@t', ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const commit = (text: string) => { git('commit', '-q', '--allow-empty', '-m', text); return git('rev-parse', 'HEAD'); };

// ── github.com ─────────────────────────────────────────────────────────────
const GRANTED = 'acme/web', codes = new Set<string>(), userTokens = new Set<string>(), tokens = new Set<string>();
const WEB = { id: 7, full_name: GRANTED, private: true, default_branch: 'main', clone_url: `https://github.com/${GRANTED}.git` };
/** The installation tokens it gave out. */
const minted: string[] = [];
/** Its git server answers 503. */
let down = false;
/** The App's own settings on GitHub, what the account accepted of what it asks for, which questions get no whole answer, and what no answer has. */
const PERMISSIONS: Record<string, string> = { contents: 'read', metadata: 'read', statuses: 'write', pull_requests: 'write' };
const SETTINGS = `https://github.com/organizations/acme/settings/installations/${INSTALLATION}`;
const hook = { events: ['push', 'pull_request'], url: 'https://api.test/v1/apps/github/webhook', content_type: 'json', suspended: null as string | null,
  asks: PERMISSIONS, given: PERMISSIONS, silent: {} as Record<string, 'error' | 'hangs' | 'breaks off'>, without: '' };
/** The connection is lost while an answer is on its way: all of it is promised, and only its start comes. */
const breaksOff = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
  data(s) { s.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 900\r\n\r\n{"id":${INSTALLATION},"suspended_at":null,"permissions":{"stat`); },
} });
const signedByUs = (jwt: string): boolean => {
  const [h, p, s] = jwt.split('.');
  return !!s && createVerify('RSA-SHA256').update(`${h}.${p}`).verify(keys.publicKey, s, 'base64url') && JSON.parse(Buffer.from(p!, 'base64url').toString()).iss === APP.id;
};
async function github(u: URL, init: RequestInit = {}): Promise<Response> {
  const sent = new Headers(init.headers).get('authorization') ?? '', bearer = sent.replace(/^Bearer /, ''), p = u.pathname;
  const no = (status: number) => Response.json({ message: 'no' }, { status });
  if (p === '/login/oauth/access_token') {
    const b = JSON.parse(String(init.body));
    if (b.client_id !== APP.client || b.client_secret !== APP.clientSecret || !codes.delete(b.code)) return Response.json({ error: 'bad_verification_code' });
    const t = randomBytes(8).toString('hex'); userTokens.add(t);
    return Response.json({ access_token: t });
  }
  if (p === '/user/installations') return userTokens.has(bearer) ? Response.json({ installations: [{ id: INSTALLATION }] }) : no(401);
  if (p === `/user/installations/${INSTALLATION}/repositories`) return userTokens.has(bearer) ? Response.json({ total_count: 1, repositories: [{ ...WEB, permissions: { admin: true } }] }) : no(401);
  if (p === '/app' || p === '/app/hook/config' || p.endsWith('/installation')) {
    if (!signedByUs(bearer)) return no(401);
    const silent = hook.silent[p.endsWith('/installation') ? 'installation' : p];
    if (silent === 'hangs') return new Promise<Response>((_, stop) => init.signal!.addEventListener('abort', () => stop(init.signal!.reason)));
    if (silent === 'breaks off') return real(`http://127.0.0.1:${breaksOff.port}/`, { signal: init.signal });
    if (silent) return no(502);
    const say = (a: object) => Response.json(Object.fromEntries(Object.entries(a).filter(([k]) => k !== hook.without)));
    if (p === '/app') return say({ events: hook.events, permissions: hook.asks });
    if (p === '/app/hook/config') return say({ url: hook.url, content_type: hook.content_type });
    return p === `/repos/${GRANTED}/installation` ? say({ id: INSTALLATION, suspended_at: hook.suspended, permissions: hook.given, html_url: SETTINGS }) : no(404);
  }
  if (p.startsWith(`/app/installations/${INSTALLATION}`)) {
    if (!signedByUs(bearer)) return no(401);
    if (!p.endsWith('/access_tokens')) return Response.json({ account: { login: 'acme', type: 'Organization' } });
    expect(JSON.parse(String(init.body)).permissions).toEqual({ contents: 'read', metadata: 'read' });
    const t = fakeInstallationToken(APP.id); minted.push(t); tokens.add(t);
    return Response.json({ token: t, expires_at: new Date(Date.now() + 3600_000).toISOString() });
  }
  if (p === `/${GRANTED}/info/refs` || p === `/${GRANTED}.git/info/refs`) {
    if (down) return no(503);
    if (!tokens.has(Buffer.from(sent.replace(/^Basic /, ''), 'base64').toString().replace(/^x-access-token:/, ''))) return no(401);
    const refs = Bun.spawnSync(['git', 'upload-pack', '--stateless-rpc', '--advertise-refs', dir]).stdout;
    return new Response(Buffer.concat([Buffer.from('001e# service=git-upload-pack\n0000'), refs]));
  }
  if (!tokens.has(bearer)) return no(401);
  if (p === '/user') return Response.json({ login: 'ada' });
  if (p === '/installation/repositories') return Response.json({ total_count: 1, repositories: [WEB] });
  const c = /^\/repos\/acme\/web\/commits\/([0-9a-f]{40})$/.exec(p);
  return c ? Response.json({ commit: { message: git('show', '-s', '--format=%s', c[1]!) }, author: { login: 'ada' } }) : no(404);
}
const real = globalThis.fetch;
const spy = spyOn(globalThis, 'fetch').mockImplementation(((to: any, init: any) => {
  const u = new URL(to?.url ?? String(to));
  return ['github.com', 'api.github.com'].includes(u.hostname) ? github(u, init) : real(to, init);
}) as any);

process.env.PT_PUBLIC_API_URL = 'https://api.test'; // where this control plane is
const web = new Hono<any>();
const deliver = async (payload: object, { event = 'push', secret = SECRET } = {}) => {
  const raw = JSON.stringify(payload);
  const r = await web.request('/v1/apps/github/webhook', { method: 'POST', body: raw, headers: { 'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` } });
  return { status: r.status, body: await r.json() as any };
};
/** A push as GitHub sends it to an App. */
const pushOf = (branch: string, before: string, after: string, over: object = {}) => ({
  ref: `refs/heads/${branch}`, before, after, repository: { full_name: 'Acme/web', default_branch: 'main' }, installation: { id: INSTALLATION },
  deleted: false, commits: [], head_commit: { message: git('show', '-s', '--format=%s', after), author: { username: 'ada' } }, ...over,
});

beforeAll(async () => {
  git('init', '-q', '-b', 'main'); commit('first');
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  const { K, __setConfigValueForTest: set } = await import('../config');
  set(K.GITHUB_APP_ID, APP.id); set(K.GITHUB_APP_SLUG, APP.slug); set(K.GITHUB_APP_CLIENT_ID, APP.client); set(K.GITHUB_APP_CLIENT_SECRET, APP.clientSecret);
  set(K.GITHUB_APP_PRIVATE_KEY, keys.privateKey.export({ type: 'pkcs8', format: 'pem' })); set(K.GITHUB_WEBHOOK_SECRET, SECRET);
  const { appsRoute, handleGithubAppWebhook, handleGithubCallback } = await import('../api/apps');
  // In the order of server.ts: what GitHub calls, then what is signed in.
  web.get('/v1/apps/github/callback', handleGithubCallback);
  web.post('/v1/apps/github/webhook', handleGithubAppWebhook);
  web.use('*', async (c, next) => { c.set('auth', { orgId: rig.org, role: 'org', apiKeyId: null, userId: USER }); await next(); });
  web.route('/v1/apps', appsRoute);
});
afterAll(async () => {
  spy.mockRestore(); breaksOff.stop(true);
  if (DB_READY) { await pg`DELETE FROM git_connections WHERE org_id = ${rig.org}`; await rig.down(); }
  await pg.end(); rmSync(dir, { recursive: true, force: true });
});

dbTest('connect, pick a repository, push: the pushed commit is live, once', async () => {
  // The install: GitHub sends the browser back with a code and the state it was given.
  const start = new URL(((await (await web.request('/v1/apps/github/install')).json()) as any).url);
  expect(start.origin + start.pathname).toBe(`https://github.com/apps/${APP.slug}/installations/new`);
  codes.add('c0de');
  const back = `/v1/apps/github/callback?${new URLSearchParams({ installation_id: String(INSTALLATION), setup_action: 'install', code: 'c0de', state: start.searchParams.get('state')! })}`;
  expect((await web.request(back)).status).toBe(200);
  expect((await web.request(back)).status).toBe(403); // a code works once
  const { connections, github_app } = (await rig.call('GET', '/connections')).body;
  expect([github_app.configured, connections.length, connections[0].account_login]).toEqual([true, 1, 'acme']);
  const connection_id = connections[0].id;
  expect((await rig.call('GET', `/connections/${connection_id}/repos`)).body.repos.map((r: any) => r.full_name)).toEqual([GRANTED]);

  // A repository the installation was not given is refused before anything is made.
  const other = await rig.call('POST', '/', { slug: rig.slug(), port: 80, source: { kind: 'git', repo: 'https://github.com/acme/secret', connection_id } });
  expect([other.status, other.body.code]).toEqual([400, 'repo_not_found']);

  // Two apps of one repository, on two branches.
  const first = git('rev-parse', 'main'); git('branch', 'next');
  const source = { kind: 'git', repo: `https://github.com/${GRANTED}.git`, connection_id };
  // The build prints the token it was given.
  const token = minted.at(-1)!;
  rig.builds.set('*', { log: `cloning with ${token}\nhttps://${token}@github.com/${GRANTED}\n` });
  const a = await rig.create('unused', 'main', { source }), b = await rig.create('unused', 'next', { source: { ...source, ref: 'next' } });
  expect([(await rig.ended(a.d)).commit.sha, (await rig.ended(b.d)).commit.sha]).toEqual([first, first]);
  // The minted token reached the host as GitHub gave it, and no log or command keeps it.
  const { template_id } = await rig.release(a.d);
  expect(token.length).toBeGreaterThan(512);
  expect(rig.built.get(template_id)).toMatchObject({ op: 'template.build_from_git', token });
  expect((await rig.call('GET', `/${a.id}/deployments/${a.d}/logs`)).body.text).toContain('cloning with [REDACTED]\nhttps://[REDACTED]@github.com/acme/web\n');
  const kept = await pg`SELECT (SELECT string_agg(l::text, '') FROM app_deployment_logs l WHERE l.deployment_id = ${a.d}) || (SELECT build_logs FROM templates WHERE id = ${template_id})
    || (SELECT string_agg(c::text, '') FROM host_commands c WHERE c.payload->>'templateId' = ${template_id}) AS text`;
  // Its last part is the signature: none of it is left either.
  for (const part of [token, token.slice(-64)]) expect(kept[0]!.text).not.toContain(part);

  // The App is set up to send its pushes, and the app says so, with the rest of what its connection allows.
  const said = (await rig.call('GET', `/${a.id}`)).body;
  expect([said.git_webhook.via_github_app, said.github_access]).toEqual([true, YES]);

  // The push: only the app on that branch deploys, and what its URL serves is that commit's build.
  const pushed = commit('second'), push = pushOf('main', first, pushed);
  const by = (r: any, id: string) => r.body.apps.find((x: any) => x.app === id);
  // Its git server is down: nothing is deployed unseen, and GitHub is told that the delivery failed.
  down = true;
  const lost = await deliver(push);
  down = false;
  expect([lost.status, lost.body.ok, by(lost, a.id).code, by(lost, b.id).ignored]).toEqual([500, false, 'git_unreachable', 'branch main']);
  expect(await pg`SELECT 1 FROM app_deployments WHERE app_id = ${a.id}`).toHaveLength(1);
  const r = await deliver(push);
  expect([r.status, r.body.apps.length, by(r, a.id).deploying, by(r, b.id).ignored]).toEqual([200, 2, true, 'branch main']);
  const d = await rig.ended(by(r, a.id).deployment.id);
  expect([d.status, d.trigger, d.commit]).toEqual(['live', 'push', { sha: pushed, branch: 'main', message: 'second', author: 'ada' }]);
  expect(rig.built.get(d.template_id)).toMatchObject({ op: 'template.build_from_git', commit: pushed });
  expect((await rig.app(a.id)).current_deployment_id).toBe(d.id);
  expect((await rig.visit(a.slug)).body).toBe(`sandbox ${d.sandbox_id}`);

  // Delivered again, and through a webhook somebody also added to the repository by hand.
  expect(by(await deliver(push), a.id).ignored).toBe(`commit ${pushed.slice(0, 7)} is deployed already`);
  const { handleGitPush } = await import('../api/apps');
  const raw = JSON.stringify(push), secret = (await rig.call('GET', `/${a.id}`)).body.git_webhook.secret;
  const byHand = await new Hono().post('/:id', handleGitPush).request(`/${a.id}`, { method: 'POST', body: raw, headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` } });
  expect(((await byHand.json()) as any).ignored).toContain('deployed already');

  // The check a person runs against a real GitHub App says the same of this one (verify/apps_github_live.py).
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: web.fetch });
  const check = async (...args: string[]) => {
    const p = Bun.spawn(['python3', join(import.meta.dir, '../../../../verify/apps_github_live.py'), '--api', `http://127.0.0.1:${server.port}`, '--app', a.id, ...args], { env: { ...process.env, PT_API_KEY: 'k' }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return [await p.exited, (out + err).trim().split('\n').at(-1)];
  };
  try {
    expect(await Promise.all([check('setup'), check('push', '--sha', pushed, '--quiet-s', '0'), check('push', '--sha', first, '--arrive-s', '0')])).toEqual([
      [0, expect.stringContaining('ok   the App is set up to send its pushes here')], [0, 'ok   one push, one deployment'], [1, `FAIL no deployment of ${first.slice(0, 7)} by a push after 0 s`],
    ]);
  } finally { server.stop(true); }

  // Not theirs: another repository, another installation, a branch nobody follows, a deleted branch.
  expect((await deliver(pushOf('main', first, pushed, { repository: { full_name: 'acme/other' } }))).body).toEqual({ ok: true, apps: [] });
  expect((await deliver(pushOf('main', first, pushed, { installation: { id: 1 } }))).body).toEqual({ ok: true, apps: [] });
  expect((await deliver(pushOf('wip', first, pushed))).body.apps.map((x: any) => x.ignored)).toEqual(['branch wip', 'branch wip']);
  expect((await deliver(pushOf('next', first, first, { after: '0'.repeat(40), deleted: true }))).body.apps.map((x: any) => x.ignored)).toEqual(['branch next was deleted', 'branch next was deleted']);

  // A push longer than is kept in memory still says which commit.
  const third = commit('third');
  const long = await deliver(pushOf('main', pushed, third, { commits: Array.from({ length: 2048 }, () => ({ message: 'x "commits":[ '.repeat(50) })) }));
  const big = await rig.ended(by(long, a.id).deployment.id);
  expect([big.status, big.commit.sha]).toEqual(['live', third]);

  expect(await pg`SELECT 1 FROM app_deployments WHERE app_id = ${a.id}`).toHaveLength(3);
  expect(await pg`SELECT 1 FROM app_deployments WHERE app_id = ${b.id}`).toHaveLength(1);

  // Disconnected in Platinum: its pushes are nobody's.
  await rig.call('DELETE', `/connections/${connection_id}`);
  expect((await deliver(push)).body).toEqual({ ok: true, apps: [] });
  for (const x of [a, b]) { await rig.call('DELETE', `/${x.id}`); await rig.settled(x.id); }
});

dbTest('a token somebody gives, an app\'s own or a saved connection\'s, may be as long, and has a limit', async () => {
  const token = fakeInstallationToken(), over = 'x'.repeat(4097), repo = `https://github.com/${GRANTED}`;
  tokens.add(token);
  const saved = await rig.call('POST', '/connections', { token });
  expect([saved.status, saved.body.account_login]).toEqual([201, 'ada']);
  for (const source of [{ kind: 'git', repo, token }, { kind: 'git', repo, connection_id: saved.body.id }]) {
    const a = await rig.create('unused', 'own', { source }), d = await rig.ended(a.d);
    expect([d.status, rig.built.get(d.template_id).token]).toEqual(['live', token]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  }
  const refused = [await rig.call('POST', '/connections', { token: over }), await rig.call('POST', '/', { slug: rig.slug(), port: 80, source: { kind: 'git', repo, token: over } })];
  expect(refused.map((r) => [r.status, r.body.error])).toEqual([[400, 'token: a git access token has at most 4096 characters'], [400, 'source.token: a git access token has at most 4096 characters']]);
  await rig.call('DELETE', `/connections/${saved.body.id}`);
});

dbTest('a delivery GitHub did not sign, or that says too little, starts nothing', async () => {
  const sha = git('rev-parse', 'main');
  expect((await deliver(pushOf('main', sha, sha), { secret: 'guessed' })).status).toBe(401);
  expect((await deliver({ zen: 'x' }, { event: 'ping' })).body).toEqual({ ok: true, pong: true });
  expect((await deliver({ action: 'created' }, { event: 'installation' })).body).toEqual({ ok: true, ignored: 'installation' });
  expect((await deliver({ ref: 'refs/heads/main' })).status).toBe(400);
  const { K, __setConfigValueForTest: set } = await import('../config');
  set(K.GITHUB_WEBHOOK_SECRET, '');
  try { expect((await deliver(pushOf('main', sha, sha), { secret: '' })).status).toBe(503); } finally { set(K.GITHUB_WEBHOOK_SECRET, SECRET); }
});

const YES: RepoAccess = { pushes: 'yes', commit_statuses: 'yes', pull_requests: 'yes', approve_url: null };
const NO: RepoAccess = { pushes: 'no', commit_statuses: 'no', pull_requests: 'no', approve_url: null };
const UNKNOWN: RepoAccess = { pushes: 'unknown', commit_statuses: 'unknown', pull_requests: 'unknown', approve_url: null };
const installed = { kind: 'github_app_installation', installationId: INSTALLATION } as const;
let asked = 0;
/** What a connection is said to allow under these settings, in an App of its own so that no earlier answer is reused. */
async function says(change: Partial<typeof hook> = {}, conn: any = installed, repo = GRANTED) {
  const { K, __setConfigValueForTest: set } = await import('../config');
  const was = { ...hook }, id = APP.id;
  Object.assign(hook, change); APP.id = String(5000 + asked++); set(K.GITHUB_APP_ID, APP.id);
  try { return await (await import('./github')).repoAccess(conn, repo); }
  finally { Object.assign(hook, was); APP.id = id; set(K.GITHUB_APP_ID, id); }
}

dbTest('the App is said to send the pushes only where it is set up to, whole', async () => {
  const { K, __setConfigValueForTest: set } = await import('../config');
  // What comes by the webhook, which writing on a commit does not need.
  const deaf: RepoAccess = { ...YES, pushes: 'no', pull_requests: 'no' };
  expect(await says()).toEqual(YES);
  expect(await says({ events: [] })).toEqual(deaf);
  expect(await says({ url: '' })).toEqual(deaf);
  // Another route, another lane, no TLS, another port, a path that only ends the same: none of them is this route.
  for (const url of ['https://api.test/v1/runners/webhook/github', 'https://api-dev.test/v1/apps/github/webhook', 'http://api.test/v1/apps/github/webhook',
    'https://api.test:8443/v1/apps/github/webhook', 'https://api.test/x/v1/apps/github/webhook', 'https://api.test/v1/apps/github/webhook/', 'https://api.test/v1/apps/github/webhook?x=1']) {
    expect([url, await says({ url })]).toEqual([url, deaf]);
  }
  expect(await says({ url: 'https://API.test:443/v1/apps/github/webhook' })).toEqual(YES); // the same address
  expect(await says({ content_type: 'form' })).toEqual(deaf); // signed, and not JSON
  for (const own of [undefined, '', 'api.test', 'https://api-dev.test']) {
    const was = process.env.PT_PUBLIC_API_URL;
    if (own === undefined) delete process.env.PT_PUBLIC_API_URL; else process.env.PT_PUBLIC_API_URL = own;
    try { expect([own, await says()]).toEqual([own, deaf]); } finally { process.env.PT_PUBLIC_API_URL = was; }
  }
  set(K.GITHUB_WEBHOOK_SECRET, '');
  try { expect(await says()).toEqual(deaf); } finally { set(K.GITHUB_WEBHOOK_SECRET, SECRET); }
  // The repository is not this connection's, or there is none that an App came with.
  expect(await says({ suspended: '2026-12-01T00:00:00Z' })).toEqual(NO);
  expect(await says({}, installed, 'acme/public-one-not-given')).toEqual(NO);
  expect(await says({}, { ...installed, installationId: 1 })).toEqual(NO);
  expect(await says({}, { kind: 'pat', installationId: null })).toEqual(NO);
  expect(await says({}, null)).toEqual(NO);
});

dbTest('a permission is said to be missing, and where to accept it when the App asks for it', async () => {
  const without = (name: string) => Object.fromEntries(Object.entries(PERMISSIONS).filter(([k]) => k !== name));
  for (const [name, field] of [['statuses', 'commit_statuses'], ['pull_requests', 'pull_requests']] as const) {
    const missing: RepoAccess = { ...YES, [field]: 'no' };
    expect([name, await says({ given: without(name) })]).toEqual([name, { ...missing, approve_url: SETTINGS }]);
    expect([name, await says({ given: { ...PERMISSIONS, [name]: 'read' } })]).toEqual([name, { ...missing, approve_url: SETTINGS }]);
    // The App does not ask for it: there is nothing to accept.
    expect([name, await says({ asks: without(name), given: without(name) })]).toEqual([name, missing]);
  }
  // May comment, and is not told of any.
  expect(await says({ events: ['push'] })).toEqual({ ...YES, pull_requests: 'no' });
});

dbTest('what GitHub does not say is unknown, and not missing', async () => {
  const noEvents: RepoAccess = { ...YES, pushes: 'unknown', pull_requests: 'unknown' };
  for (const how of ['error', 'breaks off'] as const) for (const [which, want] of [['/app', noEvents], ['/app/hook/config', noEvents], ['installation', UNKNOWN]] as const) {
    expect([how, which, await says({ silent: { [which]: how } })]).toEqual([how, which, want]);
  }
  // An answer that lacks one of the things it was asked for.
  for (const [without, want] of [['events', noEvents], ['url', noEvents], ['content_type', noEvents], ['id', UNKNOWN], ['suspended_at', UNKNOWN], ['permissions', UNKNOWN]] as const) {
    expect([without, await says({ without })]).toEqual([without, want]);
  }
  // One thing that is known to be missing is enough.
  expect(await says({ silent: { installation: 'error' }, events: ['push'] })).toEqual({ ...UNKNOWN, pull_requests: 'no' });
  // Nor does a page wait for it for long.
  const began = Date.now();
  expect(await says({ silent: { '/app': 'hangs', '/app/hook/config': 'hangs', installation: 'hangs' } })).toEqual(UNKNOWN);
  expect(Date.now() - began).toBeLessThan(5_000);
});
