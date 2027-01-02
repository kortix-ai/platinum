// What becomes of a pull request: each thing that can happen to it, whose commit is deployed next, and what is left when a
// leader dies half way. Real: the messages, the rows and their locks, the queue. GitHub is stood in for, at fetch. No
// deploy worker runs: a test says how a release does. previewLife.int.test.ts has whole deploys.
// Run: bun test src/apps/previewPass.int.test.ts
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, setDefaultTimeout, spyOn } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { Hono } from 'hono';
import { flushAudit } from '../audit';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

setDefaultTimeout(60_000);
process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
let home = true;
const region = { ...await import('../cpRegion') };
mock.module('../cpRegion', () => ({ ...region, isHomeRegion: () => home }));
const pg = intPg(4), WEB = 700, INSTALLED = 90, SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const [A, B, C] = ['a', 'b', 'c'].map((x) => x.repeat(40)) as [string, string, string];
const { db } = await import('../db/client');
const { dbGlobal } = await import('../db/global');
const { onEnqueued } = await import('./deploys');
const { PASS, cleanUp, pass, startPreviews } = await import('./previewPass');
const { PREVIEWS, deletePreview, erasePreviews, previewMessage } = await import('./previews');
const { previewSlug } = await import('./previewName');
const { encrypt } = await import('../secrets');
const { K, __setConfigValueForTest: set } = await import('../config');
const { appsRoute } = await import('../api/apps');
const { apiOnError } = await import('../apiOnError');
const usual = { ...PASS }, agreed = { ...PREVIEWS };
let acme: string, other: string;

// ── GitHub ─────────────────────────────────────────────────────────────────
/** What it says of each pull request, by repository and number. What it was asked, and what it does instead of its answer. */
const github = new Map<string, any>();
let asked: string[] = [], instead: (what: string) => Response | void | Promise<Response | void> = () => {};
const no = (status: number, message = 'no', headers = {}) => Response.json({ message }, { status, headers });
type Over = { sha?: string; state?: string; from?: number | null; base?: string; title?: string; main?: string; repo?: number };
const pull = (n: number, { sha = A, state = 'open', from, base = 'main', title = 'Faster', main = 'main', repo = WEB }: Over = {}) => ({
  number: n, state, title, user: { login: 'ada' }, head: { ref: 'feature', sha, repo: from === null ? null : { id: from ?? repo } }, base: { ref: base, repo: { id: repo, default_branch: main } },
});
const spies = [
  spyOn(globalThis, 'fetch').mockImplementation((async (to: any, init: any) => {
    init.signal?.throwIfAborted();
    const u = new URL(String(to?.url ?? to)), mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(u.pathname), [, repo, n] = /^\/repositories\/(\d+)\/pulls\/(\d+)$/.exec(u.pathname) ?? [];
    if (u.hostname !== 'api.github.com' || !(mint || n)) throw new Error(`nobody answers at ${u}`);
    if (mint) return Response.json({ token: 't', expires_at: new Date(Date.now() + HOUR).toISOString() });
    asked.push(`${repo} ${n}`);
    return await instead(`${repo} ${n}`) ?? (github.has(`${repo} ${n}`) ? Response.json(github.get(`${repo} ${n}`)) : no(404, 'Not Found'));
  }) as any),
  spyOn(console, 'log').mockImplementation(() => {}),
];
let warned: string[] = [];
spies.push(spyOn(console, 'warn').mockImplementation((m) => { warned.push(String(m)); }) as any);

/** GitHub's message about a pull request, which says no more than that there is something. */
const hear = (n: number, action = 'synchronize', repo = WEB, installation = INSTALLED) => previewMessage('pull_request',
  { action, number: n, pull_request: { state: 'open', head: { repo: { id: repo } } }, repository: { id: repo }, installation: { id: installation }, changes: { base: {} } });
/** Something is done to a pull request, and GitHub sends its message. */
const does = async (n: number, o: Over = {}, action = 'synchronize') => { github.set(`${o.repo ?? WEB} ${n}`, pull(n, o)); await hear(n, action, o.repo); };

// ── apps, and what there is of a pull request ───────────────────────────────
let made = 0;
type App = { id: string; slug: string };
const source = (o: object = {}) => ({ kind: 'git', repo: 'https://github.com/acme/web', connection_id: `gc_${acme}`, ...o });
/** An app with previews on; what is given is written over that. */
async function app(over: object = {}, on: object = {}, org = acme): Promise<App> {
  const id = `app_${process.pid}_${++made}`, slug = id.replaceAll('_', '-'), its = source();
  const previews = { on_since: new Date(Date.now() - HOUR).toISOString(), on_by: 'user_who', repo: { repositoryId: WEB, installationId: INSTALLED }, address: its.repo, connection_id: its.connection_id, runtime_env: {}, build_env: {}, ...on };
  await pg`INSERT INTO apps ${pg({ id, org_id: org, slug, source: pg.json(its), port: 80, previews: pg.json(previews), ...over } as any)}`;
  return { id, slug };
}
const change = (a: App, to: object) => pg`UPDATE apps SET ${pg(to as any)} WHERE id = ${a.id}`;
const turn = (a: App, on: object) => pg`UPDATE apps SET previews = previews || ${pg.json(on as any)} WHERE id = ${a.id}`;
const row = async (n = 1, org = acme) => (await pg`SELECT * FROM app_pull_requests WHERE org_id = ${org} AND number = ${n}`)[0]!;
/** What the row of a pull request says of an app, with a preview's id as what it is there: `its`. */
async function entry(a: App, n = 1): Promise<any> {
  const e = (await row(n))?.apps[a.id];
  if (!e?.preview) return e ?? null;
  const [p] = await pg`SELECT id FROM apps WHERE preview_of = ${a.id} AND preview_number = ${n} AND deleted_at IS NULL`;
  return { ...e, preview: e.preview === p?.id ? 'its' : e.preview };
}
/** Every preview an app had of a pull request, with the commits that were deployed to it. */
const previews = async (a: App, n = 1): Promise<string[]> => (await pg`
  SELECT p.deleted_at, (SELECT string_agg(left(d.commit->>'sha', 1) || ' ' || d.status, ', ' ORDER BY d.seq) FROM app_deployments d WHERE d.app_id = p.id) AS did
    FROM apps p WHERE p.preview_of = ${a.id} AND p.preview_number = ${n} ORDER BY p.created_at, p.id`).map((p) => `${p.deleted_at ? 'gone: ' : ''}${p.did}`);
const idOf = async (a: App, n = 1): Promise<string> => (await pg`SELECT id FROM apps WHERE preview_of = ${a.id} AND preview_number = ${n} AND deleted_at IS NULL`)[0]!.id;
/** Every release that waits becomes this; what was live goes. */
const release = async (status: string) => {
  if (status === 'live') await pg`UPDATE app_deployments l SET status = 'superseded' WHERE status = 'live' AND org_id IN ${pg([acme, other])} AND EXISTS (SELECT 1 FROM app_deployments q WHERE q.app_id = l.app_id AND q.seq > l.seq AND q.status IN ('queued', 'building'))`;
  await pg`UPDATE app_deployments SET status = ${status} WHERE status IN ('queued', 'building') AND org_id IN ${pg([acme, other])}`;
};
/** What has ended gives back its build and its VM. */
const giveBack = () => pg`UPDATE app_deployments SET vm_retired_at = now(), run_at = NULL WHERE status IN ('superseded', 'cancelled', 'failed') AND vm_retired_at IS NULL AND org_id IN ${pg([acme, other])}`;
/** What the deploy worker makes of all that is queued. */
const work = async (status = 'live') => { await release(status); await giveBack(); };
const due = (n = 1) => pg`UPDATE app_pull_requests SET next_at = now() WHERE number = ${n}`;
/** In how many minutes a pull request is due again. */
const dueIn = async (n = 1) => Math.round(((await row(n)).next_at - Date.now()) / MINUTE);
/** A message, a look, and all that follows from it. */
const then = async (n: number, o?: Over, action?: string) => { await does(n, o, action); await pass(); };

beforeAll(async () => {
  if (!DB_READY) return;
  [acme, other] = [await makeOrg(pg), await makeOrg(pg)];
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${`gc_${acme}`}, ${acme}, 'github', 'github_app_installation', ${INSTALLED})`;
  for (const k of [K.GITHUB_APP_ID, K.GITHUB_APP_SLUG, K.GITHUB_APP_CLIENT_ID, K.GITHUB_APP_CLIENT_SECRET]) set(k, 'previews');
  set(K.GITHUB_APP_PRIVATE_KEY, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
});
beforeEach(() => {
  asked = []; warned = []; instead = () => {}; github.clear();
  set(K.APPS_ENABLED, true); set(K.ORG_OVERRIDES, { [acme]: { apps: true }, [other]: { apps: true } });
});
const clear = async () => { for (const org of [acme, other]) { await pg`DELETE FROM app_pull_requests WHERE org_id = ${org}`; await pg`DELETE FROM apps WHERE org_id = ${org}`; } };
afterEach(async () => { Object.assign(PASS, usual); Object.assign(PREVIEWS, agreed); if (DB_READY) await clear(); });
afterAll(async () => {
  for (const s of spies) s.mockRestore();
  if (DB_READY) { await pg`DELETE FROM git_connections WHERE org_id = ${acme}`; for (const org of [acme, other]) await cleanupOrg(pg, org); }
  await pg.end();
});

// ── what can happen to a pull request ───────────────────────────────────────

dbTest('a pull request has one preview, of its newest commit, from when it is opened until it is closed', async () => {
  const web = await app();
  await then(1, {}, 'opened');
  expect([await previews(web), await entry(web)]).toEqual([['a queued'], { preview: 'its' }]);
  const id = await idOf(web), of = (await pg`SELECT * FROM apps WHERE id = ${id}`)[0]!, [d] = await pg`SELECT * FROM app_deployments WHERE app_id = ${id}`;
  expect(of).toMatchObject({ org_id: acme, slug: previewSlug(web, 1), preview_of: web.id, preview_repository: String(WEB), preview_number: 1, created_by: 'user_who', auto_deploy: false });
  expect(d).toMatchObject({ trigger: 'push', created_by: 'user_who', commit: { sha: A, branch: 'feature', message: 'Faster', author: 'ada', repo: { repositoryId: WEB, installationId: INSTALLED } } });
  expect(await row()).toMatchObject({ gen: 1, done_gen: 1, lease_token: null, lease_until: null, attempts: 0, said: { open: true, fork: false, base: 'main', default_branch: 'main', branch: 'feature', sha: A, title: 'Faster', author: 'ada' } });
  // Nothing more to do: GitHub is asked again in an hour.
  await pass();
  expect([asked, await dueIn()]).toEqual([['700 1'], 60]);

  await work();
  // What the app says by then is what its next release is made from.
  await change(web, { port: 8081 }); await turn(web, { runtime_env: { STAGE: { value: 'preview' } } });
  await then(1, { sha: B });
  expect([await previews(web), await entry(web)]).toEqual([['a live, b queued'], { preview: 'its' }]);
  expect((await pg`SELECT config->'port' AS port, env_snapshot->'STAGE' AS stage FROM app_deployments WHERE app_id = ${id} ORDER BY seq`).map((r) => ({ ...r }))).toEqual([{ port: 80, stage: null }, { port: 8081, stage: { value: 'preview' } }]);
  await work();
  await then(1, { sha: B, state: 'closed' }, 'closed');
  expect([await previews(web), await entry(web), await dueIn()]).toEqual([['gone: a superseded, b superseded'], null, 24 * 60]);
  await flushAudit();
  expect((await pg`SELECT action, actor_type, metadata FROM audit_events WHERE org_id = ${acme} AND resource_id = ${id} ORDER BY action`).map((e) => ({ ...e }))).toEqual([
    { action: 'app.preview_create', actor_type: 'system', metadata: { app: web.id, pull_request: 1 } }, { action: 'app.preview_delete', actor_type: 'system', metadata: { why: 'closed', pull_request: 1 } }]);
  expect(warned).toEqual([]);
});

dbTest('of two pushes in a row the first is stopped at once, and the newest starts when that has given back what it held', async () => {
  const web = await app(), waits = { preview: 'its', waits: 'at_work' };
  await then(1);
  const id = await idOf(web), state = async () => (await pg`SELECT state FROM apps WHERE id = ${id}`)[0]!.state;
  let told = 0;
  onEnqueued(() => { told++; });
  await release('building');
  expect(await state()).toBe('deploying');
  await then(1, { sha: B });
  onEnqueued(() => {});
  // The worker is told, and it is not said to be deploying any more.
  expect([await previews(web), await entry(web), told, await state()]).toEqual([['a cancelled'], waits, 1, 'created']);
  expect((await pg`SELECT error FROM app_deployments WHERE app_id = ${id}`)[0]!.error).toMatchObject({ code: 'cancelled', message: 'a newer commit was pushed' });
  await then(1, { sha: C });
  await pass();
  expect([await previews(web), await entry(web)]).toEqual([['a cancelled'], waits]);
  await giveBack();
  await pass();
  expect([await previews(web), await entry(web), await idOf(web)]).toEqual([['a cancelled, c queued'], { preview: 'its' }, id]);
  // One that has not begun to build is stopped too.
  await then(1, { sha: A });
  await giveBack(); await pass();
  expect(await previews(web)).toEqual(['a cancelled, c cancelled, a queued']);
});

dbTest('each thing that can happen, and what is left of it', async () => {
  const drop = async (a: App) => { await deletePreview(await idOf(a)); await giveBack(); };
  const expire = async (a: App) => { await pg`UPDATE app_deployments SET created_at = now() - interval '15 days' WHERE app_id = ${await idOf(a)}`; await due(); await pass(); };
  const live = async (o?: Over) => { await then(1, o); await work(); };
  const cases: [string, (a: App) => Promise<unknown>, string[], unknown][] = [
    ['the same message twice', async () => { await live(); await hear(1); await pass(); await hear(1); await pass(); }, ['a live'], { preview: 'its' }],
    ['closed and reopened', async () => { await live(); await then(1, { state: 'closed' }, 'closed'); await giveBack(); await then(1, {}, 'reopened'); }, ['gone: a superseded', 'a queued'], { preview: 'its' }],
    ['closed and reopened before anybody looked', async () => { await live(); await does(1, { state: 'closed' }, 'closed'); await then(1, {}, 'reopened'); }, ['a live'], { preview: 'its' }],
    ['to another branch, and back', async () => { await live(); await then(1, { base: 'next' }, 'edited'); await giveBack(); await then(1, {}, 'edited'); }, ['gone: a superseded', 'a queued'], { preview: 'its' }],
    ['to another branch', async () => { await live(); await then(1, { base: 'next' }, 'edited'); }, ['gone: a superseded'], null],
    ['deleted by a person', async (a) => { await live(); await drop(a); await hear(1); await pass(); }, ['gone: a superseded'], { held: A }],
    ['deleted by a person, closed and reopened', async (a) => { await live(); await drop(a); await then(1, { state: 'closed' }, 'closed'); await then(1, {}, 'reopened'); }, ['gone: a superseded'], { held: A }],
    ['deleted by a person, and pushed to', async (a) => { await live(); await drop(a); await then(1, { sha: B }); }, ['gone: a superseded', 'b queued'], { preview: 'its' }],
    ['deleted by a person while it was built', async (a) => { await then(1); await drop(a); await hear(1); await pass(); }, ['gone: a cancelled'], { held: A }],
    ['nothing was deployed for 14 days', async (a) => { await live(); await expire(a); await hear(1); await pass(); }, ['gone: a superseded'], { held: A }],
    ['14 days, and pushed to', async (a) => { await live(); await expire(a); await giveBack(); await then(1, { sha: B }); }, ['gone: a superseded', 'b queued'], { preview: 'its' }],
    ['14 days, and pushed to before it went', async (a) => { await live(); await pg`UPDATE app_deployments SET created_at = now() - interval '15 days' WHERE app_id = ${await idOf(a)}`; await then(1, { sha: B }); await giveBack(); await pass(); }, ['gone: a superseded', 'b queued'], { preview: 'its' }],
    ['it did not build', async () => { await then(1); await work('failed'); await hear(1); await pass(); await due(); await pass(); }, ['a failed'], { preview: 'its' }],
    ['it did not build, and was pushed to', async () => { await then(1); await work('failed'); await then(1, { sha: B }); }, ['a failed, b queued'], { preview: 'its' }],
    ['a push that is taken back before it was built', async () => { await live(); PREVIEWS.dayDeploys = 1; await then(1, { sha: B }); await then(1); }, ['a live'], { preview: 'its' }],
    ['a push that is taken back, of what was stopped for it', async () => { await then(1); await release('building'); await then(1, { sha: B }); await then(1); await giveBack(); await pass(); }, ['a cancelled, a queued'], { preview: 'its' }],
    ['a VM was lost and is made again', async (a) => {
      await live(); await then(1, { sha: B }); await work('failed');
      await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, commit, restore_of) SELECT id || '_again', app_id, org_id, 3, source, 'live', commit, id FROM app_deployments WHERE app_id = ${await idOf(a)} AND seq = 1`;
      await hear(1); await pass();
    }, ['a live, b failed, a live'], { preview: 'its' }],
    ['a fork', async () => { await live(); await then(1, { from: 701 }); }, ['gone: a superseded'], null],
    ['its repository is gone', async () => { await live(); await then(1, { from: null }); }, ['gone: a superseded'], null],
  ];
  const got: unknown[] = [];
  for (const [what, happens] of cases) {
    const web = await app();
    await happens(web);
    got.push([what, await previews(web), await entry(web)]);
    Object.assign(PREVIEWS, agreed);
    await clear();
  }
  expect(got).toEqual(cases.map(([what, , is, says]) => [what, is, says]));
  expect(warned).toEqual([]);
});

dbTest('previews that are turned on later begin with the next message, as does an app that is added', async () => {
  const web = await app();
  await then(1); await work();
  const docs = await app({}, { on_since: new Date().toISOString() });
  await due(); await pass();
  expect([await previews(docs), await entry(docs)]).toEqual([[], null]);
  await then(1);
  expect([await previews(web), await previews(docs), await entry(docs)]).toEqual([['a live'], ['a queued'], { preview: 'its' }]);
});

dbTest('a message that brought nothing new is asked about once more, a minute later; one that was lost is found by the hour', async () => {
  const web = await app();
  await then(1); await work();
  // GitHub sent the message, and still answers what was so before.
  await hear(1); await pass();
  expect([await previews(web), await dueIn(), (await row()).done_gen]).toEqual([['a live'], 1, 2]);
  github.set('700 1', pull(1, { sha: B }));
  await pg`UPDATE app_pull_requests SET event_at = now() - interval '3 days'`;
  await due(); await pass();
  expect([await previews(web), await dueIn()]).toEqual([['a live, b queued'], 60]);
  // As new as if it had been told, or its row would go for its age.
  expect(Date.now() - (await row()).event_at).toBeLessThan(MINUTE);
  // Another title is written down, as far as it goes, and nothing else comes of it.
  const { event_at: heard } = await row();
  github.set('700 1', pull(1, { sha: B, title: `${'x'.repeat(199)}🙂` }));
  await due(); await pass();
  expect([(await row()).said.title, (await row()).event_at.getTime()]).toEqual([`${'x'.repeat(199)}\ufffd`, heard.getTime()]);
  expect([await previews(web), await dueIn()]).toEqual([['a live, b queued'], 60]);
});

/** What says by itself that an app is to have no preview. */
const REASONS: [string, (a: App) => Promise<unknown>][] = [
  ['turned off', (a) => turn(a, { on_since: null })],
  ['the app was deleted', (a) => change(a, { deleted_at: new Date() })],
  ['it builds from somewhere else', (a) => change(a, { source: pg.json({ kind: 'image', image: 'web:1' }) })],
  ['the App was uninstalled', () => previewMessage('installation', { action: 'deleted', installation: { id: INSTALLED } })],
  ['the App was installed anew', () => pg`UPDATE app_pull_requests SET installation_id = 91`],
];

dbTest('what the app or its connection says is enough to delete one: GitHub is not asked, or not waited for', async () => {
  const got: unknown[] = [];
  for (const [why, happens] of REASONS) {
    const web = await app();
    await then(1); await work();
    await happens(web);
    asked = [];
    await due(); await pass();
    got.push([why, await previews(web), await entry(web), [...asked]]);
    await clear();
  }
  expect(got).toEqual(REASONS.map(([why]) => [why, ['gone: a superseded'], null, []]));

  // One of two apps: the other is asked about, in vain, and keeps its own.
  const [web, docs] = [await app(), await app()];
  await then(1); await work(); await pass(); await work();
  await turn(web, { on_since: null });
  github.clear();
  await due(); await pass();
  expect([await previews(web), await previews(docs), await entry(web), await entry(docs)]).toEqual([['gone: a superseded'], ['a live'], null, { preview: 'its' }]);
});

dbTest('no answer, and half of one, change nothing: GitHub is asked again later, and later each time', async () => {
  const web = await app(), whole = pull(1, { state: 'closed' });
  await then(1); await work();
  const before = { said: (await row()).said, apps: (await row()).apps };
  const answers: [string, () => Response | Promise<Response>][] = [
    ['not found', () => no(404, 'Not Found')], ['out of order', () => no(502)], ['no connection', () => { throw new Error('the connection was closed'); }], ['breaks off', () => new Response('{"state":"clo', { status: 200 })],
    ...[{ state: undefined }, { state: 'merged' }, { head: undefined }, { head: { ...whole.head, sha: 'abc' } }, { head: { ref: 'feature', sha: A } }, { base: undefined }, { base: { ref: 'main' } }, { base: { ...whole.base, repo: { id: 701, default_branch: 'main' } } }, { base: { ref: 'main', repo: { id: WEB } } }]
      .map((o): [string, () => Response] => [JSON.stringify(o), () => Response.json({ ...whole, ...o })]),
  ];
  for (const [what, answer] of answers) {
    instead = answer;
    await pg`UPDATE app_pull_requests SET next_at = now(), attempts = 0`;
    asked = [];
    await pass();
    const { said, apps, attempts, done_gen, lease_token } = await row();
    expect([what, asked.length, { said, apps }, attempts, done_gen, lease_token]).toEqual([what, 1, before, 1, 1, null]);
  }
  expect([await previews(web), await entry(web)]).toEqual([['a live'], { preview: 'its' }]);
  // Said once, not each time.
  expect(warned).toHaveLength(answers.length);
  instead = () => no(502);
  const waits: number[] = [];
  await pg`UPDATE app_pull_requests SET attempts = 0`;
  for (let i = 0; i < 9; i++) { await due(); await pass(); waits.push(Math.round(((await row()).next_at - Date.now()) / SECOND)); }
  expect([waits, warned.length]).toEqual([[30, 60, 120, 240, 480, 960, 1920, 3600, 3600], answers.length + 1]);
  // A message begins anew, and is not looked at until GitHub has answered.
  await hear(1); await pass();
  expect(await row()).toMatchObject({ gen: 2, done_gen: 1, attempts: 1 });
  // GitHub says how long it wants to be left alone, for a whole installation: here another one, as that is remembered.
  await turn(web, { repo: { repositoryId: WEB, installationId: INSTALLED + 1 } });
  instead = () => no(403, 'API rate limit exceeded', { 'retry-after': '1500' });
  await hear(1, 'synchronize', WEB, INSTALLED + 1); await pass();
  expect([await dueIn(), (await row()).attempts]).toEqual([25, 1]);
});

// ── who is next ─────────────────────────────────────────────────────────────

/** What each pull request waits for, or how its newest release does. */
const line = async (a: App, ...ns: number[]) => Promise.all(ns.map(async (n) => (await entry(a, n))?.waits ?? (await previews(a, n)).at(-1)?.split(', ').at(-1)));

dbTest('one after another in the order they came, and none passes one that waits for the same', async () => {
  const web = await app();
  for (const n of [3, 1, 2]) await does(n);
  await pass();
  expect(await line(web, 3, 1, 2)).toEqual(['a queued', 'at_work', 'turn']);
  await work(); await pass();
  expect(await line(web, 3, 1, 2)).toEqual(['a live', 'a queued', 'at_work']);
  await work(); await pass(); await work();
  expect(await line(web, 3, 1, 2)).toEqual(['a live', 'a live', 'a live']);

  // No more previews of the app: a new one waits, and one that is there gets its commit all the same.
  PREVIEWS.appLive = 3;
  await then(4); await then(5); await then(1, { sha: B });
  expect(await line(web, 4, 5, 1)).toEqual(['app_live', 'turn', 'b queued']);
  await work();
  // One that goes makes room for who waits longest.
  await then(3, { state: 'closed' }, 'closed'); await giveBack(); await pass();
  expect(await line(web, 4, 5)).toEqual(['a queued', 'app_live']);
});

dbTest('an app or an organization that has to wait does not keep the others waiting; the platform keeps all', async () => {
  const docs = { repositoryId: 800, installationId: INSTALLED }, theirs = { repositoryId: 900, installationId: INSTALLED };
  const web = await app({ cpu: 16 }), small = await app({}, { repo: docs }), stranger = await app({}, { repo: theirs }, other);
  const waits = async (a: App, n: number, org = acme) => (await row(n, org)).apps[a.id].waits ?? 'started';
  // Two VMs of 16 vCPU are more than half of what the organization can have.
  for (const [n, repo] of [[1, WEB], [2, 800], [3, 900]] as const) await does(n, { repo });
  await pass();
  expect([await waits(web, 1), await waits(small, 2), await waits(stranger, 3, other)]).toEqual(['pool', 'started', 'started']);
  await work();
  PREVIEWS.allAtWork = 1;
  for (const [n, repo] of [[4, 800], [5, 900], [6, 900]] as const) await does(n, { repo });
  await pass();
  expect([await waits(small, 4), await waits(stranger, 5, other), await waits(stranger, 6, other)]).toEqual(['started', 'all_at_work', 'turn']);
  await work(); await pass();
  expect([await waits(stranger, 5, other), await waits(stranger, 6, other)]).toEqual(['started', 'at_work']);
});

dbTest('a stopped app, an organization without money, Apps turned off, a name that is taken: it waits, and then goes', async () => {
  const web = await app();
  const cases: [string | undefined, () => Promise<unknown>, () => Promise<unknown>][] = [
    ['app_stopped', () => change(web, { stopped_at: new Date() }), () => change(web, { stopped_at: null })],
    ['organization_suspended', () => pg`INSERT INTO org_suspensions (org_id, reason, expires_at) VALUES (${acme}, 'test', now() + interval '1 hour')`, () => pg`DELETE FROM org_suspensions WHERE org_id = ${acme}`],
    ['turn', async () => set(K.ORG_OVERRIDES, {}), async () => set(K.ORG_OVERRIDES, { [acme]: { apps: true } })],
    ['name_taken', () => pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${`${web.id}_name`}, ${acme}, ${previewSlug(web, 4)}, '{}', 80)`, () => pg`DELETE FROM apps WHERE id = ${`${web.id}_name`}`],
  ];
  for (const [i, [why, until, from]] of cases.entries()) {
    const n = i + 1;
    await does(n);
    await until();
    await pass(); await pass();
    expect([why, await previews(web, n), await entry(web, n)]).toEqual([why, [], { waits: why }]);
    await from();
    await pass();
    expect([why, await previews(web, n)]).toEqual([why, ['a queued']]);
    await work();
  }
  // It does not wait to be deleted, and one that is no longer wanted is in no line.
  await change(web, { stopped_at: new Date() });
  await then(1, { state: 'closed' }, 'closed'); await then(2, { sha: B });
  expect([await previews(web, 1), await entry(web, 2)]).toEqual([['gone: a superseded'], { preview: 'its', waits: 'app_stopped' }]);
  await then(2, { state: 'closed' }, 'closed');
  expect([await previews(web, 2), await entry(web, 2)]).toEqual([['gone: a superseded'], null]);
});

dbTest('an app that has previews no more makes room for the next in the row', async () => {
  PREVIEWS.rowApps = 2;
  const apps3 = [await app(), await app(), await app({}, { on_since: null })], [one, two, three] = apps3 as [App, App, App];
  PREVIEWS.dayDeploys = 0;
  await then(1);
  expect(Object.keys((await row()).apps).sort()).toEqual([one.id, two.id].sort());
  await turn(one, { on_since: null }); await turn(three, { on_since: new Date(Date.now() - HOUR).toISOString() });
  await then(1);
  expect(Object.keys((await row()).apps).sort()).toEqual([two.id, three.id].sort());
  expect(warned).toEqual([]);
});

// ── by hand ─────────────────────────────────────────────────────────────────

/** Who asks. */
let org = '';
const api = new Hono<{ Variables: { auth: any } }>();
api.use('*', async (c, next) => { c.set('auth', { orgId: org || acme, role: 'org', userId: 'user_by_hand', apiKeyId: null }); await next(); });
api.route('/', appsRoute);
api.onError(apiOnError);
/** A person has a pull request deployed. */
const byHand = async (a: App, n: number | string = 1) => { const r = await api.request(`/${a.id}/previews/${n}/deploy`, { method: 'POST' }); return { status: r.status, body: await r.json() as any }; };
/** GitHub has a pull request of which no message came. */
const untold = (o: Over = {}) => { github.set('700 1', pull(1, o)); };

dbTest('a person deploys a pull request, whatever became of it, once', async () => {
  const live = async () => { await then(1); await work(); };
  const old = (a: App) => pg`UPDATE app_deployments SET created_at = now() - interval '15 days' WHERE app_id IN (SELECT id FROM apps WHERE preview_of = ${a.id})`;
  const cases: [string, (a: App) => Promise<unknown>, string[]][] = [
    ['never heard of', async () => untold(), ['a queued']],
    ['there before previews were turned on', async (a) => { await then(1, { state: 'closed' }); await turn(a, { on_since: new Date().toISOString() }); untold(); }, ['a queued']],
    ['deleted by a person', async (a) => { await live(); await deletePreview(await idOf(a)); await giveBack(); }, ['gone: a superseded', 'a queued']],
    ['gone for its age', async (a) => { await live(); await old(a); await due(); await pass(); await giveBack(); }, ['gone: a superseded', 'a queued']],
    ['to go for its age', async (a) => { await live(); await old(a); }, ['a live, a queued']],
    ['it did not build', async () => { await then(1); await work('failed'); }, ['a failed, a queued']],
    ['it is live', () => live(), ['a live, a queued']],
    ['pushed to, and the message was lost', async () => { await live(); untold({ sha: B }); }, ['a live, b queued']],
    ['the App was taken away and installed again', async () => { await live(); await previewMessage('installation', { action: 'deleted', installation: { id: INSTALLED } }); }, ['a live, a queued']],
    ['and has another number since', async () => { await live(); await pg`UPDATE app_pull_requests SET installation_id = 1, gone = true`; }, ['a live, a queued']],
  ];
  for (const [what, before, is] of cases) {
    const web = await app(), sha = is.at(-1)!.includes('b queued') ? B : A;
    await before(web);
    // Its row would go for its age, and with it that somebody asked.
    await pg`UPDATE app_pull_requests SET event_at = now() - interval '3 days'`;
    const there = is.at(-1)!.includes(', '), { status, body } = await byHand(web);
    expect([what, status, body]).toEqual([what, 202, { number: 1, url: 'https://github.com/acme/web/pull/1', title: 'Faster', author: 'ada', branch: 'feature', sha, updated_at: expect.any(String), held: false,
      preview: there ? expect.objectContaining({ id: await idOf(web) }) : null, waits: { code: 'turn', message: expect.any(String), until: there ? null : new Date(Date.parse(body.updated_at) + 24 * HOUR).toISOString() } }]);
    expect(Date.now() - Date.parse(body.updated_at)).toBeLessThan(MINUTE);
    await pass();
    expect([what, await previews(web), await entry(web)]).toEqual([what, is, { preview: 'its' }]);
    expect((await pg`SELECT trigger, commit FROM app_deployments WHERE app_id = ${await idOf(web)} ORDER BY seq DESC LIMIT 1`)[0]).toMatchObject({ trigger: 'manual', commit: { sha, message: 'Faster' } });
    await work();
    await hear(1); await pass(); await due(); await pass();
    expect([what, (await previews(web)).join()]).toEqual([what, is.join().replace('live', 'superseded').replace('queued', 'live')]);
    expect((await pg`SELECT actor_user_id, resource_type, metadata FROM audit_events WHERE resource_id = ${web.id} AND action = 'app.preview_deploy'`).map((e) => ({ ...e }))).toEqual([{ actor_user_id: 'user_by_hand', resource_type: 'app', metadata: { pull_request: 1 } }]);
    await clear();
  }
});

dbTest('it is of this app alone, but for one that waited for a message: it counts as one', async () => {
  const [one, two, late] = [await app(), await app(), await app({}, { on_since: null })] as [App, App, App];
  await then(1); await work(); await pass(); await work();
  for (const a of [one, two]) await deletePreview(await idOf(a));
  await giveBack(); await turn(late, { on_since: new Date().toISOString() });
  await due(); await pass();
  expect([await entry(one), await entry(two), await entry(late)]).toEqual([{ held: A }, { held: A }, null]);
  await byHand(one); await pass(); await work(); await pass();
  expect(await Promise.all([one, two, late].map((a) => previews(a)))).toEqual([['gone: a superseded', 'a live'], ['gone: a superseded'], ['a queued']]);
  expect([await entry(one), await entry(two), await entry(late)]).toEqual([{ preview: 'its' }, { held: A }, { preview: 'its' }]);
});

dbTest('it waits as any other does', async () => {
  const web = await app(), waits = async () => { await pass(); return [await previews(web), await entry(web)]; };
  await then(1); await work();
  await byHand(web);
  PREVIEWS.dayDeploys = 1;
  expect(await waits()).toEqual([['a live'], { preview: 'its', waits: 'day_deploys', asked: true }]);
  Object.assign(PREVIEWS, agreed); await change(web, { stopped_at: new Date() });
  expect(await waits()).toEqual([['a live'], { preview: 'its', waits: 'app_stopped', asked: true }]);
  // GitHub is asked again meanwhile, and somebody asks once more.
  await due(); await pass();
  expect((await byHand(web)).body.waits.code).toBe('app_stopped');
  expect(await waits()).toEqual([['a live'], { preview: 'its', waits: 'app_stopped', asked: true }]);
  await change(web, { stopped_at: null });
  expect(await waits()).toEqual([['a live, a queued'], { preview: 'its' }]);
  github.set('700 2', pull(2, { sha: B }));
  expect((await byHand(web, 2)).body).toMatchObject({ number: 2, sha: B, preview: null, waits: { code: 'turn' } });
});

dbTest('asked for while the same commit is built: that is stopped, and it starts again', async () => {
  const web = await app();
  await then(1); await release('building');
  const id = await idOf(web);
  expect((await byHand(web)).body).toMatchObject({ preview: { id }, waits: { code: 'turn', until: null } });
  expect(await entry(web)).toEqual({ preview: 'its', waits: 'turn', asked: true });
  await pass();
  expect([await previews(web), await entry(web)]).toEqual([['a cancelled'], { preview: 'its', waits: 'at_work', asked: true }]);
  expect((await pg`SELECT error FROM app_deployments WHERE app_id = ${id}`)[0]!.error).toMatchObject({ code: 'cancelled', message: 'it was deployed again by hand' });
  await giveBack(); await pass();
  expect([await previews(web), await entry(web), await idOf(web)]).toEqual([['a cancelled, a queued'], { preview: 'its' }, id]);
});

dbTest('asked for twice at once it is deployed once, and at any step of a leader\'s work once more', async () => {
  const web = await app();
  untold();
  expect((await Promise.all([byHand(web), byHand(web)])).map((r) => r.status)).toEqual([202, 202]);
  await pass(); await work(); await due(); await pass();
  expect([await previews(web), (await pg`SELECT count(*)::int AS n FROM app_pull_requests WHERE org_id = ${acme}`)[0]!.n]).toEqual([['a live'], 1]);
  await clear();
  for (const [what, before, event, end] of HALF_WAY) {
    const got: number[] = [], shut = what.startsWith('closed'), sha = what.startsWith('pushed') ? 'b' : 'a';
    const { ends, after } = await interrupted(before, event, async (_die, web) => { got.push((await byHand(web)).status); });
    expect(ends.length).toBeGreaterThan(1);
    expect([what, got, ends, after]).toEqual([what, ends.map(() => (shut ? 409 : 202)), ends.map(() => end), ends.map(() => (shut ? '' : sha))]);
  }
});

dbTest('what is against it is said at once, and nothing is written', async () => {
  const cases: [string, (a: App) => unknown, [status: number, code: string | undefined, reason: string | undefined, asked: number]][] = [
    ['previews are off', (a) => turn(a, { on_since: null }), [409, 'no_preview', 'off', 0]],
    ['it never had them on', (a) => change(a, { previews: null }), [409, 'no_preview', 'off', 0]],
    ['it is built from another repository', (a) => change(a, { source: pg.json(source({ repo: 'https://github.com/acme/api' })) }), [409, 'no_preview', 'moved', 0]],
    ['its connection was removed', () => pg`UPDATE git_connections SET deleted_at = now() WHERE org_id = ${acme}`, [409, 'no_preview', 'disconnected', 0]],
    ['closed', () => untold({ state: 'closed' }), [409, 'no_preview', 'closed', 1]],
    ['from a fork', () => untold({ from: 701 }), [409, 'no_preview', 'fork', 1]],
    ['its repository is gone', () => untold({ from: null }), [409, 'no_preview', 'fork', 1]],
    ['into another branch', () => untold({ base: 'next' }), [409, 'no_preview', 'other_base', 1]],
    ['not there', () => github.clear(), [404, 'pull_request_not_found', undefined, 1]],
    ['GitHub is out of order', () => { instead = () => no(503); }, [502, 'git_unreachable', undefined, 1]],
    ['no connection to GitHub', () => { instead = () => { throw new Error('the connection was closed'); }; }, [502, 'git_unreachable', undefined, 1]],
    ['its answer breaks off', () => { instead = () => new Response('{"state":"op'); }, [502, 'git_unreachable', undefined, 1]],
    ['another region', () => { home = false; }, [409, 'region_unsupported', undefined, 0]],
    ['another organization', () => { org = other; }, [404, undefined, undefined, 0]],
    ['Apps are off', () => set(K.ORG_OVERRIDES, {}), [404, 'not_found', undefined, 0]],
  ];
  // Of one never heard of, and of one whose preview a person deleted.
  for (const known of [false, true]) for (const [what, happens, [status, code, reason, times]] of cases) {
    const web = await app();
    untold();
    if (known) { await then(1); await work(); await deletePreview(await idOf(web)); }
    await happens(web);
    asked = [];
    const was = await row(), r = await byHand(web);
    try { expect([what, r.status, r.body.code, r.body.reason, asked.length, await row()]).toEqual([what, status, code, reason, times, was]); }
    finally {
      home = true; org = ''; instead = () => {}; github.clear(); set(K.ORG_OVERRIDES, { [acme]: { apps: true }, [other]: { apps: true } });
      await pg`UPDATE git_connections SET deleted_at = NULL WHERE org_id = ${acme}`;
    }
    if (status !== 404) expect(r.body.error.length).toBeGreaterThan(20);
    await clear();
  }
  const web = await app();
  untold(); asked = [];
  for (const n of ['0', '-1', '1.5', 'x', '2147483648', '1e1', ' ']) expect([n, (await byHand(web, encodeURIComponent(n))).status]).toEqual([n, 404]);
  expect(asked).toEqual([]);
  // There is no room for one more, but for one that is there.
  PREVIEWS.rows = 0;
  expect((await byHand(web)).body).toMatchObject({ code: 'no_preview', reason: 'rows' });
  expect(await row()).toBeUndefined();
  PREVIEWS.rows = 1;
  expect([(await byHand(web)).status, (await byHand(web)).status]).toEqual([202, 202]);
});

dbTest('one that is closed right after it was asked for is answered too', async () => {
  const web = await app();
  untold();
  // Between what is written and what is answered there is the audit event.
  await pg.unsafe(`CREATE FUNCTION closes() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE app_pull_requests SET said = said || '{"open": false}', apps = '{}'; RETURN NEW; END $$;
    CREATE TRIGGER closes BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION closes()`);
  try { expect(await byHand(web)).toEqual({ status: 202, body: expect.objectContaining({ number: 1, preview: null, waits: null, held: false }) }); }
  finally { await pg.unsafe('DROP FUNCTION closes CASCADE'); }
});

// ── half way ────────────────────────────────────────────────────────────────

type End = { live: (string | undefined)[]; n: number; says: unknown; done: boolean };
/** What is so at the end, once the lease of a leader that died is over, all that is due was looked at, and all that is queued was deployed. */
async function atLast(a: App, run: () => Promise<unknown>): Promise<End> {
  for (let i = 0; i < 4; i++) { await work(); await pg`UPDATE app_pull_requests SET lease_until = NULL`; await run(); await pass(); }
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM apps WHERE preview_of = ${a.id} AND deleted_at IS NULL` as any;
  const { gen, done_gen, lease_token } = await row();
  return { live: (await previews(a)).filter((p) => !p.startsWith('gone')).map((p) => p.split(', ').at(-1)), n, says: await entry(a), done: gen === done_gen && lease_token === null };
}
const LIVE = (sha: string) => ({ live: [`${sha} live`], n: 1, says: { preview: 'its' }, done: true }), GONE = { live: [], n: 0, says: null, done: true };
/** What a pull request has when something happens to it, that, and what is so in the end. */
const HALF_WAY: [string, () => Promise<unknown>, () => Promise<unknown>, End][] = [
  ['opened', async () => {}, () => does(1, {}, 'opened'), LIVE('a')],
  ['pushed to while it is live', async () => { await then(1); await work(); }, () => does(1, { sha: B }), LIVE('b')],
  ['pushed to while it is built', async () => { await then(1); await release('building'); }, () => does(1, { sha: B }), LIVE('b')],
  ['closed while it is live', async () => { await then(1); await work(); }, () => does(1, { state: 'closed' }, 'closed'), GONE],
  ['closed while it is built', async () => { await then(1); await release('building'); }, () => does(1, { state: 'closed' }, 'closed'), GONE],
];

/** The commits that were deployed, in that order. */
const deployed = async (): Promise<string> => (await pg`SELECT left(commit->>'sha', 1) AS sha FROM app_deployments WHERE org_id = ${acme} ORDER BY created_at, seq`).map((d) => d.sha).join('');
/** Run a pass, or something else, and `at` before and after each of its transactions, one more each time. Answers what was so in the end each time, and which commits were deployed `after` it. */
async function interrupted(before: () => Promise<unknown>, event: () => Promise<unknown>, at: (stop: () => void, a: App) => Promise<unknown> | void, run: () => Promise<unknown> = pass) {
  const { transaction, update } = db, ends: End[] = [], after: string[] = [];
  for (let nth = 1; ; nth++) {
    const web = await app();
    await before(); await event();
    let left = nth, dead = false, had = '';
    const gone = () => { if (dead) throw new Error('this control plane is gone'); };
    const now = async () => { if (--left === 0) { await at(() => { dead = true; }, web); had = await deployed(); } };
    const both = [
      spyOn(db, 'transaction').mockImplementation((async (...a: any[]) => { await now(); gone(); const r = await (transaction as any).apply(db, a); await now(); return r; }) as any),
      spyOn(db, 'update').mockImplementation(((t: any) => { gone(); return update.call(db, t); }) as any),
    ];
    try { await run().catch(() => {}); await Bun.sleep(20); } finally { for (const s of both) s.mockRestore(); }
    if (left > 0) { await clear(); return { ends, after }; }
    ends.push(await atLast(web, run));
    after.push((await deployed()).slice(had.length));
    await clear();
  }
}

dbTest('a leader that dies after any step leaves nothing that the next one does not finish', async () => {
  for (const [what, before, event, end] of HALF_WAY) {
    const { ends } = await interrupted(before, event, (die) => die());
    expect(ends.length).toBeGreaterThan(1);
    expect([what, ends]).toEqual([what, ends.map(() => end)]);
  }
});

dbTest('a message that comes after any step is followed too, and nothing older is deployed after it', async () => {
  for (const [what, before, event] of HALF_WAY) {
    const pushed = await interrupted(before, event, () => does(1, { sha: C }, what.startsWith('closed') ? 'reopened' : 'synchronize'));
    expect([what, pushed]).toEqual([what, { ends: pushed.ends.map(() => LIVE('c')), after: pushed.ends.map(() => 'c') }]);
    const closed = await interrupted(before, event, () => does(1, { state: 'closed' }, 'closed'));
    expect([what, closed]).toEqual([what, { ends: closed.ends.map(() => GONE), after: closed.ends.map(() => '') }]);
    expect(Math.min(pushed.ends.length, closed.ends.length)).toBeGreaterThan(1);
  }
});

dbTest('what takes its reason or its room away at any step is seen before it is deployed', async () => {
  const changes: [string, (a: App) => unknown][] = [
    ['the app is stopped', (a) => change(a, { stopped_at: new Date() })],
    ['previews are turned off', (a) => turn(a, { on_since: null })],
    ['others took the room', () => { PREVIEWS.dayDeploys = 0; }],
  ];
  // One that is to be made, and one that is there.
  for (const [when, before, event] of HALF_WAY.slice(0, 2)) for (const [what, happens] of changes) {
    const { after } = await interrupted(async () => { Object.assign(PREVIEWS, agreed); await before(); }, event, async (_die, web) => { await happens(web); });
    expect([when, what, after.length > 4, after.join('')]).toEqual([when, what, true, '']);
  }
});

dbTest('a person who deletes it at any step has the last word on the commit that was there then', async () => {
  for (const [what, before, event] of HALF_WAY.slice(1, 3)) {
    const news: boolean[] = [];
    const { ends, after } = await interrupted(before, event, async (_die, web) => {
      news.push((await row()).said.sha !== B);
      await deletePreview(await idOf(web));
    });
    expect([what, ends]).toEqual([what, news.map((is) => (is ? LIVE('b') : { ...GONE, says: { held: B } }))]);
    expect([after, new Set(news).size]).toEqual([news.map((is) => (is ? 'b' : '')), 2]);
  }
});

// ── all the previews there are ──────────────────────────────────────────────

/** Done while GitHub is away, no GitHub App is set up, and Apps is off. */
async function alone(run: () => Promise<unknown>): Promise<void> {
  github.clear(); asked = []; set(K.APPS_ENABLED, false); set(K.GITHUB_APP_SLUG, '');
  try { await run(); } finally { set(K.APPS_ENABLED, true); set(K.GITHUB_APP_SLUG, 'previews'); }
  expect(asked).toEqual([]);
}
/** An app with a preview that is live. */
async function live(): Promise<App> { const a = await app(); await then(1); await work(); return a; }
const aged = async (a: App) => pg`UPDATE app_deployments SET created_at = now() - interval '15 days' WHERE app_id = ${await idOf(a)}`;
const OFF = () => pg`UPDATE apps SET previews = previews || '{"on_since": null}' WHERE org_id = ${acme} AND previews IS NOT NULL`;

dbTest('a reason that is written here deletes one while GitHub is away, with no GitHub App set up and with Apps off', async () => {
  const cases: [string, (a: App) => Promise<unknown>, unknown?][] = [...REASONS,
    ['nothing is said of previews', (a) => change(a, { previews: null })],
    ['it builds another repository', (a) => change(a, { source: pg.json(source({ repo: 'https://github.com/acme/other' })) })],
    ['it builds through another connection', (a) => change(a, { source: pg.json(source({ connection_id: 'gc_another' })) })],
    ['they were turned on for another repository', (a) => turn(a, { repo: { repositoryId: 701, installationId: INSTALLED } })],
    ['the connection was removed', () => pg`UPDATE git_connections SET deleted_at = now() WHERE org_id = ${acme}`],
    ['nothing was deployed for 14 days', aged, { held: A }],
  ];
  const got: unknown[] = [];
  for (const [why, happens] of cases) {
    const web = await live();
    await happens(web);
    await alone(cleanUp);
    got.push([why, await previews(web), await entry(web), (await row()).lease_token]);
    await pg`UPDATE git_connections SET deleted_at = NULL WHERE org_id = ${acme}`;
    await clear();
  }
  expect(got).toEqual(cases.map(([why, , says = null]) => [why, ['gone: a superseded'], says, null]));
  expect(warned).toEqual([]);
});

dbTest('nothing is written while nothing is against one: what GitHub said is for a look to act on', async () => {
  const cases: [string, (a: App) => Promise<unknown>][] = [
    ['it is live', async () => {}],
    ['its app is stopped', (a) => change(a, { stopped_at: new Date() })],
    ['a message is not looked at yet', () => hear(1, 'closed')],
    ['GitHub said that it is closed, and the leader went', () => pg`UPDATE app_pull_requests SET said = said || '{"open": false}'`],
    ['a commit waits', async () => { PREVIEWS.dayDeploys = 1; await then(1, { sha: B }); }],
    ['the next one is built, two weeks after the first', async (a) => { await then(1, { sha: B }); await aged(a); }],
    ['somebody asked for a deploy after two weeks', async (a) => { await aged(a); await pg`UPDATE app_pull_requests SET apps = jsonb_set(apps, ARRAY[${a.id}, 'asked'], 'true')`; }],
    ['its releases are gone', async (a) => pg`DELETE FROM app_deployments WHERE app_id = ${await idOf(a)}`],
  ];
  const all = async () => [await pg`SELECT * FROM apps WHERE org_id = ${acme} ORDER BY id`, await pg`SELECT * FROM app_deployments WHERE org_id = ${acme} ORDER BY id`, await pg`SELECT * FROM app_pull_requests WHERE org_id = ${acme}`];
  for (const [what, happens] of cases) {
    const web = await live();
    await happens(web);
    const before = await all();
    await cleanUp();
    expect([what, await all()]).toEqual([what, before]);
    Object.assign(PREVIEWS, agreed);
    await clear();
  }
  expect(warned).toEqual([]);
});

dbTest('one that the row of its pull request does not name is named again, or goes', async () => {
  const lost = () => pg`DELETE FROM app_pull_requests WHERE org_id = ${acme}`;
  const its = { preview: 'its' }, cases: [string, (a: App) => Promise<unknown>, unknown, string[], string][] = [
    ['there is no row', lost, its, ['a live'], 'a live, b queued'],
    ['the row says nothing of the app', () => pg`UPDATE app_pull_requests SET apps = '{}', next_at = now()`, its, ['a live'], 'a live, b queued'],
    ['the row names another', (a) => pg`UPDATE app_pull_requests SET apps = ${pg.json({ [a.id]: { preview: 'app_another' } })}, next_at = now()`, its, ['a live'], 'a live, b queued'],
    ['there is no row, and previews were turned off', async () => { await lost(); await OFF(); }, null, ['gone: a superseded'], 'gone: a superseded'],
    ['there is no row, and nothing is said of previews', async (a) => { await lost(); await change(a, { previews: null }); }, null, ['gone: a superseded'], 'gone: a superseded'],
  ];
  const got: unknown[] = [];
  for (const [what, happens] of cases) {
    const web = await live();
    await happens(web);
    // There are as many rows as there may be.
    PREVIEWS.rows = PREVIEWS.allRows = 0;
    await alone(cleanUp);
    const says = [await previews(web), await entry(web)];
    // A commit that was pushed since is deployed.
    github.set(`${WEB} 1`, pull(1, { sha: B }));
    await pass();
    got.push([what, ...says, ...await previews(web)]);
    Object.assign(PREVIEWS, agreed);
    await clear();
  }
  expect(got).toEqual(cases.map(([what, , says, is, then]) => [what, is, says, then]));
  expect(warned).toEqual([]);
});

dbTest('one that somebody looks at just now is left to them', async () => {
  const web = await live(), theirs = (until: string) => pg`UPDATE app_pull_requests SET lease_token = 'theirs', lease_until = now() + ${until}::interval WHERE number = 1`;
  await then(2); await work();
  await OFF();
  await theirs('1 minute');
  await cleanUp();
  expect([await previews(web, 1), await previews(web, 2), (await row()).lease_token]).toEqual([['a live'], ['gone: a superseded'], 'theirs']);
  // That leader died.
  await theirs('0');
  await cleanUp();
  expect([await previews(web, 1), (await row()).lease_token]).toEqual([['gone: a superseded'], null]);
});

dbTest('one that fails does not keep the rest', async () => {
  const [web, docs] = [await live(), await app()];
  await then(1); await work();
  await pg`UPDATE app_pull_requests SET apps = apps - ${web.id}::text`;
  await turn(docs, { on_since: null });
  // No room to name the first again.
  PREVIEWS.rowApps = 0;
  await cleanUp();
  expect([await previews(web), await previews(docs), (await row()).lease_token]).toEqual([['a live'], ['gone: a superseded'], null]);
  expect(warned).toEqual([expect.stringMatching(/^\[apps\] preview app_\w+ was not looked after: the row of pull request 1 /)]);
});

dbTest('a leader that dies on the way leaves nothing that the next one does not finish, and what is changed on the way counts', async () => {
  const before = async () => { await then(1); await work(); };
  const died = await interrupted(before, OFF, (die) => die(), cleanUp);
  expect(died.ends).toEqual(died.ends.map(() => ({ ...GONE, done: expect.any(Boolean) })));
  // A push, which is not deployed. That somebody was faster is nothing to warn of.
  warned = [];
  const pushed = await interrupted(before, OFF, () => does(1, { sha: B }), cleanUp);
  expect(pushed).toEqual({ ends: pushed.ends.map(() => GONE), after: pushed.ends.map(() => '') });
  expect(warned.filter((w) => w.includes('not looked after'))).toEqual([]);
  // Turned on again: one that is there stays, and one that is gone waits for the next push.
  const there: number[] = [];
  const on = await interrupted(before, OFF, async (_die, web) => { await turn(web, { on_since: new Date().toISOString() }); there.push((await pg`SELECT 1 FROM apps WHERE preview_of = ${web.id} AND deleted_at IS NULL`).length); }, cleanUp);
  expect([on.ends.map((e) => e.n), new Set(there).size]).toEqual([there, 2]);
  expect(Math.min(died.ends.length, pushed.ends.length)).toBeGreaterThan(3);
});

dbTest('who may open an app may open its previews, and nobody else, from the next minute on and without a deploy', async () => {
  const told: unknown[] = [];
  (await import('./accessChange')).installAccessChangeWake({ onDbWake: () => () => {}, publishDbWake: (channel, m) => { if (channel === 'pt_app_access') told.push(m); } });
  const web = await live(), id = await idOf(web), its = async () => (await pg`SELECT id, slug, access_mode, access_secret_enc, updated_at FROM apps WHERE id = ${id}`)[0]!, { slug } = await its();
  for (const [access_mode, access_secret_enc] of [['password', 'one'], ['password', 'another'], ['token', 'another'], ['public', null]]) {
    told.length = 0;
    await change(web, { access_mode, access_secret_enc });
    await alone(cleanUp);
    const now = await its();
    expect([now.access_mode, now.access_secret_enc, told]).toEqual([access_mode, access_secret_enc, [{ id, slug }]]);
    await cleanUp();
    expect([await its(), told.length]).toEqual([now, 1]);
  }
  // The same password sealed again is the same: nothing is written, and nobody who has the preview open is cut off.
  const sealed = () => pg.json(encrypt('the password') as any);
  await change(web, { access_mode: 'password', access_secret_enc: sealed() }); await cleanUp();
  const now = await its();
  told.length = 0;
  await change(web, { access_secret_enc: sealed() }); await cleanUp();
  expect([await its(), told]).toEqual([now, []]);
  expect(await previews(web)).toEqual(['a live']);
});

dbTest('the row of a preview goes when nothing is left of it, and counts until then', async () => {
  const web = await live(), id = await idOf(web), rows = async () => (await pg`SELECT id FROM apps WHERE org_id = ${acme} ORDER BY id`).map((a) => (a.id === id ? 'preview' : a.id));
  const gone = await app({ deleted_at: new Date() }), all = [web.id, gone.id, 'preview'].sort();
  await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id) VALUES (${`avm_${id}`}, ${id}, ${`dpl_${id}`}, 'sbx_there')`;
  await then(1, { state: 'closed' }, 'closed');
  await giveBack();
  PREVIEWS.made = 1;
  await does(2);
  const steps: unknown[] = [];
  for (const left of [async () => {}, () => pg`DELETE FROM app_deployments WHERE app_id = ${id}`, () => pg`DELETE FROM app_vms WHERE app_id = ${id}`]) {
    await left();
    // Not where the row is only a copy.
    home = false;
    expect(await erasePreviews()).toBe(0);
    home = true;
    await cleanUp(); await due(2); await pass();
    steps.push([(await rows()).includes('preview'), await line(web, 2)]);
  }
  expect(steps).toEqual([[true, ['made']], [true, ['made']], [false, ['a queued']]]);
  expect((await rows()).filter((r) => all.includes(r))).toEqual([web.id, gone.id].sort());
  // One that is there stays without a release.
  await pg`DELETE FROM app_deployments WHERE org_id = ${acme}`;
  await cleanUp();
  expect((await previews(web, 2)).length).toBe(1);
});

// ── more than one at a time ─────────────────────────────────────────────────

dbTest('an edit of the app that is under way is waited for', async () => {
  const web = await app();
  await does(1);
  let going!: Promise<void>;
  await pg.begin(async (t) => { await t`UPDATE apps SET previews = previews || '{"on_since": null}' WHERE id = ${web.id}`; going = pass(); await Bun.sleep(200); });
  await going;
  expect([asked, await previews(web), await entry(web)]).toEqual([['700 1'], [], null]);
});

dbTest('a look that GitHub keeps waiting holds up no other, and there are only so many at once', async () => {
  const web = await app();
  let answer!: (r: undefined) => void;
  const later = new Promise<undefined>((ok) => { answer = ok; });
  instead = (what) => (what === '700 1' ? later : undefined);
  await does(1);
  const waits = pass();
  await does(2);
  await pass();
  expect(await line(web, 2)).toEqual(['a queued']);
  await work();
  PASS.atOnce = 3;
  instead = () => later;
  for (const n of [3, 4, 5, 6]) await does(n);
  const more = [pass(), pass()];
  await Bun.sleep(200);
  expect(asked.sort()).toEqual(['700 1', '700 2', '700 3', '700 4']);
  answer(undefined);
  await Promise.all([waits, ...more]);
  expect(asked.sort()).toEqual([1, 2, 3, 4, 5, 6].map((n) => `700 ${n}`));
});

/** The database does what it is asked next in this way, `n` times, and does not answer until `comes()`. `asked` is when it was asked. */
function unanswered(way: 'select' | 'update' | 'execute', n = 1) {
  let comes!: () => void, was!: () => void;
  const answer = new Promise<void>((ok) => { comes = ok; }), asked = new Promise<void>((ok) => { was = ok; });
  const ask = (dbGlobal as any)[way].bind(dbGlobal), spy = spyOn(dbGlobal, way);
  const late = (q: any): any => new Proxy(q, { get: (t, k) => (typeof t[k] !== 'function' ? t[k]
    : (...a: any[]) => (k === 'then' ? t.then(async (r: unknown) => { await answer; return r; }).then(...a) : late(t[k](...a)))) });
  while (n--) spy.mockImplementationOnce(((...q: any[]) => { was(); return late(ask(...q)); }) as any);
  return { asked, comes: () => { comes(); spy.mockRestore(); } };
}

dbTest('what the database never answers holds up nothing for more than two minutes, and does nothing more when it is answered after all', async () => {
  const web = await app(), now = Date.now, all = [1, 2, 3], held: { comes: () => void }[] = [];
  const hold = (...a: Parameters<typeof unanswered>) => { const h = unanswered(...a); held.push(h); return h; };
  let on = 0;
  const clock = spyOn(Date, 'now').mockImplementation(() => now() + on);
  // The database has a clock of its own.
  const twoMinutes = async () => { on += 2 * MINUTE; await pg`UPDATE app_pull_requests SET lease_until = now() WHERE org_id = ${acme}`; };
  PREVIEWS.atWork = 100;
  try {
    // Which pull requests are due.
    await does(1);
    const due = hold('update'), looks = pass();
    await does(2); await pass();
    expect(asked).toEqual([]);
    await twoMinutes(); await pass();
    expect([asked.toSorted(), await line(web, 1, 2)]).toEqual([['700 1', '700 2'], ['a queued', 'a queued']]);
    due.comes(); await looks;
    expect(asked.length).toBe(2);

    // What is in line.
    await does(3);
    const inLine = hold('execute'), starts = pass();
    await Promise.race([inLine.asked, starts]); await pass();
    expect(await line(web, 3)).toEqual(['turn']);
    await twoMinutes(); await pass();
    expect(await line(web, 3)).toEqual(['a queued']);
    inLine.comes(); await starts;

    // Which previews there are, asked in two parts.
    await change(web, { previews: null });
    const there = hold('select', 2), sweep = cleanUp();
    await cleanUp();
    expect(await line(web, ...all)).toEqual(all.map(() => 'a queued'));
    await twoMinutes(); await cleanUp();
    expect(await Promise.all(all.map((n) => previews(web, n)))).toEqual(all.map(() => ['gone: a cancelled']));
    there.comes(); await sweep;
    expect([asked.length, warned]).toEqual([3, []]);
  } finally { for (const h of held) h.comes(); clock.mockRestore(); }
});

dbTest('two leaders at once, as one takes over from the other, do it once', async () => {
  const second = await import(`./previewPass${'?second'}`) as typeof import('./previewPass');
  expect(second.pass).not.toBe(pass);
  const web = await app(), docs = await app();
  for (let n = 1; n <= 6; n++) await does(n);
  PREVIEWS.atWork = 100;
  await Promise.all([pass(), second.pass(), pass(), second.pass()]);
  await Promise.all([pass(), second.pass()]);
  // Half of what the organization can have is 16 vCPU: eight previews with two VMs each.
  const all = (await Promise.all([1, 2, 3, 4, 5, 6].flatMap((n) => [previews(web, n), previews(docs, n)]))).flat();
  expect([all, asked.length]).toEqual([Array(8).fill('a queued'), 6]);
});

dbTest('only the leader does it, in the home region, with Apps on and the GitHub App set up; what needs neither also without', async () => {
  PASS.everyMs = 20; PASS.cleanUpEvery = 1;
  let leads = false;
  const web = await app();
  const does1 = async () => { await does(1); await Bun.sleep(150); return previews(web); };
  home = false;
  startPreviews(() => true);
  home = true;
  startPreviews(() => leads); startPreviews(() => leads);
  expect(await does1()).toEqual([]);
  leads = true; set(K.APPS_ENABLED, false);
  expect(await does1()).toEqual([]);
  set(K.APPS_ENABLED, true); set(K.GITHUB_APP_SLUG, '');
  expect(await does1()).toEqual([]);
  expect(asked).toEqual([]);
  set(K.GITHUB_APP_SLUG, 'previews');
  expect(await does1()).toEqual(['a queued']);
  leads = false;
  await work(); await turn(web, { on_since: null });
  await Bun.sleep(100);
  expect(await previews(web)).toEqual(['a live']);
  await alone(async () => { leads = true; await Bun.sleep(150); });
  expect(await previews(web)).toEqual(['gone: a superseded']);
  leads = false;
  await Bun.sleep(100);
});
