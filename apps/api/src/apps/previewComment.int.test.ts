// The comment on a pull request: what it says of the previews, that there is one, and what becomes of it when GitHub does
// not answer, when it refuses, and when somebody deletes it. Real: the rows and all that is read of them, and in the first
// test the messages and the looks. GitHub is stood in for, at fetch. previewLife.int.test.ts has one whose link is opened.
// Run: bun test src/apps/previewComment.int.test.ts
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { K, __setConfigValueForTest as set } from '../config';
import { dbGlobal } from '../db/global';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import type { AppRepo } from './github';
import { COMMENT, writeComments } from './previewComment';
import { cleanUp, pass } from './previewPass';
import { dropPullRequests, previewMessage, type NoRoom } from './previews';
import type { PullRequestApp } from './schema';

setDefaultTimeout(60_000);
const pg = intPg(4), SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, usual = { ...COMMENT };
const [A, B] = ['a', 'b'].map((x) => x.repeat(40)) as [string, string];
const ago = (ms: number) => new Date(Date.now() - ms);
let acme: string, other: string;

// ── GitHub ─────────────────────────────────────────────────────────────────
const US = { id: 4711, client_id: 'Iv23previews' };
type Comment = { id: number; body: string; performed_via_github_app: typeof US | null };
/** What it says of each pull request, and the comments on each, oldest first; both by repository and number. */
const pulls = new Map<string, { sha: string; state: string }>(), comments = new Map<string, Comment[]>();
let ids = 2 ** 32;
const put = (on: string, body: string, by: Comment['performed_via_github_app'] = US): Comment => {
  const c = { id: ++ids, body, performed_via_github_app: by };
  comments.set(on, [...comments.get(on) ?? [], c]);
  return c;
};
/** What it was asked, in order: "look 1", "make 1" or "edit 1". What it does instead of that, and once it has done it. */
let asked: string[] = [], instead: (what: string, signal: AbortSignal) => unknown = () => {}, after: (what: string) => unknown = () => {};
const no = (status: number, message = 'no', headers = {}) => Response.json({ message }, { status, headers });
const lost = () => { throw new Error('the connection was closed'); };
async function github(u: URL, { method = 'GET', body, headers, signal }: RequestInit): Promise<Response> {
  const mint = u.pathname.startsWith('/app/installations/'), sent = body ? JSON.parse(String(body)) : null;
  // A token says here what it may do.
  if (mint) return Response.json({ token: Object.entries(sent.permissions).join(), expires_at: new Date(Date.now() + HOUR).toISOString() });
  const [, repo, what, n] = /^\/repositories\/(\d+)\/(pulls|issues|issues\/comments)\/(\d+)(?:\/comments)?$/.exec(u.pathname)!;
  if (new Headers(headers).get('authorization') !== `Bearer pull_requests,${what === 'pulls' ? 'read' : 'write'}`) return no(403, 'Resource not accessible by integration');
  if (what === 'pulls') {
    const { sha, state } = pulls.get(`${repo} ${n}`)!, of = { id: Number(repo), default_branch: 'main' };
    return Response.json({ number: Number(n), state, title: 'Faster', user: { login: 'ada' }, head: { ref: 'feature', sha, repo: of }, base: { ref: 'main', repo: of } });
  }
  const on = what === 'issues' ? `${repo} ${n}` : [...comments].find(([, all]) => all.some((c) => c.id === Number(n)))?.[0], told = `${method === 'GET' ? 'look' : method === 'POST' ? 'make' : 'edit'} ${on?.split(' ')[1]}`;
  asked.push(told);
  const other = await instead(told, signal!);
  if (other instanceof Response) return other;
  if (!on) return no(404, 'Not Found');
  const all = comments.get(on) ?? [], many = Number(u.searchParams.get('per_page') ?? 30), from = many * (Number(u.searchParams.get('page') ?? 1) - 1);
  if (method === 'GET') return Response.json(all.slice(from, from + many));
  const c = method === 'POST' ? put(on, sent.body) : Object.assign(all.find((x) => x.id === Number(n))!, { body: sent.body });
  return await after(told) as Response | undefined ?? Response.json(c, { status: method === 'POST' ? 201 : 200 });
}
let warned: string[] = [];
const real = globalThis.fetch, spies = [
  spyOn(globalThis, 'fetch').mockImplementation((async (to: any, init: any) => {
    init?.signal?.throwIfAborted();
    const u = new URL(String(to?.url ?? to));
    return u.hostname === 'api.github.com' ? github(u, init) : real(to, init);
  }) as any),
  // A second between two writes: githubRepo.test.ts has that.
  spyOn(Bun, 'sleep').mockImplementation(() => new Promise((next) => { setImmediate(next); })),
  spyOn(console, 'log').mockImplementation(() => {}),
  spyOn(console, 'warn').mockImplementation((m) => { warned.push(String(m)); }),
];

// ── apps, pull requests and previews ────────────────────────────────────────
let n = 0;
/** A repository of an installation that GitHub was asked nothing about yet, and that an organization is connected to. */
async function repo(org = acme): Promise<AppRepo> {
  const r = { repositoryId: 7_000 + ++n, installationId: 73_000_000 + n };
  await connect(r, org);
  return r;
}
const connect = (r: AppRepo, org: string) => pg`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${`gc_${org}_${r.installationId}`}, ${org}, 'github', 'github_app_installation', ${r.installationId})`;
type App = { id: string; slug: string; org: string; repo: AppRepo };
async function app(r: AppRepo, name = 'web', org = acme): Promise<App> {
  const a = { id: `app_${process.pid}_${++n}`, slug: `${name}-${process.pid}-${n}`, org, repo: r }, source = { kind: 'git', repo: 'https://github.com/acme/web', connection_id: `gc_${org}_${r.installationId}` };
  const previews = { on_since: ago(HOUR).toISOString(), on_by: null, repo: r, address: source.repo, connection_id: source.connection_id, runtime_env: {}, build_env: {} };
  await pg`INSERT INTO apps ${pg({ id: a.id, org_id: org, slug: a.slug, source: pg.json(source), port: 80, previews: pg.json(previews) })}`;
  return a;
}
/** Pull request `number` as a look a minute ago has left it; what is given is written over that. */
const pull = (r: AppRepo, number: number, apps: Record<string, PullRequestApp>, over: object = {}, org = acme) => pg`INSERT INTO app_pull_requests ${pg({
  repository_id: r.repositoryId, number, org_id: org, installation_id: r.installationId, event_at: ago(MINUTE), next_at: null, apps: pg.json(apps as any),
  said: pg.json({ open: true, fork: false, base: 'main', default_branch: 'main', branch: 'feature', sha: B, title: 'More', author: 'ada' }), ...over } as any)}`;
const row = async (r: AppRepo, number = 1, org = acme) => (await pg`SELECT * FROM app_pull_requests WHERE repository_id = ${r.repositoryId} AND number = ${number} AND org_id = ${org}`)[0];
/** A preview of `of` with a release for each of these, oldest first. Its address serves the last one that is live. */
async function preview(of: App, number: number, ...releases: [sha: string, status: string, code?: string][]): Promise<string> {
  const id = `${of.id}_${number}`, live = releases.findLastIndex(([, status]) => status === 'live');
  await pg`INSERT INTO apps ${pg({ id, org_id: of.org, slug: id.replaceAll('_', '-'), source: '{}', port: 80, preview_of: of.id, preview_repository: of.repo.repositoryId, preview_number: number, current_deployment_id: live < 0 ? null : `dpl_${id}_${live}` } as any)}`;
  for (const [i, [sha, status, code]] of releases.entries()) {
    await pg`INSERT INTO app_deployments ${pg({ id: `dpl_${id}_${i}`, app_id: id, org_id: of.org, seq: i + 1, source: '{}', status, commit: pg.json({ sha }), error: code ? pg.json({ code }) : null } as any)}`;
  }
  return id;
}
/** What the deploy worker does with the release that is queued. */
async function work(status: string, code: string | null = null): Promise<void> {
  const [d] = await pg`UPDATE app_deployments SET status = ${status}, error = ${code && pg.json({ code })}, run_at = NULL WHERE status IN ('queued', 'building') AND org_id = ${acme} RETURNING id, app_id`;
  if (status === 'live') await pg`UPDATE apps SET current_deployment_id = ${d!.id} WHERE id = ${d!.app_id}`;
  if (status !== 'building') await pg`UPDATE app_deployments SET vm_retired_at = now() WHERE org_id = ${acme} AND status <> 'live'`;
}
const said = (r: AppRepo, number = 1): string[] => (comments.get(`${r.repositoryId} ${number}`) ?? []).map((c) => c.body);
/** What the table in the last comment says, by its cells: app, commit, state, preview. */
const cells = (r: AppRepo, number = 1) => said(r, number).at(-1)!.split('\n').filter((l) => l.startsWith('|')).slice(2).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));

beforeAll(async () => {
  if (!DB_READY) return;
  [acme, other] = [await makeOrg(pg), await makeOrg(pg)];
  set(K.APPS_ENABLED, true); set(K.ORG_OVERRIDES, { [acme]: { apps: true } }); set(K.GITHUB_APP_ID, String(US.id));
  set(K.GITHUB_APP_PRIVATE_KEY, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  Object.assign(process.env, { PT_PUBLIC_APP_ORIGIN: 'https://dash.test', PT_APPS_DOMAIN: 'apps.test' });
});
beforeEach(() => { asked = []; warned = []; instead = after = () => {}; Object.assign(COMMENT, { stayMs: 0, againMs: 0 }); });
afterEach(async () => {
  Object.assign(COMMENT, usual);
  if (DB_READY) for (const org of [acme, other]) for (const t of ['app_pull_requests', 'apps', 'git_connections']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${org}`;
});
afterAll(async () => {
  for (const s of spies) s.mockRestore();
  delete process.env.PT_PUBLIC_APP_ORIGIN; delete process.env.PT_APPS_DOMAIN;
  if (DB_READY) for (const org of [acme, other]) await cleanupOrg(pg, org);
  await pg.end();
});

// ── what it says ────────────────────────────────────────────────────────────

dbTest('a pull request has one comment, which says how its preview is from the first deploy until it is closed', async () => {
  const r = await repo(), web = await app(r), HEAD = '| App | Commit | State | Preview |\n| --- | --- | --- | --- |\n', steps: unknown[] = [];
  const does = async (action: string, sha: string) => {
    pulls.set(`${r.repositoryId} 1`, { sha, state: action === 'closed' ? 'closed' : 'open' });
    await previewMessage('pull_request', { action, number: 1, pull_request: { state: pulls.get(`${r.repositoryId} 1`)!.state, head: { repo: { id: r.repositoryId } } }, repository: { id: r.repositoryId }, installation: { id: r.installationId } });
    await pass();
  };
  let mark = '';
  const step = async (what: string) => {
    asked = [];
    // Once it says what is so, nothing more is asked.
    await writeComments(); await writeComments();
    const all = said(r), [body, its] = all.at(-1)!.split('\n\n');
    mark ||= its!;
    expect([all.length, its]).toEqual([1, mark]);
    // What there is of it now, by the names that this test has for it.
    const ends = Object.fromEntries((await pg`SELECT id, slug FROM apps WHERE preview_of = ${web.id}`).flatMap((p) => [[p.id, 'app_its'], [p.slug, 'its']]));
    steps.push([what, asked, body!.replace(/app_\w+|web-\w+-\d+-pr-[\w-]+/g, (x) => ends[x] ?? x).replace(/dpl_\w+/g, 'dpl_its')]);
  };
  const line = (...of: string[]) => `${HEAD}| ${web.slug} | ${of.join(' | ')} |`, its = 'https://dash.test/dashboard#apps/app_its/deployments/dpl_its', open = '[Open](https://its.apps.test)';
  await does('opened', A); await step('opened');
  await work('building'); await step('it is built');
  await work('live'); await step('it is live');
  await does('synchronize', B); await step('pushed to');
  await work('failed', 'build_failed'); await step('that does not build');
  await does('closed', B); await step('closed');
  await pg`UPDATE app_deployments SET vm_retired_at = now() WHERE org_id = ${acme}`;
  await does('reopened', B); await step('reopened');
  expect(steps).toEqual([
    ['opened', ['look 1', 'make 1'], line('`aaaaaaa`', `[Deploying](${its})`, '')],
    ['it is built', [], line('`aaaaaaa`', `[Deploying](${its})`, '')],
    ['it is live', ['edit 1'], line('`aaaaaaa`', `[Deployed](${its})`, open)],
    ['pushed to', ['edit 1'], line('`bbbbbbb`', `[Deploying](${its})`, `${open} (\`aaaaaaa\`)`)],
    ['that does not build', ['edit 1'], line('`bbbbbbb`', `[The build failed](${its})`, `${open} (\`aaaaaaa\`)`)],
    ['closed', ['edit 1'], 'This pull request is closed, so it has no previews.'],
    ['reopened', ['edit 1'], line('`bbbbbbb`', `[Deploying](${its})`, '')],
  ]);
  expect(mark).toMatch(/^<!-- platinum-previews [0-9a-f]{32} -->$/);
  expect(warned).toEqual([]);
});

dbTest('what it says while a commit waits, after a preview was deleted, and of each way that a deploy can end', async () => {
  COMMENT.atOnce = 100;
  const event_at = ago(HOUR), until = new Date(event_at.getTime() + 24 * HOUR).toISOString().slice(0, 16).replace('T', ' ');
  const turn = 'Waiting for its turn.', full = 'Waiting: there are as many previews as there can be.', day = 'Waiting: the limit of preview deploys for 24 hours is reached.', money = 'Waiting: the organization cannot deploy now.';
  const waits: Record<NoRoom | 'turn' | 'name_taken' | 'app_stopped', string> = {
    turn, old_vm: turn, at_work: turn, all_at_work: turn, app_live: full, live: full, all_live: full, made: full, all_made: full, pool: full, day_deploys: day, day_builds: day,
    name_taken: 'Waiting: another app has its name.', app_stopped: 'Waiting: the app is stopped.',
  };
  const all = { ...waits, ...Object.fromEntries(['organization_deleted', 'organization_suspended', 'usage_limit_exceeded', 'user_usage_limit_exceeded', 'insufficient_credits'].map((c) => [c, money])) };
  const link = (state: string, of: App, i = 0) => `[${state}](https://dash.test/dashboard#apps/${of.id}_1/deployments/dpl_${of.id}_1_${i})`, open = (of: App) => `[Open](https://${of.id.replaceAll('_', '-')}-1.apps.test)`;
  const ends = { build_failed: 'The build failed', release_failed: 'The release command failed', boot_failed: 'The app did not start', health_failed: 'The app did not pass its health check', quota: "The organization's limit is reached", internal: 'Something went wrong on our side' };
  type Case = [what: string, its: (of: App) => Promise<PullRequestApp>, says: (of: App) => string[]];
  const cases: Case[] = [
    // An hour ago somebody pushed. The row goes a day after that, and the pull request is not in line any more.
    ...Object.entries(all).map(([why, says]): Case => [why, async () => ({ waits: why }), () => ['`bbbbbbb`', `${says} After ${until} UTC it needs a new push.`, '']]),
    // The row of one that has a preview stays, and so does what waits.
    ['it waits to take the place of another', async (of) => ({ preview: await preview(of, 1, [A, 'live']), waits: 'at_work' }), (of) => ['`bbbbbbb`', turn, `${open(of)} (\`aaaaaaa\`)`]],
    ['a person asked for it', async (of) => ({ preview: await preview(of, 1, [A, 'failed']), waits: 'turn', asked: true }), () => ['`bbbbbbb`', turn, '']],
    ['its preview was deleted', async () => ({ held: B }), () => ['', 'Deleted. It needs a new push to come back.', '']],
    ['the preview that it names is gone', async (of) => { const id = await preview(of, 1, [B, 'live']); await pg`UPDATE apps SET deleted_at = now() WHERE id = ${id}`; return { preview: id }; }, () => ['', 'Deleted. It needs a new push to come back.', '']],
    ...['queued', 'building', 'booting', 'checking'].map((status): Case => [status, async (of) => ({ preview: await preview(of, 1, [B, status]) }), (of) => ['`bbbbbbb`', link('Deploying', of), '']]),
    ...Object.entries(ends).map(([code, says]): Case => [code, async (of) => ({ preview: await preview(of, 1, [B, 'failed', code]) }), (of) => ['`bbbbbbb`', link(says, of), '']]),
    ['cancelled by a person', async (of) => ({ preview: await preview(of, 1, [B, 'cancelled', 'cancelled']) }), (of) => ['`bbbbbbb`', link('Cancelled', of), '']],
    ['live, and the same commit failed after that', async (of) => ({ preview: await preview(of, 1, [B, 'live'], [B, 'failed', 'boot_failed']) }), (of) => ['`bbbbbbb`', link('The app did not start', of, 1), open(of)]],
  ];
  const there = await Promise.all(cases.map(async ([what, its, says]) => {
    const r = await repo(), of = await app(r);
    // One that says nothing yet is only told of what is there, or waits.
    await pull(r, 1, { [of.id]: await its(of) }, { event_at, comment: pg.json({ hash: 'before', at: event_at.toISOString() }) });
    return { what, r, of, says: says(of) };
  }));
  await writeComments();
  expect(there.map(({ what, r }) => [what, ...cells(r)])).toEqual(there.map(({ what, of, says }) => [what, [of.slug, ...says]]));

  // Of several apps a line each, by name. And where nobody said what the address of the dashboard is, no link to it.
  delete process.env.PT_PUBLIC_APP_ORIGIN;
  const r = await repo(), [web, api, docs] = [await app(r, 'web'), await app(r, 'api'), await app(r, 'docs')];
  await pull(r, 1, { [web.id]: { preview: await preview(web, 1, [B, 'live']) }, [api.id]: { waits: 'turn' }, [docs.id]: { held: A } }, { event_at });
  await writeComments();
  process.env.PT_PUBLIC_APP_ORIGIN = 'https://dash.test';
  expect(cells(r)).toEqual([[api.slug, '`bbbbbbb`', `${turn} After ${until} UTC it needs a new push.`, ''], [docs.slug, '', 'Deleted. It needs a new push to come back.', ''], [web.slug, '`bbbbbbb`', 'Deployed', open(web)]]);
  expect(warned).toEqual([]);
});

dbTest('nothing is said where there is nothing to say, or nobody to say it for', async () => {
  COMMENT.atOnce = 100;
  const before = { comment: pg.json({ id: 5, hash: 'before', at: ago(HOUR).toISOString() }) }, closed = pg.json({ open: false }), preview = { preview: 'app_there' };
  const cases: [string, (a: App) => Promise<unknown>][] = [
    ['no app has a preview of it', (a) => pull(a.repo, 1, {})],
    ['GitHub has not said a word of it', (a) => pull(a.repo, 1, { [a.id]: { waits: 'turn' } }, { said: null })],
    ['all there is of it was deleted before it had a comment', (a) => pull(a.repo, 1, { [a.id]: { held: B } })],
    ['it was closed before it had one', (a) => pull(a.repo, 1, { [a.id]: { waits: 'turn' } }, { said: closed })],
    ['it is closed, and its preview is not gone yet', (a) => pull(a.repo, 1, { [a.id]: preview }, { said: closed, ...before })],
    ['the App was taken away', (a) => pull(a.repo, 1, { [a.id]: preview }, { gone: true, ...before })],
    ['the organization removed its connection', async (a) => { await pull(a.repo, 1, { [a.id]: preview }, before); await pg`UPDATE git_connections SET deleted_at = now() WHERE installation_id = ${a.repo.installationId}`; }],
    ['only another organization is connected', async (a) => { await pull(a.repo, 1, { [a.id]: preview }, before); await pg`DELETE FROM git_connections WHERE installation_id = ${a.repo.installationId}`; await connect(a.repo, other); }],
  ];
  for (const [, make] of cases) await make(await app(await repo()));
  await writeComments();
  expect([asked, warned]).toEqual([[], []]);
});

dbTest('two organizations with previews of one pull request have a comment each', async () => {
  const r = await repo();
  await connect(r, other);
  const [ours, theirs] = [await app(r, 'ours'), await app(r, 'theirs', other)];
  await pull(r, 1, { [ours.id]: { waits: 'turn' } }); await pull(r, 1, { [theirs.id]: { waits: 'turn' } }, { event_at: ago(MINUTE - SECOND) }, other);
  await writeComments(); await writeComments();
  const [first, second] = said(r) as [string, string];
  expect([first.includes(ours.slug), first.includes(theirs.slug), second.includes(ours.slug), second.includes(theirs.slug)]).toEqual([true, false, false, true]);
  expect(first.split('\n\n')[1]).not.toBe(second.split('\n\n')[1]);
  // Who has one is not to be read in it.
  for (const org of [acme, other]) expect(first + second).not.toContain(org);
  await pg`UPDATE app_pull_requests SET apps = '{}' WHERE org_id = ${other}`;
  await writeComments();
  expect(said(r).map((b) => b.split('\n\n')[0])).toEqual([first.split('\n\n')[0]!, 'This pull request has no previews now.']);
  expect(asked).toEqual(['look 1', 'make 1', 'look 1', 'make 1', 'edit 1']);
});

// ── one, and no other ───────────────────────────────────────────────────────

dbTest('when GitHub does not say whether it made one, it is looked for, and made if it is not there', async () => {
  COMMENT.atOnce = 100;
  // Others have written a hundred there, so it is on the second page.
  const look = ['look 1', 'look 1'], [found, not] = [[...look, 'make 1', ...look, 'edit 1'], [...look, 'make 1', ...look, 'make 1']];
  const cases: [string, { instead?: typeof instead; after?: typeof after }, string[]][] = [
    ['it was made, and the answer was lost', { after: lost }, found],
    ['it was made, and the answer broke off', { after: () => new Response('{"id": 42', { status: 201 }) }, found],
    ['it was made, and GitHub failed after that', { after: () => no(502) }, found],
    ['it was not made', { instead: lost }, not],
    ['GitHub failed', { instead: () => no(503) }, not],
  ];
  const got: unknown[] = [];
  for (const [what, does] of cases) {
    const r = await repo(), web = await app(r);
    await pull(r, 1, { [web.id]: { waits: 'turn' } });
    for (let i = 0; i < 100; i++) put(`${r.repositoryId} 1`, 'Nice.', null);
    asked = []; instead = (told, signal) => (told === 'make 1' ? does.instead?.(told, signal) : undefined); after = (told) => (told === 'make 1' ? does.after?.(told) : undefined);
    await writeComments();
    instead = after = () => {};
    // Meanwhile it says something else.
    await pg`UPDATE app_pull_requests SET apps = ${pg.json({ [web.id]: { held: B } })} WHERE repository_id = ${r.repositoryId}`;
    await writeComments(); await writeComments();
    got.push([what, asked, said(r).length - 100, cells(r)[0]![2]]);
  }
  expect(got).toEqual(cases.map(([what, , says]) => [what, says, 1, 'Deleted. It needs a new push to come back.']));
  // Told once for each: that the answer broke off is no failure.
  expect(warned.length).toBe(4);
});

dbTest('one from before the row was made is taken, and never one that somebody else wrote', async () => {
  const r = await repo(), web = await app(r), on = `${r.repositoryId} 1`;
  await pull(r, 1, { [web.id]: { waits: 'turn' } });
  await writeComments();
  const [ours] = comments.get(on)!;
  // Our words in the comments of a person and of another App, and a comment of ours on something else, all before it.
  const strangers = [put(on, ours!.body, null), put(on, ours!.body, { id: 1, client_id: 'Iv23another' }), put(on, 'Hello from the same App.')], before = structuredClone(strangers);
  comments.set(on, [...strangers, ours!]);
  const again = async () => { await pg`UPDATE app_pull_requests SET comment = NULL`; await writeComments(); };
  asked = []; after = () => new Response('{"id": 4', { status: 200 });
  await pg`UPDATE app_pull_requests SET apps = ${pg.json({ [web.id]: { waits: 'live' } })}`;
  await again();
  expect([asked, comments.get(on)!.length, ours!.body.includes('as many previews')]).toEqual([['look 1', 'edit 1'], 4, true]);
  // Its number is known from then on, whatever GitHub answered.
  after = () => {};
  await pg`UPDATE app_pull_requests SET apps = ${pg.json({ [web.id]: { waits: 'day_builds' } })}`;
  await writeComments();
  expect([asked.slice(2), (await row(r))!.comment.id]).toEqual([['edit 1'], ours!.id]);
  // Ours is not there.
  comments.set(on, strangers);
  asked = [];
  await again();
  expect([asked, comments.get(on)!.length, comments.get(on)!.slice(0, 3)]).toEqual([['look 1', 'make 1'], 4, before]);
  // An App can be known here by its other name.
  set(K.GITHUB_APP_ID, US.client_id);
  asked = [];
  await again();
  set(K.GITHUB_APP_ID, String(US.id));
  expect(asked).toEqual(['look 1', 'edit 1']);
  // Half an answer is not that there is none.
  instead = (told) => (told === 'look 1' ? new Response('[{"id": 1', { status: 200 }) : undefined);
  asked = [];
  await again();
  expect([asked, comments.get(on)!.length]).toEqual([['look 1'], 4]);
  // It is looked for among the first thousand.
  instead = () => {};
  comments.delete(on); for (let i = 0; i < 1_001; i++) put(on, 'Nice.', null);
  asked = [];
  await again();
  expect(asked).toEqual([...Array(10).fill('look 1'), 'make 1']);
});

dbTest('one that somebody deleted is not made again', async () => {
  const r = await repo(), web = await app(r);
  await pull(r, 1, { [web.id]: { waits: 'turn' } });
  await writeComments();
  comments.clear(); asked = [];
  for (const says of [{ waits: 'live' }, { held: B }, { waits: 'turn' }]) {
    await pg`UPDATE app_pull_requests SET apps = ${pg.json({ [web.id]: says })}`;
    await writeComments();
  }
  expect([asked, said(r), warned]).toEqual([['edit undefined'], [], []]);
});

dbTest('of two leaders one writes it', async () => {
  const r = await repo(), web = await app(r), waiting = () => pull(r, 1, { [web.id]: { waits: 'turn' } }), theirs = { hash: '', at: new Date().toISOString() };
  /** What this one does when that happens to the row once it has seen that it is due. */
  const meanwhile = async (change: (tx: typeof pg) => PromiseLike<unknown>) => {
    asked = [];
    let ours!: Promise<void>;
    await pg.begin(async (tx) => {
      await change(tx as unknown as typeof pg);
      ours = writeComments();
      while (!(await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%app_pull_requests%'`).length) await Bun.sleep(5);
    });
    await ours;
    return [asked, (await row(r))?.comment];
  };
  await waiting();
  expect(await meanwhile((tx) => tx`UPDATE app_pull_requests SET comment = ${pg.json(theirs)}`)).toEqual([[], theirs]);
  // It wrote one after this one did, and what it knows is newer.
  await pg`UPDATE app_pull_requests SET comment = NULL`;
  instead = async (told) => { if (told === 'make 1') await pg`UPDATE app_pull_requests SET comment = ${pg.json({ ...theirs, at: 'later' })}`; };
  await writeComments();
  expect((await row(r))!.comment).toEqual({ ...theirs, at: 'later' });
  // The row can be gone by then too, or while it is written.
  await pg`UPDATE app_pull_requests SET comment = NULL`;
  instead = async (told) => { if (told === 'edit 1') await pg`DELETE FROM app_pull_requests`; };
  await writeComments();
  expect<unknown>(await row(r)).toBeUndefined();
  await waiting();
  expect(await meanwhile((tx) => tx`DELETE FROM app_pull_requests`)).toEqual([[], undefined]);
  expect(warned).toEqual([]);
});

// ── when GitHub is away, or refuses ─────────────────────────────────────────

dbTest('the last word waits until GitHub is back, for a day after the last preview went', async () => {
  const r = await repo(), web = await app(r), id = await preview(web, 1, [A, 'live']), days = 24 * HOUR;
  // Nobody has pushed for five days.
  await pull(r, 1, { [web.id]: { preview: id } }, { event_at: ago(5 * days), created_at: ago(9 * days) });
  await writeComments();
  instead = () => no(503);
  await pg`UPDATE apps SET deleted_at = now() WHERE id = ${web.id}`;
  await cleanUp();
  expect([(await row(r))!.apps, await dropPullRequests()]).toEqual([{}, 0]);
  await writeComments(); await writeComments();
  expect([cells(r).length, warned.length, await dropPullRequests()]).toEqual([1, 1, 0]);
  instead = () => {};
  await writeComments();
  expect(said(r)[0]!.split('\n\n')[0]).toBe('This pull request has no previews now.');
  // GitHub goes away again, which is told again.
  instead = () => no(503);
  await pg`UPDATE app_pull_requests SET apps = ${pg.json({ [web.id]: { held: A } })}`;
  await writeComments();
  expect(warned.length).toBe(2);
  // It is no longer of use then.
  await pg`UPDATE app_pull_requests SET comment = jsonb_set(comment, '{went}', ${JSON.stringify(ago(days + MINUTE).toISOString())}::text::jsonb)`;
  expect([await dropPullRequests(), asked]).toEqual([1, ['look 1', 'make 1', 'edit 1', 'edit 1', 'edit 1', 'edit 1']]);
});

dbTest('a comment that GitHub refuses holds nothing else up', async () => {
  const [r, mine] = [await repo(), await repo()], [web, docs] = [await app(r), await app(mine)];
  // The App may not. Its previews are made all the same.
  instead = (told) => (told.startsWith('make') ? no(403, 'Resource not accessible by integration') : undefined);
  await pull(r, 1, { [web.id]: { waits: 'turn' } }, { event_at: ago(MINUTE), gen: 1, done_gen: 0, next_at: new Date() });
  pulls.set(`${r.repositoryId} 1`, { sha: A, state: 'open' });
  await writeComments();
  await pass();
  expect([asked, (await row(r))!.apps, (await row(r))!.attempts]).toEqual([['look 1', 'make 1'], { [web.id]: { preview: expect.stringMatching(/^app_/) } }, 0]);
  // It is not asked again for ten minutes (github.ts), and is no trouble of ours.
  await writeComments();
  expect([asked.length, warned]).toEqual([2, []]);

  // GitHub will not have it: that is tried once, and again when there is something else to say.
  await pg`DELETE FROM app_pull_requests`;
  await pull(mine, 1, { [docs.id]: { waits: 'turn' } });
  asked = []; instead = (told) => (told === 'look 1' ? undefined : no(403, 'Unable to create comment because issue is locked.'));
  await writeComments(); await writeComments();
  expect([asked, warned]).toEqual([['look 1', 'make 1'], [expect.stringContaining('takes no comment: GitHub 403: Unable to create comment')]]);
  instead = () => {};
  await pg`UPDATE app_pull_requests SET apps = ${pg.json({ [docs.id]: { waits: 'live' } })}`;
  await writeComments();
  expect([asked.slice(2), said(mine).length]).toEqual([['look 1', 'make 1'], 1]);
  // The token was taken back: another one will do.
  await pg`UPDATE app_pull_requests SET apps = '{}'`;
  instead = () => no(401, 'Bad credentials');
  await writeComments();
  instead = () => {};
  await writeComments();
  expect([asked.slice(4), said(mine)[0]]).toEqual([['edit 1', 'edit 1'], expect.stringContaining('no previews now')]);

  // It cannot even be looked for: GitHub gives up on it, or the installation has not got that repository any more. Its others go on.
  for (const [i, status] of [502, 404].entries()) {
    const [lost, there] = [1, 2].map((k) => ({ ...mine, repositoryId: mine.repositoryId + 100_000 * (2 * i + k) })) as [AppRepo, AppRepo];
    await pull(lost, 1, { [(await app(lost)).id]: { waits: 'turn' } }, { event_at: ago(HOUR) });
    await writeComments();
    await pg`UPDATE app_pull_requests SET comment = NULL WHERE repository_id = ${lost.repositoryId}`;
    await pull(there, 2, { [(await app(there)).id]: { waits: 'turn' } });
    asked = []; warned = []; instead = (told) => (told === 'look 1' ? no(status) : undefined);
    await writeComments(); await writeComments(); await writeComments();
    expect([asked, warned.length]).toEqual([['look 1', 'look 2', 'make 2', ...(status === 502 ? ['look 1'] : [])], status === 502 ? 2 : 1]);
    // It can be again, and the comment that was there is found.
    instead = () => {};
    await pg`UPDATE app_pull_requests SET apps = '{}' WHERE repository_id = ${lost.repositoryId}`;
    await writeComments();
    expect(said(lost)).toEqual([expect.stringContaining('no previews now')]);
  }
});

dbTest('an installation that GitHub holds back, or does not answer, rests, and the others do not', async () => {
  // One place for all of them, and the first in line does not keep it.
  Object.assign(COMMENT, { againMs: usual.againMs, atOnce: 1 });
  for (const i of [1, 2, 3]) { const r = await repo(); await pull(r, i, { [(await app(r)).id]: { waits: 'turn' } }, { event_at: ago((9 - i) * MINUTE) }); }
  instead = (told) => (told === 'look 1' ? no(403, 'You have exceeded a secondary rate limit', { 'retry-after': '3000' }) : told === 'make 2' ? no(500) : undefined);
  for (let i = 0; i < 3; i++) await writeComments();
  await pg`UPDATE app_pull_requests SET apps = '{}'`;
  await writeComments();
  expect(asked).toEqual(['look 1', 'look 2', 'make 2', 'look 3', 'make 3', 'edit 3']);
  expect(warned).toEqual([expect.stringContaining('the comment on pull request 2 of repository')]);
});

// ── how many at once ────────────────────────────────────────────────────────

/** Wait for what comes at once, or never when something is wrong: then the test ends, and says what it waited for. */
async function until(what: string, so: () => boolean): Promise<void> {
  for (const by = Date.now() + 5 * SECOND; !so();) {
    if (Date.now() > by) throw new Error(`not after 5 seconds: ${what}. Asked so far: ${asked.join(', ') || 'nothing'}`);
    await Bun.sleep(5);
  }
}

dbTest('a comment stays as it is for 30 seconds, and one that waits is told after as long', async () => {
  Object.assign(COMMENT, usual, { atOnce: 100 });
  const late = 31 * SECOND, soon = 29 * SECOND, before = (ms: number) => ({ comment: pg.json({ hash: 'before', at: ago(ms).toISOString() }) });
  const cases: [string, boolean, (a: App) => Promise<unknown>][] = [
    ['it has a preview', true, async (a) => pull(a.repo, 1, { [a.id]: { preview: await preview(a, 1, [B, 'queued']) } }, { event_at: new Date() })],
    ['it has waited', true, (a) => pull(a.repo, 1, { [a.id]: { waits: 'turn' } }, { event_at: ago(late) })],
    ['it waits', false, (a) => pull(a.repo, 1, { [a.id]: { waits: 'turn' } }, { event_at: ago(soon) })],
    ['it was written before that', true, (a) => pull(a.repo, 1, {}, before(late))],
    ['it was written just now', false, (a) => pull(a.repo, 1, {}, before(soon))],
  ];
  const there = await Promise.all(cases.map(async ([, , make]) => { const r = await repo(); await make(await app(r)); return r; }));
  await writeComments();
  expect(cases.map(([what], i) => [what, said(there[i]!).length === 1])).toEqual(cases.map(([what, told]) => [what, told]));
});

dbTest('an installation has one written at a time: those with a preview first, then who was not told for longest', async () => {
  Object.assign(COMMENT, usual);
  const r = await repo(), web = await app(r), before = (minutes: number) => ({ comment: pg.json({ hash: 'before', at: ago(minutes * MINUTE).toISOString() }) });
  await pull(r, 1, {}, before(9)); await pull(r, 2, {}, before(99));
  await pull(r, 3, { [web.id]: { waits: 'turn' } }, { event_at: ago(2 * MINUTE) }); await pull(r, 4, { [web.id]: { waits: 'turn' } }, { event_at: ago(3 * MINUTE) });
  await pull(r, 5, { [web.id]: { preview: await preview(web, 5, [B, 'live']) } }, before(1)); await pull(r, 6, { [web.id]: { preview: await preview(web, 6, [B, 'live']) } });
  const order = async (rounds: number) => {
    const of: string[] = [];
    for (let i = 0; i < rounds; i++) { asked = []; await writeComments(); of.push(asked[0]?.split(' ')[1] ?? 'none'); }
    return of;
  };
  expect(await order(7)).toEqual(['6', '5', '4', '3', '2', '1', 'none']);
  // The same when there are more installations than can be served at once.
  COMMENT.atOnce = 1;
  const [one, two, three] = [await repo(), await repo(), await repo()], docs = await app(three);
  await pull(one, 7, {}, before(9)); await pull(two, 8, {}, before(99)); await pull(three, 9, { [docs.id]: { preview: await preview(docs, 9, [B, 'live']) } }, before(1));
  expect(await order(4)).toEqual(['9', '8', '7', 'none']);
});

/** Three that wait, each of another installation, the first for longest. */
async function three(): Promise<AppRepo[]> {
  const repos = [await repo(), await repo(), await repo()];
  for (const [i, r] of repos.entries()) await pull(r, i + 1, { [(await app(r)).id]: { waits: 'turn' } }, { event_at: ago((9 - i) * MINUTE) });
  return repos;
}

dbTest('one that GitHub keeps waiting is not asked twice, and only so many are at once', async () => {
  Object.assign(COMMENT, { atOnce: 2 });
  const repos = await three();
  let answer!: () => void, ended = 0;
  const later = new Promise<void>((ok) => { answer = ok; }), round = () => writeComments().then(() => { ended++; });
  instead = () => later;
  // Of two at one moment, one has both places. There is nothing for the other to do, nor for the one that comes next.
  const rounds = [round(), round()];
  await until('two are asked for, and one of the two rounds ends', () => asked.length >= 2 && ended === 1);
  rounds.push(round());
  await until('the next round ends while both places are taken', () => ended === 2);
  expect(asked.toSorted()).toEqual(['look 1', 'look 2']);
  answer();
  await Promise.all(rounds);
  await writeComments();
  expect([asked.length, ...repos.map((r, i) => said(r, i + 1).length)]).toEqual([6, 1, 1, 1]);
});

dbTest('a round that the database does not answer holds the others up for a while only, and does nothing when it is answered after all', async () => {
  Object.assign(COMMENT, { atOnce: 2, askMs: MINUTE });
  const repos = await three(), ask = dbGlobal.transaction.bind(dbGlobal), now = Date.now;
  let on = 0, answer!: () => void;
  const clock = spyOn(Date, 'now').mockImplementation(() => now() + on), later = new Promise<void>((ok) => { answer = ok; });
  /** What the first two rounds are told is how things are when they ask, and they are told it when the test says so. */
  const tell: (() => void)[] = [], late = async (...q: Parameters<typeof ask>) => { const is = await ask(...q); await new Promise<void>((ok) => { tell.push(ok); }); return is; };
  const db = spyOn(dbGlobal, 'transaction').mockImplementationOnce(late as typeof ask).mockImplementationOnce(late as typeof ask);
  const ends = async (which: string, round = writeComments()) => { let over = false; void round.then(() => { over = true; }); await until(`${which} ends`, () => over); };
  instead = () => later;
  try {
    const first = writeComments();
    await until('the first round asks', () => tell.length === 1);
    await ends('one within a minute');
    expect(db).toHaveBeenCalledTimes(1);
    on += MINUTE;
    const second = writeComments();
    await until('one after a minute asks as well', () => tell.length === 2);
    // The first is told now, while the second is waited for: it begins nothing, and the others still wait for the second.
    tell[0]!();
    await ends('the first', first); await ends('one while the second is waited for');
    expect([asked, db.mock.calls.length]).toEqual([[], 2]);
    on += MINUTE;
    const third = writeComments();
    await until('the third has two of them written', () => asked.length >= 2);
    // The second is told while those are written: it does not write them again, and does not give their places away.
    tell[1]!();
    await ends('the second', second); await ends('one while both places are taken');
    expect(asked.toSorted()).toEqual(['look 1', 'look 2']);
    answer();
    await third; await writeComments();
    expect([asked.length, ...repos.map((r, i) => said(r, i + 1).length)]).toEqual([6, 1, 1, 1]);
  } finally { answer(); for (const t of tell) t(); db.mockRestore(); clock.mockRestore(); }
});

dbTest('one that takes too long is given up on before another leader may write it', async () => {
  Object.assign(COMMENT, { sendMs: 100, againMs: usual.againMs });
  expect(usual.sendMs).toBeLessThan(usual.stayMs);
  for (const slow of ['look 1', 'make 1']) {
    const r = await repo(), web = await app(r);
    await pull(r, 1, { [web.id]: { waits: 'turn' } });
    instead = (told, signal) => (told === slow ? new Promise((_, stop) => { signal.addEventListener('abort', () => stop(signal.reason)); }) : undefined);
    const from = Date.now();
    await writeComments();
    expect(Date.now() - from).toBeLessThan(5_000);
    expect([asked.at(-1), (await row(r))!.comment]).toEqual([slow, { hash: '', at: expect.any(String) }]);
  }
});
