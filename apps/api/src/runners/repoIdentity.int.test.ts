// A repository is GitHub's repository id, against real Postgres: a rename
// keeps a repository's sticky disk, copies, abuse flags and history under its
// new name; a new repository that takes an old one's name (deleted, or
// renamed away while this side was not told) never inherits its row, disk or
// history, which are parked; history rows from before ids take them from the
// leader's backfill; usage adds up per repository under its current name; and
// a row's id is never replaced by name. GitHub is faked: webhook deliveries
// are handed to handleDelivery, and the id fill gets a fake installation.

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { leaseFor, refusal, type StickyVolumes } from './sticky';
import { handleDelivery } from './webhooks';
import { HISTORY_TARGETS, backfillRepoIds, resetRepoIdBackfill, setBackfillPause } from './repoIdBackfill';
import { fillRepoRowIds, resetRepoIdFill, setFillPause } from './repoIdFill';
import { usage } from './insights';
import { GitHubError } from '../github/client';

const pg = intPg();
const INST = 7301;
let org = '', other = '';
let n = 0;

const vols = new Map<string, { org: string; from: string | null }>();
const volCalls: string[] = [];
const fake: StickyVolumes = {
  async create(orgId, name) { const id = `fv_${++n}`; vols.set(id, { org: orgId, from: null }); volCalls.push(`create ${name}`); return { id }; },
  async fork(orgId, src) { const id = `fv_${++n}`; vols.set(id, { org: orgId, from: src }); volCalls.push(`fork ${src}`); return { id }; },
  async remove() { return 'gone' as const; },
  async mounted() { return false; },
  async fileMtime() { return Date.now(); },
};

const ghRepo = (fullName: string, id: number) => ({ id, full_name: fullName, name: fullName.split('/')[1], private: true, owner: { id: 900, login: fullName.split('/')[0], type: 'User' } });
const deliver = (event: string, payload: any) => handleDelivery({ id: `rid-${Date.now()}-${++n}`, event, payload: { installation: { id: INST }, ...payload } });

async function repo(name: string, id: number | null, o: { addedAgo?: string; installed?: boolean; sticky?: boolean } = {}) {
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, installation_id, enabled, sticky_disk, added_at)
           VALUES (${org}, ${name}, ${id}, ${o.installed === false ? null : INST}, ${o.installed !== false}, ${o.sticky ?? true},
                   now() - ${o.addedAgo ?? '1 hour'}::interval)`;
}
const disks = () => pg`SELECT id, repo, repo_id, volume_id FROM runner_sticky_disks WHERE org_id = ${org} ORDER BY created_at, id`;
const rows = async () => (await pg`SELECT full_name, repo_id, enabled FROM runner_repos WHERE org_id = ${org}`)
  .map((r) => `${r.full_name}:${r.repo_id ?? '-'}:${r.enabled ? 'on' : 'off'}`).sort();

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  other = await makeOrg(pg);
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, account_id, link_method)
           VALUES (${INST}, ${org}, 'acme', 900, 'verified')`;
  setBackfillPause(async () => {});
  setFillPause(async () => {});
});
const TABLES = ['runner_abuse_flags', 'runner_sticky_leases', 'runner_sticky_disks', 'runner_spawn_failures', 'runner_vms', 'runner_jobs',
  'runner_runs', 'runner_webhook_deliveries', 'runner_repos'];
beforeEach(async () => {
  if (!DB_READY) return;
  for (const o of [org, other]) for (const t of TABLES) await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [o]);
  vols.clear(); volCalls.length = 0;
  resetRepoIdBackfill(); resetRepoIdFill();
});
afterAll(async () => {
  if (!DB_READY) return;
  for (const o of [org, other]) for (const t of TABLES) await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [o]);
  await pg`DELETE FROM runner_installations WHERE installation_id = ${INST}`;
  await cleanupOrg(pg, org);
  await cleanupOrg(pg, other);
  await pg.end();
});

// ── sticky disks ───────────────────────────────────────────────────────────

dbTest('a renamed repository keeps its disk and its opt-in; the disk, its copies and flags take the new name and the id', async () => {
  await repo('acme/app', 501);
  const first = (await leaseFor(org, { fullName: 'acme/app', repoId: 501 }, 'r1', fake))!;
  expect(first).not.toBeNull();
  const [d] = await disks();
  expect(d).toMatchObject({ repo: 'acme/app', repo_id: '501' });
  await pg`UPDATE runner_sticky_disks SET volume_id = ${first.volumeId} WHERE id = ${d.id}`;
  await pg`INSERT INTO runner_abuse_flags (id, org_id, sandbox_id, repo, label, kind, detail)
           VALUES ('raf_rid1', ${org}, 'sbx_rid1', 'acme/app', 'platinum-2vcpu-ubuntu-2404', 'cpu', 'test')`;

  await deliver('repository', { action: 'renamed', repository: ghRepo('acme/app2', 501), changes: { repository: { name: { from: 'app' } } } });
  expect(await rows()).toEqual(['acme/app2:501:on']);
  expect((await disks()).map((x) => [x.id, x.repo, x.repo_id])).toEqual([[d.id, 'acme/app2', '501']]);
  expect((await pg`SELECT repo, repo_id FROM runner_sticky_leases WHERE id = ${first.leaseId}`)[0]).toEqual({ repo: 'acme/app2', repo_id: '501' });
  expect((await pg`SELECT repo, repo_id FROM runner_abuse_flags WHERE id = 'raf_rid1'`)[0]).toEqual({ repo: 'acme/app2', repo_id: '501' });

  // The next VM forks the same disk's version, under the new name.
  const next = (await leaseFor(org, { fullName: 'acme/app2', repoId: 501 }, 'r2', fake))!;
  expect(volCalls.at(-1)).toBe(`fork ${first.volumeId}`);
  expect((await disks()).length).toBe(1);
  expect((await pg`SELECT disk_id FROM runner_sticky_leases WHERE id = ${next.leaseId}`)[0].disk_id).toBe(d.id);
});

dbTest('a job that started before a rename and ended after it is the disk\'s own repository; one of another id at the name is not', () => {
  const job = { repo: 'acme/app', repoId: 501, conclusion: 'success', completedAt: new Date(), event: 'push', headBranch: 'main', defaultBranch: 'main' };
  expect(refusal({ repo: 'acme/app2', repoId: 501 }, job)).toBeNull();
  expect(refusal({ repo: 'acme/app', repoId: 777 }, job)).toBe('the VM ran a job of acme/app, not acme/app');
  // Without an id on either side the name decides, as before ids.
  expect(refusal({ repo: 'acme/app', repoId: null }, { ...job, repoId: null })).toBeNull();
});

dbTest('a new repository at a deleted one\'s name gets its own row and an empty disk; the old row, disk and history are parked', async () => {
  await repo('acme/lib', 601);
  const old = (await leaseFor(org, { fullName: 'acme/lib', repoId: 601 }, 'r-old', fake))!;
  const [oldDisk] = await disks();
  await pg`UPDATE runner_sticky_disks SET volume_id = ${old.volumeId} WHERE id = ${oldDisk.id}`;
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at)
           VALUES (${org}, 61, 610, 'acme/lib', 'build', 'platinum-2vcpu-ubuntu-2404', 'completed', now() - interval '1 day')`;
  await deliver('repository', { action: 'deleted', repository: ghRepo('acme/lib', 601) });
  expect(await rows()).toEqual(['acme/lib:601:off']);

  // A different repository is created at the name and granted.
  await deliver('installation_repositories', { action: 'added', repository_selection: 'selected', repositories_added: [ghRepo('acme/lib', 602)], repositories_removed: [] });
  expect(await rows()).toEqual(['acme/lib:602:on', 'acme/lib~601:601:off']);
  expect((await pg`SELECT repo, repo_id FROM runner_jobs WHERE org_id = ${org} AND id = 61`)[0]).toEqual({ repo: 'acme/lib~601', repo_id: '601' });
  await pg`UPDATE runner_repos SET sticky_disk = true WHERE org_id = ${org} AND full_name = 'acme/lib'`;
  const fresh = (await leaseFor(org, { fullName: 'acme/lib', repoId: 602 }, 'r-new', fake))!;
  expect(volCalls.at(-1)).toStartWith('create ');                  // empty, never a fork of the old disk
  expect(vols.get(fresh.volumeId)!.from).toBeNull();
  expect((await disks()).map((x) => [x.repo, x.repo_id])).toEqual([['acme/lib~601', '601'], ['acme/lib', '602']]);
});

dbTest('a disk from before ids is claimed only if made after the repository\'s row; a repository without an id never mounts one recorded for an id', async () => {
  // acme/old's row is newer than the disk at its name: that disk was a previous holder's.
  await repo('acme/old', 701, { addedAgo: '1 minute' });
  await pg`INSERT INTO runner_sticky_disks (id, org_id, repo, key, volume_id, created_at)
           VALUES ('rsd_previous', ${org}, 'acme/old', 'default', 'fv_prev', now() - interval '1 day')`;
  await leaseFor(org, { fullName: 'acme/old', repoId: 701 }, 'r-a', fake);
  expect(volCalls.at(-1)).toStartWith('create ');
  expect((await pg`SELECT repo, repo_id FROM runner_sticky_disks WHERE id = 'rsd_previous'`)[0]).toEqual({ repo: 'acme/old~previous', repo_id: null });

  // acme/new's row is older than the disk: the disk is its own and takes the id.
  await repo('acme/new', 702, { addedAgo: '1 day' });
  await pg`INSERT INTO runner_sticky_disks (id, org_id, repo, key, volume_id, created_at)
           VALUES ('rsd_mine', ${org}, 'acme/new', 'default', 'fv_mine', now() - interval '1 hour')`;
  vols.set('fv_mine', { org, from: null });
  await leaseFor(org, { fullName: 'acme/new', repoId: 702 }, 'r-b', fake);
  expect(volCalls.at(-1)).toBe('fork fv_mine');
  expect((await pg`SELECT repo_id FROM runner_sticky_disks WHERE id = 'rsd_mine'`)[0].repo_id).toBe('702');

  // A repository whose id is not known yet: a disk recorded for an id at its name is not its.
  await repo('acme/noid', null);
  await pg`INSERT INTO runner_sticky_disks (id, org_id, repo, repo_id, key, volume_id) VALUES ('rsd_other', ${org}, 'acme/noid', 703, 'default', 'fv_other')`;
  expect(await leaseFor(org, 'acme/noid', 'r-c', fake)).toBeNull();
});

// ── rows by name never take over another repository ────────────────────────

dbTest('a repository renamed while this side was not told: its row at the name another repository now has is parked, then renamed by id', async () => {
  await repo('acme/svc', 801);
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, repo_id, label, runner_name, state)
           VALUES ('sbx_rid_svc', ${org}, 'acme/svc', 801, 'platinum-2vcpu-ubuntu-2404', 'r-svc', 'done')`;
  // GitHub lists another repository at acme/svc (801 is not in this listing).
  await deliver('installation_repositories', { action: 'added', repository_selection: 'selected', repositories_added: [ghRepo('acme/svc', 802)], repositories_removed: [] });
  expect(await rows()).toEqual(['acme/svc:802:on', 'acme/svc~801:801:on']);
  expect((await pg`SELECT repo FROM runner_vms WHERE sandbox_id = 'sbx_rid_svc'`)[0].repo).toBe('acme/svc~801');
  // 801 is reported under its new name: the parked row takes it, switch and history kept.
  await deliver('installation_repositories', { action: 'added', repository_selection: 'selected', repositories_added: [ghRepo('acme/svc-legacy', 801)], repositories_removed: [] });
  expect(await rows()).toEqual(['acme/svc-legacy:801:on', 'acme/svc:802:on']);
  expect((await pg`SELECT repo FROM runner_vms WHERE sandbox_id = 'sbx_rid_svc'`)[0].repo).toBe('acme/svc-legacy');
});

dbTest('one row per repository id in an org; a row GitHub answers for with an id another row has is left by name, not failed', async () => {
  await repo('acme/real', 811);
  const twin = await pg`INSERT INTO runner_repos (org_id, full_name, repo_id) VALUES (${org}, 'acme/twin', 811)`.then(() => null, (e: Error) => e.message);
  expect(twin).toMatch(/runner_repos_org_repo_id_key/);
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, installation_id) VALUES (${other}, 'acme/real', 811, NULL)`;   // another org: fine
  await repo('acme/alias', null);
  const out = await fillRepoRowIds({ ghFor: () => (async (_m: string, path: string) => {
    if (path === '/repos/acme/alias') return { id: 811, full_name: 'acme/alias', owner: { id: 900 } };
    throw new GitHubError(404, 'Not Found');
  }) as any });
  expect(out).toMatchObject({ filled: 0, unresolved: 1 });
  expect(await rows()).toEqual(['acme/alias:-:on', 'acme/real:811:on']);
});

// ── history ────────────────────────────────────────────────────────────────

dbTest('finished history takes its repository\'s id in batches; a row older than its name\'s row (a reused name) and another org\'s keep NULL', async () => {
  await repo('acme/h', 901, { addedAgo: '2 days' });
  const L = 'platinum-2vcpu-ubuntu-2404';
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, updated_at) VALUES
    (${org}, 91, 910, 'acme/h', 'a', ${L}, 'completed', now() - interval '1 day', now() - interval '1 day'),
    (${org}, 92, 920, 'acme/h', 'b', ${L}, 'completed', now() - interval '5 days', now() - interval '5 days'),
    (${other}, 93, 930, 'acme/h', 'c', ${L}, 'completed', now() - interval '1 day', now() - interval '1 day')`;
  await pg`INSERT INTO runner_runs (org_id, id, repo, workflow, status, created_at, updated_at)
           VALUES (${org}, 910, 'acme/h', 'CI', 'completed', now() - interval '1 day', now() - interval '1 day')`;
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, created_at)
           VALUES ('sbx_rid_h', ${org}, 'acme/h', ${L}, 'r-h', 'done', now() - interval '1 day')`;
  await pg`INSERT INTO runner_spawn_failures (id, org_id, repo, label, attempts, reason, failed_at)
           VALUES ('rsf_rid_h', ${org}, 'acme/h', ${L}, 1, 'x', now() - interval '1 day')`;
  await pg`INSERT INTO runner_abuse_flags (id, org_id, sandbox_id, repo, label, kind, detail, flagged_at)
           VALUES ('raf_rid_h', ${org}, 'sbx_rid_h', 'acme/h', ${L}, 'cpu', 'x', now() - interval '1 day')`;
  expect(await backfillRepoIds(HISTORY_TARGETS)).toBe(5);
  const ids = async (t: string, k: string, v: string | number) => (await pg.unsafe(`SELECT repo_id FROM ${t} WHERE ${k} = $1 AND org_id IN ($2, $3)`, [v, org, other]))[0]?.repo_id;
  expect(await ids('runner_jobs', 'id', 91)).toBe('901');
  expect(await ids('runner_jobs', 'id', 92)).toBeNull();          // older than acme/h's row: a previous holder's
  expect(await ids('runner_jobs', 'id', 93)).toBeNull();          // another org has no row for it
  expect(await ids('runner_runs', 'id', 910)).toBe('901');
  expect(await ids('runner_vms', 'sandbox_id', 'sbx_rid_h')).toBe('901');
  expect(await ids('runner_spawn_failures', 'id', 'rsf_rid_h')).toBe('901');
  expect(await ids('runner_abuse_flags', 'id', 'raf_rid_h')).toBe('901');
  // Idempotent: done, nothing more.
  expect(await backfillRepoIds(HISTORY_TARGETS)).toBe(0);
});

dbTest('usage by repository is one line per repository under its current name; a repository that had the name before is its own line', async () => {
  await repo('acme/u2', 951);
  const L = 'platinum-2vcpu-ubuntu-2404';
  const job = (id: number, name: string, rid: number | null) => pg`
    INSERT INTO runner_jobs (org_id, id, run_id, repo, repo_id, name, label, status, conclusion, created_at, started_at, completed_at)
    VALUES (${org}, ${id}, ${id}, ${name}, ${rid}, 'j', ${L}, 'completed', 'success', now() - interval '2 hours', now() - interval '2 hours', now() - interval '1 hour')`;
  await job(95, 'acme/u', 951);          // recorded under the old name, with the id
  await job(96, 'acme/u2', 951);
  await job(97, 'acme/u2', null);        // from before ids: its name's row
  await job(98, 'acme/u2', 999);         // another repository that had the name
  const u = await usage(org, '7d');
  const lines = u.by_repo.map((r: any) => [r.repo, r.repo_id, r.jobs]).sort((a: any, b: any) => String(a[1]).localeCompare(String(b[1])));
  expect(lines).toEqual([['acme/u2', 951, 3], ['acme/u2', 999, 1]]);
  expect(u.total.jobs).toBe(4);
});
