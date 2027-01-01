// How many previews there may be and what they may take, how much the row of a pull request holds, and when it goes. The
// rows are made here, thousands of them; the limits, their lock and the pool are real.
// Run: bun test src/apps/previewLimits.int.test.ts
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import type { NoRoom, PullRequest } from './previews';
import type { AppRow } from './state';

setDefaultTimeout(60_000);
let home = true;
const region = { ...await import('../cpRegion') };
mock.module('../cpRegion', () => ({ ...region, isHomeRegion: () => home }));
const pg = intPg(4), REPO = 700, SHA = 'a'.repeat(40), MINUTE = 60_000, HOUR = 60 * MINUTE;
const { db } = await import('../db/client');
const { PREVIEWS, deletePreview, dropPullRequests, mostAtOnce, noRoom, previewRow, record } = await import('./previews');
const { appDeployments, appPullRequests, apps } = await import('./schema');
const { endedSteps, newSteps, withSteps } = await import('./state');
const { K, cfgJson, __setConfigValueForTest: set } = await import('../config');
const { resetRegionSupplyCache } = await import('../orgPool');
const AGREED = { ...PREVIEWS };
/** Two apps of one organization, and one of another. */
let web: AppRow, docs: AppRow, theirs: AppRow, acme: string, other: string;

const ago = (ms: number) => new Date(Date.now() - ms);
const SAID = { open: true, fork: false, base: 'main', default_branch: 'main', branch: 'feature', sha: SHA, title: 'More', author: 'ada' };
let n = 0;
/** An app with previews on; what is given is written over that. */
async function parent(org: string, over: object = {}): Promise<AppRow> {
  const id = `app_${process.pid}_${++n}`, source = { kind: 'git', repo: 'https://github.com/acme/web', connection_id: 'gc' };
  const previews = { on_since: '2026-12-01T00:00:00Z', on_by: null, repo: { repositoryId: REPO, installationId: 90 }, address: source.repo, connection_id: 'gc', runtime_env: {}, build_env: {} };
  await pg`INSERT INTO apps ${pg({ id, org_id: org, slug: id.replaceAll('_', '-'), source: pg.json(source), port: 80, previews: pg.json(previews), ...over } as any)}`;
  return (await db.select().from(apps).where(eq(apps.id, id)))[0]!;
}
type Size = { cpu?: number; ram_mb?: number; disk_gb?: number };
/** `back`: it has given back its build and its VM. `due`: the worker is to look at it. `build`: how many minutes ago that began, and ended; `over`: the release. */
type Release = { status: string; at?: number; back?: boolean; due?: boolean; build?: [number, number | null]; over?: number; size?: Size };
const RUNS: Release = { status: 'live', at: 48 * HOUR }, BUILDS: Release = { status: 'building' }, OVER: Release = { status: 'failed', back: true };
/** A preview of `of`, with one VM and live for two days unless said otherwise. */
async function preview(of: AppRow, o: { deleted?: boolean; vms?: number; size?: Size; releases?: Release[]; ordinary?: boolean } = {}): Promise<string> {
  const id = `${of.id}_${++n}`, { deleted = false, vms = 1, size = {}, releases = [RUNS] } = o;
  await pg`INSERT INTO apps ${pg({ id, org_id: of.orgId, slug: id.replaceAll('_', '-'), source: '{}', port: 80, ...size, deleted_at: deleted ? new Date() : null, ...(!o.ordinary && { preview_of: of.id, preview_repository: REPO, preview_number: n }) } as any)}`;
  for (const [i, r] of releases.entries()) {
    const pending = ['queued', 'building', 'booting', 'checking'].includes(r.status), [from, to] = r.build ?? [];
    let steps = from === undefined ? newSteps() : withSteps(newSteps(), { build: 'running' }, ago(from * MINUTE));
    if (r.status === 'cancelled') steps = endedSteps(steps, 'skipped');
    else if (typeof to === 'number') steps = withSteps(steps, { build: 'done' }, ago(to * MINUTE));
    await pg`INSERT INTO app_deployments ${pg({ id: `dpl_${id}_${i}`, app_id: id, org_id: of.orgId, seq: i + 1, source: '{}', status: r.status, config: r.size ? pg.json(r.size) : null, steps: pg.json(steps as any),
      created_at: ago(r.at ?? 0), finished_at: pending ? null : ago((r.over ?? to ?? 0) * MINUTE), run_at: r.due ?? !(r.back || (r.status === 'live' && !deleted)) ? new Date() : null, vm_retired_at: r.back ? new Date() : null } as any)}`;
  }
  for (let i = 0; i < vms; i++) await pg`INSERT INTO app_vms (id, app_id, deployment_id, state) VALUES (${`avm_${id}_${i}`}, ${id}, ${`dpl_${id}_0`}, 'serving')`;
  return id;
}
const NONE = 1e9, WIDE = Object.fromEntries((['appLive', 'live', 'allLive', 'made', 'allMade', 'atWork', 'allAtWork', 'dayDeploys', 'dayBuildMs'] as const).map((k) => [k, NONE]));
/** No limit but these, and that of the pool when one is given. */
function only(limits: Partial<typeof PREVIEWS>, [maxTotalCpu, maxTotalRamMb, maxTotalDiskGb]: number[] = [NONE, NONE, NONE]): void {
  Object.assign(PREVIEWS, WIDE, limits);
  set(K.ORG_OVERRIDES, { [acme]: { maxTotalCpu, maxTotalRamMb, maxTotalDiskGb } });
}
const ask = (of = web, id = 'app_new') => db.transaction((tx) => noRoom(tx, of, id));
const clear = async () => { for (const org of [acme, other]) await pg`DELETE FROM apps WHERE org_id = ${org} AND previews IS NULL`; };

beforeAll(async () => {
  if (!DB_READY) return;
  [acme, other] = [await makeOrg(pg), await makeOrg(pg)];
  [web, docs, theirs] = [await parent(acme), await parent(acme), await parent(other)];
});
afterEach(async () => {
  home = true;
  Object.assign(PREVIEWS, AGREED);
  if (!DB_READY) return;
  await clear();
  for (const org of [acme, other]) await pg`DELETE FROM app_pull_requests WHERE org_id = ${org}`;
});
afterAll(async () => {
  if (DB_READY) for (const org of [acme, other]) { await pg`DELETE FROM apps WHERE org_id = ${org}`; await cleanupOrg(pg, org); }
  await pg.end();
});

dbTest('each limit holds back the start that would pass it, and none before', async () => {
  expect(AGREED).toEqual({ keepMs: 14 * 24 * HOUR, sleepMinutes: 15, rows: 1_000, allRows: 20_000, rowApps: 20, rowBytes: 8192, rowKeepMs: 24 * HOUR, appLive: 10, live: 20, allLive: 500, made: 300, allMade: 10_000,
    atWork: 1, allAtWork: 20, dayDeploys: 100, dayBuildMs: 4 * HOUR, buildMaxMs: 30 * MINUTE, poolShare: 0.5 });
  const nothing = { vms: 0, releases: [] }, ended = { deleted: true, vms: 0 };
  // The limit, what there may be two of, and whether one more start of one of them counts it too.
  const cases: [NoRoom, Partial<typeof PREVIEWS>, () => Promise<string>, boolean][] = [
    ['app_live', { appLive: 2 }, () => preview(web, nothing), false],
    ['live', { live: 2 }, () => preview(docs, nothing), false],
    ['all_live', { allLive: 2 }, () => preview(theirs, nothing), false],
    ['made', { made: 2 }, () => preview(docs, { ...nothing, deleted: true }), false],
    ['all_made', { allMade: 2 }, () => preview(theirs, { ...nothing, deleted: true }), false],
    ['day_deploys', { dayDeploys: 2 }, () => preview(docs, { ...ended, releases: [OVER] }), true],
    ['day_builds', { dayBuildMs: 20 * MINUTE }, () => preview(docs, { ...ended, releases: [{ ...OVER, build: [70, 60] }] }), true],
    ['at_work', { atWork: 2 }, () => preview(docs, { releases: [BUILDS] }), true],
    ['all_at_work', { allAtWork: 2 }, () => preview(theirs, { releases: [BUILDS] }), false],
  ];
  const got: unknown[] = [];
  for (const [, limits, one] of cases) {
    only(limits);
    const said = [await ask()], first = await one();
    said.push(await ask());
    await one();
    got.push([...said, await ask(), await ask(web, first)]);
    await clear();
  }
  // One that is there already does not count itself among those that are.
  expect(got).toEqual(cases.map(([why, , , itself]) => [null, null, why, itself || why === 'all_at_work' ? why : null]));
  // An app that is no preview, one that was deleted, and one of another app that has been live for two days.
  const none: [Partial<typeof PREVIEWS>, Parameters<typeof preview>][] = [
    [{ appLive: 1, live: 1, allLive: 1, made: 1, allMade: 1, atWork: 1, allAtWork: 1, dayDeploys: 1, dayBuildMs: 1 }, [web, { ordinary: true, vms: 5, releases: [RUNS, { ...BUILDS, build: [10, null] }] }]],
    [{ appLive: 1, live: 1, allLive: 1 }, [web, { ...ended, releases: [OVER] }]],
    [{ appLive: 1, atWork: 1, allAtWork: 1, dayDeploys: 1, dayBuildMs: 1 }, [docs, { releases: [{ ...RUNS, build: [48 * 60, 47 * 60] }] }]],
  ];
  for (const [limits, one] of none) { only(limits); await preview(...one); expect([limits, await ask()]).toEqual([limits, null]); await clear(); }
});

dbTest('of two starts at once, one gets the last place', async () => {
  const start = (of: AppRow) => db.transaction(async (tx) => {
    const id = `${of.id}_${++n}`, why = await noRoom(tx, of, id);
    if (why) return why;
    await tx.insert(apps).values(previewRow(of, { repositoryId: REPO, number: n }, id));
    await tx.insert(appDeployments).values({ id: `dpl_${id}`, appId: id, orgId: of.orgId, seq: 1, source: { kind: 'image', image: 'web:1' }, status: 'queued', runAt: new Date() });
    return 'started';
  });
  const last: [NoRoom, Partial<typeof PREVIEWS>, AppRow, number[]?][] = [
    ['app_live', { appLive: 1 }, web], ['live', { live: 1 }, docs], ['all_live', { allLive: 1 }, theirs], ['made', { made: 1 }, docs], ['all_made', { allMade: 1 }, theirs],
    ['day_deploys', { dayDeploys: 1 }, docs], ['pool', {}, docs, [4, NONE, NONE]], ['at_work', { atWork: 1 }, docs], ['all_at_work', { allAtWork: 1 }, theirs],
  ];
  const got: unknown[] = [];
  for (const [, limits, second, pool] of last) {
    only(limits, pool);
    let both!: Promise<unknown[]>;
    await pg.begin(async (held) => {
      await held`SELECT pg_advisory_xact_lock(hashtext('app-previews'))`;
      both = Promise.all([start(web), start(second)]);
      while ((await pg`SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND locktype = 'advisory' AND NOT granted`).length < 2) await Bun.sleep(10);
    });
    got.push((await both).sort());
    await clear();
  }
  expect(got).toEqual(last.map(([why]) => [why, 'started'].sort()));
});

dbTest('a deploy is at work until it has given back what it had, also when its preview was deleted', async () => {
  const cases: [Release, boolean, boolean?][] = [
    ...['queued', 'building', 'booting', 'checking'].map((status): (typeof cases)[number] => [{ status }, true]),
    ...['superseded', 'failed', 'cancelled'].flatMap((status): typeof cases => [[{ status }, true], [{ status }, true, true], [{ status, back: true }, false]]),
    [{ status: 'live' }, false], [{ status: 'live' }, true, true], [{ status: 'live', back: true }, false, true],
    // Its VMs are looked after, or its image is still to go.
    [{ status: 'live', due: true }, false], [{ status: 'superseded', back: true, due: true }, false],
  ];
  const got: unknown[] = [];
  for (const [r, , deleted] of cases) {
    await preview(docs, { releases: [r], deleted });
    only({ atWork: 1 });
    const here = await ask();
    only({ allAtWork: 1 });
    got.push([r, here, await ask(theirs)]);
    await clear();
  }
  expect(got).toEqual(cases.map(([r, counts]) => (counts ? [r, 'at_work', 'all_at_work'] : [r, null, null])));
});

dbTest('a day counts the deploys that began in it, and how long each has been building', async () => {
  const cases: [Release, minutes: number, deploys: 0 | 1][] = [
    [{ ...OVER, build: [30, 20] }, 10, 1], [{ status: 'superseded', back: true, build: [30, 20] }, 10, 1], [{ ...RUNS, at: 0, build: [30, 20], over: 5 }, 10, 1],
    // It was ended while it built, 20 minutes ago.
    [{ status: 'cancelled', back: true, build: [30, 20] }, 10, 1],
    [{ ...BUILDS, build: [10, null] }, 10, 1],
    // It had an image, or never began.
    [{ ...OVER }, 0, 1], [{ status: 'cancelled', back: true }, 0, 1],
    [{ ...OVER, at: 23 * HOUR, build: [23 * 60, 23 * 60 - 10] }, 10, 1], [{ ...OVER, at: 25 * HOUR, build: [25 * 60, 25 * 60 - 10] }, 0, 0],
  ];
  const got: unknown[] = [];
  for (const [r, minutes] of cases) {
    await preview(docs, { releases: [r], deleted: true, vms: 0 });
    const says: unknown[] = [];
    for (const s of [-5, 5]) { only({ dayBuildMs: Math.max(1, minutes * MINUTE + s * 1000) }); says.push(await ask()); }
    only({ dayDeploys: 1 });
    got.push([r, ...says, await ask()]);
    await clear();
  }
  expect(got).toEqual(cases.map(([r, minutes, deploys]) => [r, minutes ? 'day_builds' : null, null, deploys ? 'day_deploys' : null]));
});

dbTest('previews take at most half of the pool, each with two VMs or as many as it has, of its largest size', async () => {
  const large = await parent(acme, { cpu: 4, ram_mb: 2048, disk_gb: 10 }), big = { cpu: 4, ram_mb: 4096, disk_gb: 8 };
  type Asked = { of?: AppRow; id?: string; if?: NoRoom };
  /** What there is, and what all of it takes with the preview that asks: 1 vCPU, 512 MB and 2 GB is the usual size. */
  const cases: [string, () => Promise<Asked | string | void>, number[]][] = [
    ['the first', async () => {}, [2, 1024, 4]],
    ['the first, of a larger app', async () => ({ of: large }), [8, 4096, 20]],
    ['one that runs', () => preview(docs), [4, 2048, 8]],
    ['one that waits for its first VM', () => preview(docs, { vms: 0, releases: [BUILDS] }), [4, 2048, 8]],
    ['one with a VM too many', () => preview(docs, { vms: 3 }), [5, 2560, 10]],
    ['one that is given another size', () => preview(docs, { releases: [{ ...RUNS, size: { cpu: 2, ram_mb: 512, disk_gb: 2 } }, { ...BUILDS, size: { cpu: 1, ram_mb: 4096, disk_gb: 2 } }] }), [6, 9216, 8]],
    ['one that was larger once', () => preview(docs, { releases: [{ ...OVER, size: big }, RUNS] }), [4, 2048, 8]],
    ['one of which no release runs', () => preview(docs, { vms: 0, releases: [OVER] }), [2, 1024, 4]],
    ['deleted, and its VM is still there', () => preview(docs, { deleted: true }), [3, 1536, 6]],
    ['deleted, and so is all but its VM', () => preview(docs, { deleted: true, releases: [], size: big }), [6, 5120, 12]],
    ['deleted', () => preview(docs, { deleted: true, vms: 0 }), [2, 1024, 4]],
    ['itself, and what it runs is larger', async () => ({ id: await preview(web, { releases: [{ ...RUNS, size: big }] }) }), [8, 8192, 16]],
    ['itself, and it has VMs too many', async () => ({ id: await preview(web, { vms: 3 }), if: 'old_vm' }), [3, 1536, 6]],
    ['no preview, and none of this organization', async () => { await preview(web, { ordinary: true, vms: 4 }); await preview(theirs, { vms: 4 }); }, [2, 1024, 4]],
  ];
  const got: unknown[] = [];
  for (const [what, make, takes] of cases) {
    const made = await make(), { of, id, if: otherwise = null } = typeof made === 'object' ? made : {} as Asked;
    const says: unknown[] = [];
    // Twice what they take is enough, and one less of any of the three is not.
    for (const less of [-1, 0, 1, 2]) { only({}, takes.map((t, i) => 2 * t - (i === less ? 1 : 0))); says.push(await ask(of, id)); }
    got.push([what, says[0] === otherwise, says.slice(1)]);
    await clear();
  }
  expect(got).toEqual(cases.map(([what]) => [what, true, ['pool', 'pool', 'pool']]));
  await pg`DELETE FROM apps WHERE id = ${large.id}`;
});

dbTest('the pool is what the region leaves of it', async () => {
  only({});
  const hosts = ['a', 'b', 'c'].map((h) => `host_previews_${process.pid}_${h}`);
  const now = () => { resetRegionSupplyCache(); return ask(); };
  try {
    expect(await now()).toBeNull();
    for (const id of hosts) await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at) VALUES (${id}, 'fr-par', 'tz', '203.0.113.97', 'ready', 100, 1000, 1000, now(), now())`;
    expect(await now()).toBe('pool');
  } finally { await pg`DELETE FROM hosts WHERE id IN ${pg(hosts)}`; resetRegionSupplyCache(); }
});

dbTest('the previews that were let in fit in their half when all of them are awake', async () => {
  only({}, [32, 65_536, 320]);
  let there = 0;
  while (!await ask() && there < 100) { await preview(docs, { vms: 2 }); there++; }
  // The usual pool, and the usual size: eight, with a VM each and one more while it is replaced.
  expect([there, (await pg`SELECT count(*)::int AS n FROM app_vms v JOIN apps a ON a.id = v.app_id WHERE a.org_id = ${acme}`)[0]!.n]).toEqual([8, 16]);
});

dbTest('as many as an app is said to have at once are let in, and not one more', async () => {
  const cases: [Size, Partial<typeof PREVIEWS>, number][] = [
    [{}, {}, 8], [{ cpu: 4 }, {}, 2], [{ ram_mb: 6144 }, {}, 2], [{ disk_gb: 27 }, {}, 2], [{ disk_gb: 26 }, {}, 3], [{ cpu: 9 }, {}, 0], [{}, { appLive: 3 }, 3], [{}, { live: 4, appLive: 5 }, 4],
  ];
  const got: unknown[] = [];
  for (const [size, limits] of cases) {
    const of = await parent(acme, size);
    only(limits, [32, 65_536, 320]);
    let there = 0;
    while (!await ask(of) && there < 100) { await preview(of, { size }); there++; }
    got.push([size, limits, await mostAtOnce(of), there]);
    await clear();
    await pg`DELETE FROM apps WHERE id = ${of.id}`;
  }
  expect(got).toEqual(cases.map(([size, limits, most]) => [size, limits, most, most]));
});

/** A row for a pull request that was heard of more than a day ago and is open; what is given is written over that. */
const row = (number: number, over: { apps?: object; said?: object | null; [k: string]: unknown } = {}, org = acme) => {
  const { apps: of = {}, said = SAID, ...rest } = over;
  return pg`INSERT INTO app_pull_requests ${pg({ repository_id: REPO, number, org_id: org, installation_id: 90, event_at: ago(25 * HOUR), created_at: ago(30 * 24 * HOUR), said: said && pg.json(said as any), apps: pg.json(of as any), ...rest } as any)}`;
};
const numbers = async () => (await pg`SELECT number FROM app_pull_requests ORDER BY number`).map((r) => r.number);

dbTest('the row of a pull request speaks of 20 apps at most, in 8 KiB, or nothing of it is written', async () => {
  const its = and(eq(appPullRequests.repositoryId, REPO), eq(appPullRequests.number, 1), eq(appPullRequests.orgId, acme));
  const write = (change: (pr: PullRequest) => Parameters<typeof record>[2]) => db.transaction(async (tx) => {
    await tx.update(appPullRequests).set({ attempts: 7 }).where(its);
    const [pr] = await tx.select().from(appPullRequests).where(its).for('update');
    await record(tx, pr!, change(pr!));
  });
  const now = async () => (await db.select().from(appPullRequests).where(its))[0]!;
  const of = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`app_${i}`, { waits: 'live' }]));
  await row(1, { attempts: 3 });
  await expect(write(() => ({ apps: of(21) }))).rejects.toThrow('21 apps');
  expect(await now()).toMatchObject({ apps: {}, attempts: 3 });
  await write(() => ({ apps: of(20) }));
  const before = await now();
  expect(before).toMatchObject({ apps: of(20), said: SAID, comment: null, attempts: 7 });
  // What it says already counts, and so does each byte: a name can have letters of two.
  const comment = { hash: 'h', at: 'then' }, room = 8192 - Buffer.byteLength(JSON.stringify([{ ...SAID, branch: '' }, before.apps, comment]));
  const branch = (bytes: number) => ({ said: { ...SAID, branch: 'é'.repeat(bytes >> 1) + 'x'.repeat(bytes & 1) }, comment });
  await expect(write(() => branch(room + 1))).rejects.toThrow('in 8193 bytes');
  expect(await now()).toEqual(before);
  await write(() => branch(room));
  expect(await now()).toEqual({ ...before, ...branch(room) });
  await expect(write((pr) => ({ apps: { ...pr.apps, app_0: { waits: 'app_live' } } }))).rejects.toThrow('20 apps');
  // It is no reason to keep a preview that a person deletes.
  const id = await preview(web, { vms: 0, releases: [] }), many = of(30);
  await pg`UPDATE apps SET preview_number = 1 WHERE id = ${id}`;
  await pg`UPDATE app_pull_requests SET apps = ${pg.json({ ...many, [web.id]: { preview: id } })} WHERE number = 1`;
  await deletePreview(id);
  expect((await now()).apps).toEqual({ ...many, [web.id]: { held: SHA } });
});

dbTest('a row goes a day after its last message, unless there is something it still has to say', async () => {
  const off = await parent(acme), gone = await parent(acme, { deleted_at: new Date() }), held = { held: SHA }, closed = { ...SAID, open: false };
  const lastWent = (ms: number) => ({ comment: { hash: '', at: ago(ms).toISOString(), went: ago(ms).toISOString() } });
  await pg`UPDATE apps SET previews = jsonb_set(previews, '{on_since}', 'null') WHERE id = ${off.id}`;
  const cases: [string, 'goes' | 'stays', NonNullable<Parameters<typeof row>[1]>][] = [
    ['nothing became of it', 'goes', {}],
    ['heard of today', 'stays', { event_at: ago(23 * HOUR) }],
    ['nobody was heard to say anything of it', 'goes', { event_at: null }],
    ['the same, and it is new', 'stays', { event_at: null, created_at: ago(23 * HOUR) }],
    ['the code host never answered', 'goes', { said: null }],
    ['it waits for room', 'goes', { apps: { [web.id]: { waits: 'live' } } }],
    ['it has a preview', 'stays', { apps: { [web.id]: { waits: 'live' }, [docs.id]: { preview: 'app_x' } } }],
    ['a preview of a closed one is still to go', 'stays', { apps: { [web.id]: { preview: 'app_x' } }, said: closed, gone: true }],
    ['its commit is held', 'stays', { apps: { [web.id]: held } }],
    ['held, and never asked about', 'stays', { apps: { [web.id]: held }, said: null }],
    ['held for one of two', 'stays', { apps: { [off.id]: held, [web.id]: held } }],
    ['held, and closed', 'goes', { apps: { [web.id]: held }, said: closed }],
    ['held, and out of reach', 'goes', { apps: { [web.id]: held }, gone: true }],
    ['held for an app that has no previews now', 'goes', { apps: { [off.id]: held } }],
    ['held for one that was deleted', 'goes', { apps: { [gone.id]: held } }],
    ['held for one nobody knows', 'goes', { apps: { app_nowhere: held } }],
    ['its last preview went today', 'stays', lastWent(23 * HOUR)],
    ['and the day before', 'goes', lastWent(25 * HOUR)],
  ];
  for (const [i, [, , over]] of cases.entries()) await row(i, over);
  home = false;
  expect([await dropPullRequests(), (await numbers()).length]).toEqual([0, cases.length]);
  home = true;
  const went = await dropPullRequests(), left = await numbers();
  expect(cases.map(([what], i) => [what, left.includes(i) ? 'stays' : 'goes'])).toEqual(cases.map(([what, goes]) => [what, goes]));
  expect([went, await dropPullRequests()]).toEqual([cases.filter(([, goes]) => goes === 'goes').length, 0]);
  await pg`DELETE FROM apps WHERE id IN (${off.id}, ${gone.id})`;
});

dbTest('a row that a message comes for just then stays, and nobody waits for it', async () => {
  await row(1); await row(2);
  await pg.begin(async (tx) => {
    await tx`UPDATE app_pull_requests SET event_at = now() WHERE number = 1`;
    expect(await dropPullRequests()).toBe(1);
  });
  expect([await dropPullRequests(), await numbers()]).toEqual([0, [1]]);
});

// The last one: from here on the leader's look goes on in this process.
dbTest('the leader sees to it by itself, with Apps off too', async () => {
  let leader = false;
  expect(cfgJson(K.APPS_ENABLED)).toBeFalsy();
  (await import('./worker')).startAppsWorker(() => leader, 5);
  await row(1);
  await Bun.sleep(300);
  expect(await numbers()).toEqual([1]);
  leader = true;
  try { while ((await numbers()).length) await Bun.sleep(20); } finally { leader = false; }
});
