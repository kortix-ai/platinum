// What GitHub is told about a deploy, and what it shows in the end. Real: the releases in Postgres and what is read of
// them, and in the first test the routes, the queue and the worker that write them. Stood in for: GitHub (below, at
// fetch), the host (testRig.ts), and from the second test on the clock, which stands still until a test moves it.
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, setDefaultTimeout, setSystemTime, spyOn } from 'bun:test';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { encodeTime } from 'ulid';
import { db } from '../db/client';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { CommitStatuses, STATUS, startCommitStatuses } from './commitStatus';
import type { AppRepo } from './github';
import { newSteps, withSteps } from './state';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg), usual = { ...STATUS };
const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(40)) as [string, string, string, string];

const emitter = { ...await import('../webhookEmitter') };
mock.module('../webhookEmitter', () => ({ ...emitter, assertDeliverableUrl: async (u: string) => [new URL(u).hostname] })); // no DNS

// ── GitHub ─────────────────────────────────────────────────────────────────
type Status = { state: string; context: string; description: string; target_url?: string };
type Asked = { write: boolean; installation: number; repo: number; sha: string; body: Status };
/** Every status it was given, oldest first, by repository and commit. Of those with one name it shows the last. */
const given = new Map<string, Status[]>();
const give = (a: Asked, s = a.body) => { given.set(`${a.repo} ${a.sha}`, [...given.get(`${a.repo} ${a.sha}`) ?? [], s]); };
const last = (repo: number, sha: string): Status[] => [...new Map((given.get(`${repo} ${sha}`) ?? []).map((s) => [s.context, s])).values()];
const shows = (r: AppRepo, sha = A) => Object.fromEntries(last(r.repositoryId, sha).map((s) => [s.context.replace('platinum/', ''), `${s.state}: ${s.description}`]));
/** What it was asked about commits, in order: "ask a", or "a pending". And what it does instead of its answer. */
let asked: string[] = [], instead: (a: Asked) => Response | void | Promise<Response | void> = () => {}, noToken: (installation: number) => Response | void = () => {};
let tokens = 0, warned: string[] = [];
const no = (status: number, message = 'no', headers = {}) => Response.json({ message }, { status, headers });
/** The one repository that has an address, and its last commit. */
const WEB = 1, INSTALLED = 72_404_120, SOURCE = { kind: 'git' as const, repo: 'https://github.com/acme/web', connection_id: `gc_status_${process.pid}` };
let head = A;
const line = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s;
async function github(u: URL, init: RequestInit): Promise<Response> {
  if (u.hostname === 'github.com') return new Response(`${line('# service=git-upload-pack\n')}0000${line(`${head} HEAD\0symref=HEAD:refs/heads/main\n`)}${line(`${head} refs/heads/main\n`)}0000`);
  const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(u.pathname);
  if (mint) { tokens++; return noToken(Number(mint[1])) ?? Response.json({ token: `t${mint[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }); }
  if (u.pathname === '/repos/acme/web') return Response.json({ id: WEB });
  const [, repo, write, read] = /^\/repositories\/(\d+)\/(?:statuses\/(\w+)|commits\/(\w+)\/status)$/.exec(u.pathname) ?? [], sha = write ?? read;
  if (!sha) return Response.json({ sha: u.pathname.split('/').at(-1), commit: { message: 'm' }, author: { login: 'ada' } });
  const a = { write: !!write, installation: Number(new Headers(init.headers).get('authorization')!.slice('Bearer t'.length)), repo: Number(repo), sha, body: write ? JSON.parse(String(init.body)) : null };
  asked.push(write ? `${sha[0]} ${a.body.state}` : `ask ${sha[0]}`);
  const other = await instead(a);
  if (other) return other;
  if (write) { give(a); return Response.json(a.body, { status: 201 }); }
  const statuses = last(a.repo, sha);
  return Response.json({ state: 'pending', statuses, total_count: statuses.length });
}
const real = globalThis.fetch;
const spies = [
  spyOn(globalThis, 'fetch').mockImplementation((async (to: any, init: any) => {
    const u = new URL(to?.url ?? String(to));
    return ['github.com', 'api.github.com'].includes(u.hostname) ? github(u, init) : real(to, init);
  }) as any),
  spyOn(console, 'warn').mockImplementation((m) => { if (/commit status/.test(m)) warned.push(m); }),
];
const lost = () => { throw new Error('the connection was closed'); };

// ── releases, as the worker writes them ────────────────────────────────────
let n = 0, stranger: string;
/** An installation nothing is known of yet, that the organization is connected to, with one repository. */
async function connect(org = rig.org): Promise<AppRepo> {
  const r = { repositoryId: 1000 + ++n, installationId: 72_500_000 + n };
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${`${SOURCE.connection_id}_${n}`}, ${org}, 'github', 'github_app_installation', ${r.installationId})`;
  return r;
}
/** A release whose connection is gone is not looked at: that ends the test before. */
const disconnect = () => pg`DELETE FROM git_connections WHERE org_id IN ${pg([rig.org, stranger])}`;
type App = { id: string; slug: string };
async function newApp(slug = rig.slug()): Promise<App> {
  const a = { id: `app_${encodeTime(Date.now(), 10)}${String(++n).padStart(16, '0')}`, slug };
  await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${a.id}, ${rig.org}, ${slug}, ${pg.json({ kind: 'image', image: 'x' })}, 80)`;
  return a;
}
const HOUR = 3_600_000, WENT_LIVE = withSteps(newSteps(), { build: 'done', switch: 'done' });
/** A release that began, queued `ago` ms ago. Of two, the one made later has the higher id. */
async function release(a: App, repo: AppRepo | null, status: string, o: { seq?: number; sha?: string; ago?: number; code?: string; steps?: any; restoreOf?: string; begun?: boolean } = {}): Promise<string> {
  const at = new Date(Date.now() - (o.ago ?? 0) + ++n), id = `dpl_${encodeTime(at.getTime(), 10)}${randomBytes(8).toString('hex').toUpperCase()}`;
  await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, commit, steps, error, created_at, started_at, restore_of)
    VALUES (${id}, ${a.id}, ${rig.org}, ${o.seq ?? 1}, '{}'::jsonb, ${status}, ${pg.json({ sha: o.sha ?? A, branch: 'main', message: null, author: null, ...(repo ? { repo } : {}) })},
      ${pg.json(o.steps ?? newSteps())}, ${o.code ? pg.json({ code: o.code, step: null, message: 'm', hint: null }) : null}, ${at}, ${o.begun === false ? null : new Date()}, ${o.restoreOf ?? null})`;
  return id;
}
/** What a leader before this one has told GitHub of an app. */
const told = (r: AppRepo, a: App, sha: string, state: string, description: string) => give({ write: true, installation: 0, repo: r.repositoryId, sha, body: { state, context: `platinum/${a.slug}`, description } });
const becomes = (id: string, status: string, code?: string) => pg`UPDATE app_deployments SET status = ${status}, error = ${code ? pg.json({ code }) : null} WHERE id = ${id}`;

const later = (ms: number) => { setSystemTime(new Date(Date.now() + ms)); };
/** One that has led for longer than a minute, so that what it finds is new. */
const leader = async () => { const s = new CommitStatuses(); await s.pass(); later(61_000); asked = []; return s; };
/** What a pass made it ask, `ms` after the last. */
async function pass(s: CommitStatuses, ms = 5_000): Promise<string[]> {
  later(ms); asked = [];
  await s.pass();
  return asked;
}

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  stranger = await makeOrg(pg);
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500 });
  const { K, __setConfigValueForTest: set } = await import('../config');
  for (const k of [K.GITHUB_APP_ID, K.GITHUB_APP_SLUG, K.GITHUB_APP_CLIENT_ID, K.GITHUB_APP_CLIENT_SECRET]) set(k, 'commit-status');
  set(K.GITHUB_APP_PRIVATE_KEY, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
});
beforeEach(async () => {
  await disconnect();
  given.clear(); asked = []; warned = []; tokens = 0; instead = () => {}; noToken = () => {};
  Object.assign(STATUS, usual, { paceMs: 0, installations: 100 });
});
afterEach(() => { setSystemTime(); delete process.env.PT_PUBLIC_APP_ORIGIN; });
afterAll(async () => {
  for (const s of spies) s.mockRestore();
  if (DB_READY) { await disconnect(); await cleanupOrg(pg, stranger); await rig.down(); }
  await pg.end();
});

dbTest('a commit shows how the last deploy of it did, whatever GitHub does the deploy goes on, and only the leader tells', async () => {
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${SOURCE.connection_id}, ${rig.org}, 'github', 'github_app_installation', ${INSTALLED})`;
  process.env.PT_PUBLIC_APP_ORIGIN = 'https://dash.test';
  Object.assign(STATUS, { everyMs: 40 });
  let leads = false;
  startCommitStatuses(() => leads);
  const web = { repositoryId: WEB, installationId: INSTALLED };
  const ends = (what: string, sha = A) => rig.until(`${sha[0]} to show ${what}`, async () => Object.values(shows(web, sha))[0] === what);
  try {
    // GitHub hangs, for whoever asks. The app goes live.
    let answers!: () => void;
    const hanging = new Promise<void>((done) => { answers = done; });
    instead = async () => { await hanging; };
    leads = true;
    const a = await rig.create('unused', 'one', { source: SOURCE });
    expect((await rig.ended(a.d)).status).toBe('live');
    expect(shows(web)).toEqual({});
    answers();
    await ends('success: Deployed');
    expect(last(WEB, A)).toEqual([{ state: 'success', context: `platinum/${a.slug}`, description: 'Deployed', target_url: `https://dash.test/dashboard#apps/${a.id}/deployments/${a.d}` }]);

    // The same commit with another variable, which the app does not start with, and with one it does. Then back to the first.
    rig.answers.set('two', { status: 500 });
    const edited = async (to: string): Promise<string> => (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: to } } })).body.deployment.id;
    const two = await edited('two');
    await ends('failure: The app did not pass its health check');
    expect(given.get(`${WEB} ${A}`)!.slice(-2).map((s) => [s.state, s.target_url!.endsWith(two)])).toEqual([['pending', true], ['failure', true]]);
    await rig.ended(await edited('three'));
    await ends('success: Deployed');
    asked = [];
    expect((await rig.ended((await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id)).status).toBe('live');
    await Bun.sleep(300);
    expect(asked).toEqual([]);

    // The app is deleted while its next commit is built. What was live before stays as it ended.
    head = B; rig.builds.set('*', { ms: 60_000 });
    await rig.call('POST', `/${a.id}/deploy`);
    await ends('pending: Deploying', B);
    await rig.call('DELETE', `/${a.id}`);
    await ends('error: Cancelled', B);

    // Whoever does not lead tells nobody.
    leads = false; head = C; rig.builds.clear();
    const b = await rig.create('unused', 'three', { source: SOURCE });
    await rig.ended(b.d);
    await Bun.sleep(300);
    expect(shows(web, C)).toEqual({});
    leads = true;
    await ends('success: Deployed', C);
    await rig.call('DELETE', `/${b.id}`);
    await Promise.all([rig.settled(a.id), rig.settled(b.id)]);
  } finally { leads = false; }
});

dbTest('what each way to end says, and which releases say nothing', async () => {
  const s = await leader();
  const cases: [string, string, Parameters<typeof release>[3]?][] = [
    ['pending: Deploying', 'building'], ['pending: Deploying', 'booting'], ['pending: Deploying', 'checking'],
    ['success: Deployed', 'live'], ['success: Deployed', 'superseded', { steps: WENT_LIVE }], ['error: Replaced by a newer deploy', 'superseded'],
    ['failure: The build failed', 'failed', { code: 'build_failed' }], ['failure: The release command failed', 'failed', { code: 'release_failed' }],
    ['failure: The app did not start', 'failed', { code: 'boot_failed' }], ['failure: The app did not pass its health check', 'failed', { code: 'health_failed' }],
    ["error: The organization's limit is reached", 'failed', { code: 'quota' }], ['error: Something went wrong on our side', 'failed', { code: 'internal' }],
    ['error: Something went wrong on our side', 'failed'], ['error: Cancelled', 'cancelled', { code: 'cancelled' }],
    // However long it waited: it began just now.
    ['pending: Deploying', 'building', { ago: 8.9 * HOUR }], ['success: Deployed', 'live', { ago: 11.9 * HOUR }],
    // It could end after the window has closed, and would then say that it is deploying for good.
    ['', 'building', { ago: 9.1 * HOUR }], ['', 'live', { ago: 12.1 * HOUR }],
    ['', 'queued', { begun: false }], ['', 'cancelled', { begun: false }], ['', 'live', { restoreOf: 'dpl_before' }],
  ];
  const repos: AppRepo[] = [];
  for (const [, status, o] of cases) { repos.push(await connect()); await release(await newApp(), repos.at(-1)!, status, o); }
  // No number of the repository, an installation that only another organization is connected to, and a preview.
  const other = await connect(stranger), preview = await newApp(), previewed = await connect();
  await release(await newApp(), null, 'live');
  await release(await newApp(), other, 'live');
  await pg`UPDATE apps SET preview_of = 'app_parent', preview_repository = ${previewed.repositoryId}, preview_number = 12 WHERE id = ${preview.id}`;
  await release(preview, previewed, 'live');
  await s.pass();
  expect(cases.map(([, status, o], i) => [Object.values(shows(repos[i]!))[0] ?? '', status, o])).toEqual(cases.map(([what, status, o]) => [what, status, o]));
  expect([asked.length, shows(other), shows(previewed), 'target_url' in last(repos[0]!.repositoryId, A)[0]!]).toEqual([cases.filter(([what]) => what).length, {}, {}, false]);
  // Said once.
  expect(await pass(s)).toEqual([]);
});

dbTest('the last release of the newest app speaks, in whatever order they were written', async () => {
  const s = await leader(), r = await connect(), a = await newApp(), b = await newApp();
  const third = await release(a, r, 'building', { seq: 3 });
  await release(b, r, 'live');
  expect([await pass(s), shows(r)]).toEqual([['a success', 'a pending'], { [a.slug]: 'pending: Deploying', [b.slug]: 'success: Deployed' }]);
  // Two before it that are written only now: one of the same commit, whose id is the higher, and one that waited for hours.
  await release(a, r, 'failed', { seq: 2, code: 'build_failed' });
  await release(a, r, 'cancelled', { seq: 1, sha: B, ago: 6 * HOUR });
  expect([await pass(s), shows(r, B)]).toEqual([['b error'], { [a.slug]: 'error: Cancelled' }]);
  await becomes(third, 'live');
  await pass(s);
  // Deleted, and its name is another app's now, whose first release is of the same commit.
  await pg`UPDATE apps SET deleted_at = now() WHERE id = ${a.id}`;
  expect([await pass(s), shows(r), shows(r, B)]).toEqual([[], { [a.slug]: 'success: Deployed', [b.slug]: 'success: Deployed' }, { [a.slug]: 'error: Cancelled' }]);
  await release(await newApp(a.slug), r, 'failed', { code: 'build_failed' });
  expect([await pass(s), shows(r)]).toEqual([['a failure'], { [a.slug]: 'failure: The build failed', [b.slug]: 'success: Deployed' }]);
});

dbTest('a status that GitHub did not confirm is looked for a minute later, and what arrives late is put right', async () => {
  const s = await leader(), r = await connect(), d = await release(await newApp(), r, 'building');
  let late!: Asked;
  instead = (a) => { late = a; return lost(); };
  expect([await pass(s), shows(r)]).toEqual([['a pending'], {}]);
  instead = () => {};
  await becomes(d, 'live');
  expect(await pass(s)).toEqual(['a success']);
  give(late);
  expect(await pass(s, 54_000)).toEqual([]);
  expect(await pass(s, 1_000)).toEqual(['ask a', 'a success']);
  // It was wrong once, so it is looked at once more.
  expect([await pass(s, 59_000), await pass(s, 1_000), await pass(s, 120_000)]).toEqual([[], ['ask a'], []]);
  expect(Object.values(shows(r))).toEqual(['success: Deployed']);
});

dbTest('nor is it taken for sent when GitHub answers something else, or for wrong when GitHub does not say', async () => {
  const s = await leader();
  for (const answer of [() => no(502), () => new Response('{"state":"pen'), () => Response.json({ state: 'success', context: 'another' })]) {
    const r = await connect(), d = await release(await newApp(), r, 'building');
    instead = (a) => (a.write ? answer() : undefined);
    expect(await pass(s)).toEqual(['a pending']);
    // It does not say what it shows either: not wrong, and not known. What is new is sent all the same.
    instead = (a) => (a.write ? undefined : answer());
    expect(await pass(s, 60_000)).toEqual(['ask a']);
    await becomes(d, 'live');
    expect(await pass(s, 1_000)).toEqual(['a success']);
    instead = () => {};
    expect([await pass(s, 59_000), await pass(s, 60_000), Object.values(shows(r))]).toEqual([['ask a'], [], ['success: Deployed']]);
  }
  expect(warned).toEqual([]);
});

dbTest('it is put right three times, and then left to whoever else writes it', async () => {
  const s = await leader(), r = await connect(), a = await newApp(), d = await release(a, r, 'live'), all: string[][] = [];
  let sent = 0;
  instead = (x) => {
    if (!x.write) return;
    give(x);
    give(x, { ...x.body, state: 'pending' });
    return sent++ ? Response.json(x.body) : no(502);
  };
  for (let i = 0; i < 7; i++) all.push(await pass(s, 60_000));
  expect(all).toEqual([['a success'], ['ask a', 'a success'], ['ask a', 'a success'], ['ask a', 'a success'], ['ask a'], [], []]);
  expect(warned).toEqual([`[apps] the commit status of ${d} does not stay as it was sent`]);
  // A new deploy is told all the same.
  await release(a, r, 'building', { seq: 2 });
  expect(await pass(s)).toEqual(['a pending']);
});

dbTest('a new leader asks first what GitHub shows, and once more a minute later', async () => {
  const r = await connect(), [untold, same, moved, done, other, next] = await Promise.all(Array.from({ length: 6 }, () => newApp())) as [App, App, App, App, App, App];
  await release(untold, r, 'building');
  await release(same, r, 'building', { sha: B }); told(r, same, B, 'pending', 'Deploying');
  await release(moved, r, 'live', { sha: C }); told(r, moved, C, 'pending', 'Deploying');
  // Two apps on one commit: one answer says it of both.
  for (const x of [done, other]) { await release(x, r, 'live', { sha: D }); told(r, x, D, 'success', 'Deployed'); }
  const s = new CommitStatuses();
  expect((await pass(s, 0)).toSorted()).toEqual(['a pending', 'ask a', 'ask b', 'ask c', 'ask d', 'c success']);
  // What the leader before it sent last arrives now.
  told(r, other, D, 'pending', 'Deploying');
  expect(await pass(s, 59_000)).toEqual([]);
  // The one before cannot have told of what begins now.
  await release(next, r, 'building', { sha: 'e'.repeat(40) });
  expect((await pass(s, 1_000)).toSorted()).toEqual(['ask a', 'ask b', 'ask c', 'ask d', 'd success', 'e pending']);
  expect([shows(r), shows(r, B), shows(r, C), shows(r, D)]).toEqual([
    { [untold.slug]: 'pending: Deploying' }, { [same.slug]: 'pending: Deploying' }, { [moved.slug]: 'success: Deployed' }, { [done.slug]: 'success: Deployed', [other.slug]: 'success: Deployed' }]);
});

dbTest('a read that the database does not answer keeps the others waiting for two minutes, and is worth nothing when it is answered after all', async () => {
  const s = await leader(), r = await connect(), d = await release(await newApp(), r, 'building'), ask = db.execute.bind(db);
  let comes!: () => void, was!: () => void;
  const answer = new Promise<void>((ok) => { comes = ok; }), read = new Promise<void>((ok) => { was = ok; });
  const reads = spyOn(db, 'execute').mockImplementationOnce((async (q: Parameters<typeof ask>[0]) => { const rows = await ask(q); was(); await answer; return rows; }) as any);
  try {
    // It reads that the release is being built, and is told so when that is long over.
    const first = s.pass();
    await Promise.race([read, first]);
    await becomes(d, 'live');
    expect([await pass(s), await pass(s, 114_000), await pass(s, 1_000)]).toEqual([[], [], ['a success']]);
    asked = []; comes();
    await first;
    expect([asked, Object.values(shows(r))]).toEqual([[], ['success: Deployed']]);
  } finally { comes(); reads.mockRestore(); }
});

dbTest('two that lead at once, for a moment, end up saying the same', async () => {
  const old = await leader(), r = await connect(), d = await release(await newApp(), r, 'building');
  expect(await pass(old)).toEqual(['a pending']);
  const s = new CommitStatuses();
  expect(await pass(s)).toEqual(['ask a']);
  await becomes(d, 'live');
  expect([await pass(old), await pass(s), await pass(old), await pass(s, 60_000), await pass(old, 60_000), await pass(s, 60_000)]).toEqual([['a success'], ['a success'], [], ['ask a'], [], []]);
  expect(Object.values(shows(r))).toEqual(['success: Deployed']);
});

dbTest('what GitHub refuses holds up only the installation it is about, and is not asked again before it can have changed', async () => {
  const s = await leader(), all = [await connect(), await connect(), await connect(), await connect(), await connect()] as const;
  const [waits, denied, suspended, unknown, fine] = all, ids: string[] = [], done = 'success: Deployed', of = (r: AppRepo) => Object.values(shows(r)).join();
  for (const r of all) ids.push(await release(await newApp(), r, 'building'));
  instead = (x) => ({ [waits.installationId]: () => no(403, 'You have exceeded a secondary rate limit', { 'retry-after': '90' }), [unknown.installationId]: () => no(422, `No commit found for SHA: ${A}`) })[x.installation]?.();
  noToken = (i) => ({ [denied.installationId]: () => no(422, 'The permissions requested are not granted to this installation.'), [suspended.installationId]: () => no(403, 'This installation has been suspended') })[i]?.();
  expect([(await pass(s)).length, all.map(of), tokens]).toEqual([3, ['', '', '', '', 'pending: Deploying'], 5]);

  // An unknown commit is not asked about again, nor does it keep another of that installation waiting. The others ask nothing yet.
  await release(await newApp(), unknown, 'live', { sha: B });
  await becomes(ids[4]!, 'live');
  instead = (x) => (x.sha === A && x.installation === unknown.installationId ? no(422, `No commit found for SHA: ${A}`) : undefined);
  expect([(await pass(s)).toSorted(), of(fine), Object.values(shows(unknown, B)), tokens]).toEqual([['a success', 'b success'], done, [done], 5]);
  // A minute later the suspended one is asked once, and told of no more. The denied one is not asked for ten.
  expect([await pass(s, 55_000), await pass(s), tokens]).toEqual([[], [], 6]);
  expect(warned.toSorted()).toEqual([`[apps] commit status of ${ids[3]}: GitHub 422: No commit found for SHA: ${A}`, `[apps] commit statuses of installation ${suspended.installationId}: GitHub 403: This installation has been suspended`]);
  // The wait is over, and what it says by now is all that is sent.
  await becomes(ids[0]!, 'live');
  expect([await pass(s, 19_000), await pass(s, 6_000), of(waits)]).toEqual([[], ['a success'], done]);
  // Its owner accepted the permission, and the other lifted the suspension.
  noToken = () => {};
  await becomes(ids[1]!, 'live');
  expect([(await pass(s, 60_000)).length, of(suspended), of(denied)]).toEqual([1, 'pending: Deploying', '']);
  await pass(s, 9 * 60_000);
  expect([await pass(s, 60_000), of(denied)]).toEqual([[], done]);
  expect(warned.length).toBe(2);
});

dbTest('a connection that is removed ends it, also for what was only just begun', async () => {
  const s = await leader(), r = await connect(), d = await release(await newApp(), r, 'building');
  expect(await pass(s)).toEqual(['a pending']);
  await pg`UPDATE git_connections SET deleted_at = now() WHERE installation_id = ${r.installationId}`;
  await becomes(d, 'live');
  expect([await pass(s), await pass(s, 60_000), Object.values(shows(r))]).toEqual([[], [], ['pending: Deploying']]);
});

dbTest('so many at once, the one served longest ago first, and one that hangs is left out', async () => {
  const s = await leader(), [slow, one, two] = [await connect(), await connect(), await connect()];
  STATUS.installations = 2;
  let commits = 0, answers!: () => void;
  const begins = async (r: AppRepo) => release(await newApp(), r, 'building', { sha: String(++commits).repeat(40) }), hanging = new Promise<void>((done) => { answers = done; });
  instead = async (x) => { if (x.installation === slow.installationId) await hanging; };
  await begins(slow);
  const stuck = pass(s);
  await rig.until('GitHub to be asked', async () => asked.length === 1);
  // One place is left. Both have something new for each pass.
  const served: string[][] = [];
  for (let i = 0; i < 4; i++) { await begins(one); await begins(two); served.push(await pass(s)); }
  expect(served).toEqual([['3 pending'], ['4 pending', '2 pending'], ['7 pending', '5 pending'], ['8 pending', '6 pending']]);
  answers();
  await stuck;
  expect(Object.values(shows(slow, '1'.repeat(40)))).toEqual(['pending: Deploying']);
});

dbTest('an installation is asked one thing at a time, so long after the last, and no longer than a pass', async () => {
  const r = await connect(), at: number[] = [];
  Object.assign(STATUS, { paceMs: 40, everyMs: 300 });
  let open = 0, most = 0;
  instead = async () => { at.push(performance.now()); most = Math.max(most, ++open); await Bun.sleep(5); open--; };
  for (const sha of [A, B, C, D]) { const a = await newApp(); await release(a, r, 'building', { sha }); told(r, a, sha, 'pending', 'Deploying'); }
  await new CommitStatuses().pass();
  // The newest first.
  expect(asked).toEqual(['ask d', 'ask c', 'ask b', 'ask a']);
  expect([most, at.slice(1).every((t, i) => t - at[i]! >= 40)]).toEqual([1, true]);
  asked = []; STATUS.everyMs = 60;
  await new CommitStatuses().pass();
  expect(asked.length).toBeLessThan(4);
});

dbTest('of more releases than are read at once the newest are told', async () => {
  const s = await leader(), a = await newApp(), r = await connect();
  STATUS.releases = 2;
  for (const [i, sha] of [A, B, C].entries()) await release(a, r, 'live', { seq: i + 1, sha, ago: (3 - i) * HOUR });
  expect([await pass(s), await pass(s)]).toEqual([['c success', 'b success'], []]);
  expect(warned).toEqual(['[apps] over 2 releases can have a commit status: the oldest are left as they are']);
});
