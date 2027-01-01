// Which preview is deleted by itself, what that leaves behind, and what it waits for. The previews are rows made here; the
// delete, its locks and what follows it are real (apps/testRig.ts).
// Run: bun test src/apps/previewDelete.int.test.ts
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, setDefaultTimeout, spyOn } from 'bun:test';
import { flushAudit } from '../audit';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import type { Claim } from './previews';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
let home = true;
const region = { ...await import('../cpRegion') };
mock.module('../cpRegion', () => ({ ...region, isHomeRegion: () => home }));
const pg = intPg(6), rig = new Rig(pg);
type Sql = typeof pg;
let dropPreview: typeof import('./previews').dropPreview, deleteApp: typeof import('./remove').deleteApp, stranger: string;
/** What was printed of previews, and what other processes were told. */
let printed: string[] = [], told: string[] = [];
const spies = (['log', 'warn'] as const).map((k) => { const real = console[k]; return spyOn(console, k).mockImplementation((...a: any[]) => { if (/\] preview /.test(a[0])) printed.push(a[0]); else real(...a); }); });

const REPO = 700, SHA = 'a'.repeat(40), CONNECTION = `gc_previews_${process.pid}`;
const SOURCE = { kind: 'git', repo: 'https://github.com/acme/web', connection_id: CONNECTION };
const ON = { on_since: '2026-12-01T00:00:00Z', on_by: null, repo: { repositoryId: REPO, installationId: 90 }, address: SOURCE.repo, connection_id: CONNECTION, runtime_env: {}, build_env: {} };
const SAID = { open: true, fork: false, base: 'main', default_branch: 'main', branch: 'feature', sha: SHA, title: 'More', author: 'ada' };
/** What the row says of another app with previews for that repository. */
const OTHERS = { app_of_others: { preview: 'app_preview_of_others' } };

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500 });
  ({ dropPreview } = await import('./previews'));
  ({ deleteApp } = await import('./remove'));
  stranger = await makeOrg(pg);
  for (const [id, deleted] of [[CONNECTION, null], [`${CONNECTION}_removed`, new Date()]] as const) {
    await pg`INSERT INTO git_connections (id, org_id, kind, installation_id, deleted_at) VALUES (${id}, ${rig.org}, 'github_app_installation', 90, ${deleted})`;
  }
  (await import('./accessChange')).installAccessChangeWake({ onDbWake: () => () => {}, publishDbWake: (channel, m) => { told.push(`${channel} ${JSON.stringify(m)}`); } });
});
beforeEach(() => { home = true; printed = []; told = []; });
// An organization has a limit of apps.
afterEach(async () => { if (DB_READY) await pg`UPDATE apps SET deleted_at = now() WHERE org_id = ${rig.org} AND deleted_at IS NULL`; });
afterAll(async () => {
  for (const s of spies) s.mockRestore();
  if (DB_READY) {
    await pg`DELETE FROM app_pull_requests WHERE org_id = ${stranger}`;
    await cleanupOrg(pg, stranger);
    await pg`DELETE FROM git_connections WHERE org_id = ${rig.org}`;
    await rig.down();
  }
  await pg.end();
});

type Made = { of: string; preview: string; claim: Claim };
let n = 0;
const key = (c: Claim, sql: Sql = pg) => sql`repository_id = ${c.repositoryId} AND number = ${c.number} AND org_id = ${c.orgId}`;
const pullRequest = (c: Claim, names: object) => pg`INSERT INTO app_pull_requests (repository_id, number, org_id, installation_id, gen, lease_token, said, apps)
  VALUES (${c.repositoryId}, ${c.number}, ${c.orgId}, 90, ${c.gen}, ${c.token}, ${pg.json(SAID)}, ${pg.json({ ...OTHERS, ...names })})`;
/** An app with previews on, a preview of it, live since today, and the row of its pull request, which a pass has just taken. `live`: an app with a VM, to be that preview. */
async function made(live?: string): Promise<Made> {
  const number = ++n, of = `app_${process.pid}_${number}`, preview = live ?? `${of}_preview`, claim = { repositoryId: REPO, number, orgId: rig.org, token: 'this pass', gen: 3 };
  await pg`INSERT INTO apps (id, org_id, slug, source, port, previews) VALUES (${of}, ${rig.org}, ${rig.slug()}, ${pg.json(SOURCE)}, 80, ${pg.json(ON)})`;
  if (!live) {
    await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${preview}, ${rig.org}, ${rig.slug()}, ${pg.json(SOURCE)}, 80)`;
    await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, commit) VALUES (${`dpl_${preview}`}, ${preview}, ${rig.org}, 1, ${pg.json(SOURCE)}, 'live', ${pg.json({ sha: SHA })})`;
  }
  await pg`UPDATE apps SET preview_of = ${of}, preview_repository = ${REPO}, preview_number = ${number} WHERE id = ${preview}`;
  await pullRequest(claim, { [of]: { preview } });
  return { of, preview, claim };
}
const app = (id: string, set: object, sql: Sql = pg) => sql`UPDATE apps SET ${sql(set as any)} WHERE id = ${id}`;
const row = (m: Made, set: object, sql: Sql = pg) => sql`UPDATE app_pull_requests SET ${sql(set as any)} WHERE ${key(m.claim, sql)}`;
const says = (m: Made, o: object | null) => row(m, { said: o && pg.json({ ...SAID, ...o }) });
const previewsOf = (m: Made, o: object | null, sql: Sql = pg) => app(m.of, { previews: o && pg.json({ ...ON, ...o }) }, sql);
const builds = (m: Made, o: object) => app(m.of, { source: pg.json({ ...SOURCE, ...o }) });
const deployed = (m: Made, days: number, status = 'live') => pg`UPDATE app_deployments SET status = ${status}, created_at = now() - make_interval(days => ${days}) WHERE app_id = ${m.preview}`;
/** What the pull request's row says of the app now; the entry of the others is as it was. */
async function entry(m: Made): Promise<unknown> {
  const { [m.of]: its = null, ...others } = (await pg`SELECT apps FROM app_pull_requests WHERE ${key(m.claim)}`)[0]!.apps;
  expect(others).toEqual(OTHERS);
  return its;
}

dbTest('a preview goes for each reason there is, and for nothing that only looks like one', async () => {
  const gone = { connection_id: `${CONNECTION}_removed` }, unknown = { connection_id: 'gc_nobody_knows' };
  const cases: [string, (m: Made) => Promise<unknown>, ...((m: Made) => Promise<unknown>)[]][] = [
    ['app_deleted', (m) => app(m.of, { deleted_at: new Date() })],
    ['off', (m) => previewsOf(m, { on_since: null })],
    ['off', (m) => previewsOf(m, null)],
    ['moved', (m) => builds(m, { repo: 'https://github.com/acme/other' })],
    ['moved', (m) => builds(m, unknown)],
    ['moved', (m) => builds(m, { kind: 'image', image: 'web:1' })],
    ['moved', (m) => previewsOf(m, { repo: { repositoryId: 701, installationId: 90 } })],
    ['disconnected', (m) => builds(m, gone), (m) => previewsOf(m, gone)],
    ['uninstalled', (m) => row(m, { gone: true })],
    ['uninstalled', (m) => row(m, { installation_id: 91 })],
    ['closed', (m) => says(m, { open: false })],
    ['fork', (m) => says(m, { fork: true })],
    ['other_base', (m) => says(m, { base: 'next' })],
    ['other_base', (m) => builds(m, { ref: 'next' })],
    ['idle', (m) => deployed(m, 15)],
    // One that was pushed since is not held.
    ['idle', (m) => deployed(m, 15), (m) => says(m, { sha: 'b'.repeat(40) })],
    // Nothing is against it.
    ['', async () => {}],
    // The code host was never heard. An app without a branch deploys the default one, whatever that is.
    ['', (m) => says(m, null)],
    ['', (m) => says(m, { base: 'next', default_branch: 'next' })],
    ['', (m) => says(m, { base: 'next' }), (m) => builds(m, { ref: 'next' })],
    // No such connection is not one that was removed.
    ['', (m) => builds(m, unknown), (m) => previewsOf(m, unknown)],
    ['', (m) => deployed(m, 13)],
    ['', (m) => deployed(m, 15, 'building')],
    ['', (m) => deployed(m, 15), (m) => row(m, { apps: pg.json({ ...OTHERS, [m.of]: { preview: m.preview, asked: true } }) })],
  ];
  const got: unknown[] = [];
  for (const [, ...changes] of cases) {
    const m = await made();
    for (const change of changes) await change(m);
    const before = await entry(m), is = await dropPreview(m.preview, m.claim), deleted = !!(await rig.app(m.preview)).deleted_at, after = await entry(m);
    await flushAudit();
    const written = await pg`SELECT actor_type, metadata - 'pull_request' AS says FROM audit_events WHERE org_id = ${rig.org} AND resource_id = ${m.preview} AND metadata->'pull_request' = ${m.claim.number}::text::jsonb`;
    got.push([[...written], is, deleted, Bun.deepEquals(after, before) ? 'as it was' : after]);
  }
  expect(got).toEqual(cases.map(([why]) => (why ? [[{ actor_type: 'system', says: { why } }], true, true, why === 'idle' ? { held: SHA } : null] : [[], false, false, 'as it was'])));
});

dbTest('only the preview that the pull request names, for who works on it now: otherwise nothing is touched', async () => {
  const live = await rig.create('web:1', 'x'), vm = (await rig.ended(live.d)).sandbox_id, host = `${live.slug}.previewed.test`;
  await rig.settled(live.id);
  const m = await made(live.id), { claim } = m;
  await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at) VALUES (${`dom_${process.pid}`}, ${live.id}, ${rig.org}, ${host}, 't', 'verified', now())`;
  await says(m, { open: false });
  const everything = async () => [await pg`SELECT * FROM apps WHERE org_id IN ${pg([rig.org, stranger])} ORDER BY id`, await pg`SELECT * FROM app_deployments WHERE org_id = ${rig.org} ORDER BY id`, await rig.vms(),
    await pg`SELECT * FROM app_vms WHERE app_id = ${live.id}`, await pg`SELECT * FROM app_custom_domains WHERE org_id = ${rig.org}`, await pg`SELECT * FROM app_pull_requests ORDER BY 1, 2, 3`];
  const names = (o: object) => () => row(m, { apps: pg.json({ ...OTHERS, ...o }) });
  // A row of another number, repository or organization that names it too, which nothing should write.
  const others = [{ ...claim, number: 9_000 }, { ...claim, repositoryId: 701 }, { ...claim, orgId: stranger }];
  for (const c of others) { await pullRequest(c, { [m.of]: { preview: live.id } }); await pg`UPDATE app_pull_requests SET said = ${pg.json({ ...SAID, open: false })} WHERE ${key(c)}`; }
  const notIt = 'the pull request does not name it', changed = 'the pull request changed, or somebody else works on it', nothing = async () => {};
  const cases: [string, string, Claim, () => Promise<unknown>, () => Promise<unknown>][] = [
    ['it is no preview', m.of, claim, nothing, nothing],
    [changed, live.id, { ...claim, token: 'another pass' }, nothing, nothing],
    [changed, live.id, { ...claim, gen: 2 }, nothing, nothing],
    [changed, live.id, { ...claim, number: 9_001 }, nothing, nothing],
    ...others.map((c): (typeof cases)[number] => [notIt, live.id, c, nothing, nothing]),
    // The row names a newer preview of the app, or none.
    [notIt, live.id, claim, names({ [m.of]: { preview: 'app_newer' } }), names({ [m.of]: { preview: live.id } })],
    [notIt, live.id, claim, names({ [m.of]: { waits: 'no room' } }), names({ [m.of]: { preview: live.id } })],
    // The app it is of is not there, or another organization's.
    [notIt, live.id, claim, async () => { await app(live.id, { preview_of: 'app_nowhere' }); await names({ app_nowhere: { preview: live.id } })(); },
      async () => { await app(live.id, { preview_of: m.of }); await names({ [m.of]: { preview: live.id } })(); }],
    [notIt, live.id, claim, () => app(m.of, { org_id: stranger }), () => app(m.of, { org_id: rig.org })],
  ];
  const got: unknown[] = [];
  told = [];
  for (const [, id, c, change, back] of cases) {
    await change();
    const before = await everything();
    printed = [];
    const is = await dropPreview(id, c);
    got.push([/ stays: (.+)$/.exec(printed[0] ?? '')?.[1], is, Bun.deepEquals(await everything(), before)]);
    await back();
  }
  expect(got).toEqual(cases.map(([why]) => [why, false, true]));
  expect(told).toEqual([]);
  expect((await rig.visit(live.slug)).body).toBe(`sandbox ${vm}`);

  // And the one that is meant, with all that it has.
  expect(await dropPreview(live.id, claim)).toBe(true);
  await rig.settled(live.id);
  expect(await rig.app(live.id)).toMatchObject({ deleted_at: expect.any(Date), state: 'stopped', current_sandbox_id: null });
  expect([await rig.vms(), await pg`SELECT 1 FROM app_custom_domains WHERE org_id = ${rig.org}`].map((x) => x.length)).toEqual([0, 0]);
  expect((await rig.visit(live.slug)).status).toBe(404);
  expect(told).toEqual(expect.arrayContaining([`pt_app_access {"id":"${live.id}","slug":"${live.slug}"}`, `pt_app_access {"hostname":"${host}"}`]));
  expect(await entry(m)).toBeNull();
  // It is gone, whoever asks again.
  expect(await dropPreview(live.id, claim)).toBe(true);
});

/** Do `work` while a transaction that has done `change` is open. Once something waits for that one, `during` is done and it commits. */
async function meanwhile<T>(change: (sql: Sql) => Promise<unknown>, work: () => Promise<T>, during = async () => {}): Promise<T> {
  const held = await pg.reserve();
  try {
    await held`BEGIN`;
    await change(held as unknown as Sql);
    const [{ pid }] = await held`SELECT pg_backend_pid() AS pid` as unknown as [{ pid: number }];
    const working = work();
    await rig.until('it to wait', async () => (await pg`SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`).length > 0);
    await during();
    await held`COMMIT`;
    return await working;
  } catch (e) { await held`ROLLBACK`; throw e; } finally { held.release(); }
}

dbTest('what is changed while it is being deleted counts', async () => {
  const cases: [string, boolean, (m: Made) => Promise<unknown>, (m: Made, sql: Sql) => Promise<unknown>][] = [
    ['turned on again', false, (m) => previewsOf(m, { on_since: null }), (m, sql) => previewsOf(m, {}, sql)],
    ['turned off', true, async () => {}, (m, sql) => previewsOf(m, { on_since: null }, sql)],
    ['edited back', false, (m) => builds(m, { ref: 'next' }), (m, sql) => app(m.of, { source: sql.json(SOURCE) }, sql)],
    ['reopened: a message came', false, (m) => says(m, { open: false }), (m, sql) => row(m, { gen: 4 }, sql)],
    ['taken by another pass', false, (m) => says(m, { open: false }), (m, sql) => row(m, { lease_token: 'another pass' }, sql)],
  ];
  const got: unknown[] = [];
  for (const [what, , before, change] of cases) {
    const m = await made();
    await before(m);
    const is = await meanwhile((sql) => change(m, sql), () => dropPreview(m.preview, m.claim));
    got.push([what, is, !!(await rig.app(m.preview)).deleted_at]);
  }
  expect(got).toEqual(cases.map(([what, goes]) => [what, goes, goes]));
});

dbTest('the app it is of cannot be edited until it is done', async () => {
  const m = await made();
  await says(m, { open: false });
  const edit = () => pg`SELECT 1 FROM apps WHERE id = ${m.of} FOR NO KEY UPDATE NOWAIT`.then(() => 'free', (e) => e.code);
  let during = '';
  // It waits for the pull request's row, which comes after that app's.
  expect(await meanwhile((sql) => row(m, { attempts: 1 }, sql), () => dropPreview(m.preview, m.claim), async () => { during = await edit(); })).toBe(true);
  expect([during, await edit()]).toEqual(['55P03', 'free']);
});

dbTest('a person deletes a preview: for no reason at all, and its commit is not started again by itself', async () => {
  const [m, unnamed, newer, unheard, lost] = [await made(), await made(), await made(), await made(), await made()];
  await row(unnamed, { apps: pg.json(OTHERS) });
  await row(newer, { apps: pg.json({ ...OTHERS, [newer.of]: { preview: 'app_newer' } }) });
  await says(unheard, null);
  await pg`DELETE FROM app_pull_requests WHERE ${key(lost.claim)}`;
  await expect(deleteApp(m.preview)).rejects.toThrow('is a preview of a pull request');
  for (const x of [m, unnamed, newer, unheard, lost]) expect(await rig.call('DELETE', `/${x.preview}`)).toMatchObject({ status: 200, body: { id: x.preview, state: 'deleted' } });
  expect([await entry(m), await entry(unnamed), await entry(newer), await entry(unheard)]).toEqual([{ held: SHA }, { held: SHA }, { preview: 'app_newer' }, null]);
  expect((await rig.call('DELETE', `/${m.preview}`)).status).toBe(404);
});

dbTest('a person and a pass delete the same preview: one of them does, and what that one leaves stays', async () => {
  for (const personFirst of [true, false]) {
    const m = await made();
    await says(m, { open: false });
    const person = async () => (await rig.call('DELETE', `/${m.preview}`)).status, pass = () => dropPreview(m.preview, m.claim);
    const [first, second] = personFirst ? [person, pass] : [pass, person];
    let after!: Promise<unknown>;
    // Both ask for the app's lock, and get it in the order they asked.
    const waiting = async () => (await pg`SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND locktype = 'advisory' AND NOT granted`).length;
    const done = await meanwhile((sql) => sql`SELECT pg_advisory_xact_lock(hashtext(${`app-deploy:${m.preview}`}))`, first as () => Promise<unknown>,
      async () => { after = second(); await rig.until('both to wait', async () => await waiting() === 2); });
    expect([done, await after, await entry(m)]).toEqual(personFirst ? [200, true, { held: SHA }] : [true, 404, null]);
  }
});

dbTest('in another region a preview is not deleted at all', async () => {
  const m = await made();
  await says(m, { open: false });
  home = false;
  expect(await rig.call('DELETE', `/${m.preview}`)).toMatchObject({ status: 409, body: { code: 'app_is_preview', error: expect.stringContaining('another region') } });
  await expect(dropPreview(m.preview, m.claim)).rejects.toThrow('another region');
  expect([(await rig.app(m.preview)).deleted_at, await entry(m)]).toEqual([null, { preview: m.preview }]);
  // An app like any other is.
  expect(await rig.call('DELETE', `/${m.of}`)).toMatchObject({ status: 200, body: { state: 'deleted' } });
});
