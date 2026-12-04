// Sticky disks and debug shells against real Postgres: the lease rules (one
// fork per VM, only a copy of the current version is promoted, failures and foreign jobs
// discarded, replaced versions deleted), org isolation (another org never
// sees, forks, deletes or mounts a disk), the /v1/runners routes, and the
// shell's target and hold release. The volume layer is faked at the
// StickyVolumes boundary for the lease rules (it needs object storage), and
// real for the org checks of the volume calls themselves.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeSandbox, makeTemplate, cleanupOrg } from '../test/factories';
import { newVolumeId } from '../vol/paths';
import { CLEAN_STOP, MOUNT_PATH, leaseFor, bindLease, dropLease, settleSticky, deleteDisk, type StickyVolumes } from './sticky';
import { stickyVolumes } from './stickyVolumes';
import { releaseHold, shellTarget } from './debugShell';
import { runnersRoute } from '../api/runners';
import { resetRunnerTokens } from './github';
import { generateKeyPairSync } from 'crypto';
import { K, loadConfig, setConfig } from '../config';

const APP_KEYS = [K.RUNNERS_GITHUB_APP_ID, K.RUNNERS_GITHUB_APP_SLUG, K.RUNNERS_GITHUB_APP_PRIVATE_KEY,
  K.RUNNERS_GITHUB_APP_CLIENT_ID, K.RUNNERS_GITHUB_APP_CLIENT_SECRET];
async function configure(on: boolean) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const values = on ? ['Iv23stickytest', 'platinum-runners-test', privateKey, 'Iv1.test', 'client-secret'] : ['', '', '', '', ''];
  for (const [i, k] of APP_KEYS.entries()) await setConfig(k, values[i], 'sticky.int.test');
  await loadConfig();
  resetRunnerTokens();
}

const pg = intPg();
let orgA = '', orgB = '', tpl = '';
const REPO = 'acme/app';

// A volume layer that remembers whose each volume is and refuses another org's, as the real one does.
// cleanStop: the clean-stop marker's mtime; undefined is a VM that wrote one as it ended (now), null none.
type FakeVol = { org: string; from: string | null; mounted: boolean; deleted: boolean; cleanStop?: number | null };
const vols = new Map<string, FakeVol>();
const calls: string[] = [];
let n = 0;
const fake: StickyVolumes = {
  async create(orgId, name) { const id = `fv_${++n}`; vols.set(id, { org: orgId, from: null, mounted: false, deleted: false }); calls.push(`create ${orgId} ${name}`); return { id }; },
  async fork(orgId, src, name) {
    const s = vols.get(src);
    if (!s || s.org !== orgId || s.deleted) throw new Error(`volume ${src} is not this organization's`);
    const id = `fv_${++n}`; vols.set(id, { org: orgId, from: src, mounted: false, deleted: false }); calls.push(`fork ${orgId} ${src} ${name}`); return { id };
  },
  async remove(orgId, id) {
    const v = vols.get(id);
    if (!v || v.org !== orgId) return 'gone';
    if (v.mounted) return 'busy';
    v.deleted = true; return 'gone';
  },
  async mounted(orgId, id) { const v = vols.get(id); return !!v && v.org === orgId && v.mounted; },
  async fileMtime(orgId, id, path) {
    const v = vols.get(id);
    if (!v || v.org !== orgId || path !== CLEAN_STOP) return null;
    // A minute ahead: the lease's created_at is the database's clock, which can run ahead of this one.
    return v.cleanStop === undefined ? Date.now() + 60_000 : v.cleanStop;
  },
};

async function repoRow(org: string, repo: string, opts: { sticky?: boolean; enabled?: boolean; private?: boolean; defaultBranch?: string | null } = {}) {
  const def = opts.defaultBranch === undefined ? 'main' : opts.defaultBranch;
  await pg`INSERT INTO runner_repos (org_id, full_name, private, enabled, sticky_disk, default_branch)
           VALUES (${org}, ${repo}, ${opts.private ?? true}, ${opts.enabled ?? true}, ${opts.sticky ?? true}, ${def})
           ON CONFLICT (org_id, full_name) DO UPDATE SET private = EXCLUDED.private, enabled = EXCLUDED.enabled, sticky_disk = EXCLUDED.sticky_disk,
             default_branch = EXCLUDED.default_branch`;
}
let jobSeq = 1000;
/** A runner VM row that ran one job of `repo` (a push to main unless told), ended (done) unless `live`. */
async function vmWithJob(org: string, runnerName: string, repo: string, conclusion: string | null, completedAt: Date,
  opts: { event?: string; branch?: string; runBranchOnly?: boolean; live?: boolean; sandboxId?: string } = {}) {
  const job = ++jobSeq, branch = opts.branch ?? 'main';
  await pg`INSERT INTO runner_runs (org_id, id, repo, workflow, status, conclusion, event, head_branch, created_at)
           VALUES (${org}, ${job}, ${repo}, 'ci', 'completed', ${conclusion}, ${opts.event ?? 'push'}, ${branch}, now())`;
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, conclusion, head_branch, created_at, completed_at, runner_name)
           VALUES (${org}, ${job}, ${job}, ${repo}, 'build', 'platinum-2vcpu-ubuntu-2404', 'completed', ${conclusion},
                   ${opts.runBranchOnly ? null : branch}, now(), ${completedAt}, ${runnerName})`;
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, job_id)
           VALUES (${opts.sandboxId ?? `sbx_${runnerName}`}, ${org}, ${repo}, 'platinum-2vcpu-ubuntu-2404', ${runnerName}, ${opts.live ? 'busy' : 'done'}, ${job})`;
  return job;
}
const disk = async (org: string, repo = REPO) => (await pg`SELECT * FROM runner_sticky_disks WHERE org_id = ${org} AND repo = ${repo}`)[0];
const lease = async (id: string) => (await pg`SELECT * FROM runner_sticky_leases WHERE id = ${id}`)[0];

beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  tpl = await makeTemplate(pg);
});
afterAll(async () => {
  if (!DB_READY) return;
  await configure(false);
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM runner_sticky_leases WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_sticky_disks WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_vms WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_jobs WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_runs WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_repos WHERE org_id = ${org}`;
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg.end();
});

dbTest('a repository gets a disk only when it is enabled and opted in', async () => {
  await repoRow(orgA, 'acme/off', { sticky: false });
  await repoRow(orgA, 'acme/disabled', { sticky: true, enabled: false });
  expect(await leaseFor(orgA, 'acme/off', 'r-off', fake)).toBeNull();
  expect(await leaseFor(orgA, 'acme/disabled', 'r-dis', fake)).toBeNull();
  expect(await leaseFor(orgA, 'acme/unknown', 'r-unk', fake)).toBeNull();
  expect((await pg`SELECT 1 FROM runner_sticky_disks WHERE org_id = ${orgA}`).length).toBe(0);
});

dbTest('the first job gets a new volume, mounted optionally, and its success makes it the first version', async () => {
  await repoRow(orgA, REPO);
  const l = await leaseFor(orgA, REPO, 'r1', fake);
  expect(l).not.toBeNull();
  expect(l!.volumes).toEqual({ [MOUNT_PATH]: { volume: l!.volumeId, required: false } });
  expect(calls.at(-1)).toStartWith(`create ${orgA} runner-sticky-`);
  await bindLease(orgA, l!.leaseId, 'sbx_r1');
  expect((await lease(l!.leaseId)).state).toBe('leased');

  // Still running: nothing is decided.
  vols.get(l!.volumeId)!.mounted = true;
  await vmWithJob(orgA, 'r1', REPO, null, new Date(), { live: true });
  expect((await settleSticky(orgA, fake)).promoted).toBe(0);

  // Its VM ended, but the mount is still saving: still waits.
  await pg`UPDATE runner_vms SET state = 'done' WHERE runner_name = 'r1'`;
  await pg`UPDATE runner_jobs SET conclusion = 'success' WHERE org_id = ${orgA} AND runner_name = 'r1'`;
  expect((await settleSticky(orgA, fake)).promoted).toBe(0);

  vols.get(l!.volumeId)!.mounted = false;
  expect((await settleSticky(orgA, fake)).promoted).toBe(1);
  const d = await disk(orgA);
  expect(d.volume_id).toBe(l!.volumeId);
  expect(d.generation).toBe(1);
  expect((await lease(l!.leaseId)).state).toBe('current');
});

dbTest('two jobs at once each fork the same version; the first one promoted wins, whatever order they finished in', async () => {
  const v1 = (await disk(orgA)).volume_id;
  const x = (await leaseFor(orgA, REPO, 'rx', fake))!;
  const y = (await leaseFor(orgA, REPO, 'ry', fake))!;
  // Each VM has its own copy of v1; neither is v1.
  expect(x.volumeId).not.toBe(y.volumeId);
  expect(vols.get(x.volumeId)!.from).toBe(v1);
  expect(vols.get(y.volumeId)!.from).toBe(v1);
  // Both after the first version's job (which finished at the previous test).
  const t = Date.now() + 3_600_000;
  // Y finished first and is swept first: it becomes the version.
  await vmWithJob(orgA, 'ry', REPO, 'success', new Date(t - 60_000));
  expect((await settleSticky(orgA, fake)).promoted).toBe(1);
  expect((await disk(orgA)).volume_id).toBe(y.volumeId);
  // v1 was replaced: discarded and deleted.
  expect(vols.get(v1)!.deleted).toBe(true);
  // X finished after Y, but its copy is of v1, which Y's replaced: it never
  // replaces Y's (that would drop everything Y added).
  await vmWithJob(orgA, 'rx', REPO, 'success', new Date(t));
  expect((await settleSticky(orgA, fake)).promoted).toBe(0);
  expect((await disk(orgA)).volume_id).toBe(y.volumeId);
  expect((await disk(orgA)).generation).toBe(2);
  expect(await lease(x.leaseId)).toMatchObject({ state: 'discarded', reason: 'the disk moved on: this copy is of generation 1, the disk is at 2' });
  expect(vols.get(y.volumeId)!.deleted).toBe(false);

  // Z forked Y's version and finished later: it is the next version.
  const z = (await leaseFor(orgA, REPO, 'rz', fake))!;
  expect(vols.get(z.volumeId)!.from).toBe(y.volumeId);
  await vmWithJob(orgA, 'rz', REPO, 'success', new Date(t + 60_000));
  await settleSticky(orgA, fake);
  expect((await disk(orgA))).toMatchObject({ volume_id: z.volumeId, generation: 3 });
  expect(vols.get(y.volumeId)!.deleted).toBe(true);

  // W forked Z's version but its job's completion is before Z's (a clock
  // out of step): the completion-time guard still refuses it.
  const w = (await leaseFor(orgA, REPO, 'rw', fake))!;
  await vmWithJob(orgA, 'rw', REPO, 'success', new Date(t - 120_000));
  await settleSticky(orgA, fake);
  expect((await disk(orgA)).volume_id).toBe(z.volumeId);
  expect(await lease(w.leaseId)).toMatchObject({ state: 'discarded', reason: 'a job that finished later was kept' });
});

dbTest('a failed job, another repository\'s job, a pull request, another branch\'s push never write the disk', async () => {
  const cur = (await disk(orgA)).volume_id;
  const later = () => new Date(Date.now() + 86_400_000);
  const cases: Array<[string, () => Promise<number>, string]> = [
    ['rf', () => vmWithJob(orgA, 'rf', REPO, 'failure', new Date()), 'the job ended failure'],
    ['ro', () => vmWithJob(orgA, 'ro', 'acme/other', 'success', new Date()), 'the VM ran a job of acme/other, not acme/app'],
    // Each finished after the current version: only the rule refuses it.
    ['rpr', () => vmWithJob(orgA, 'rpr', REPO, 'success', later(), { event: 'pull_request', branch: 'main' }), 'a job of event pull_request may not write the disk'],
    ['rfe', () => vmWithJob(orgA, 'rfe', REPO, 'success', later(), { branch: 'feature' }), 'a job on feature, not the default branch main'],
    ['rfr', () => vmWithJob(orgA, 'rfr', REPO, 'success', later(), { branch: 'feature', runBranchOnly: true }), 'a job on feature, not the default branch main'],
    ['ric', () => vmWithJob(orgA, 'ric', REPO, 'success', later(), { event: 'issue_comment' }), 'a job of event issue_comment may not write the disk'],
  ];
  for (const [runner, run, why] of cases) {
    const l = (await leaseFor(orgA, REPO, runner, fake))!;
    await run();
    await settleSticky(orgA, fake);
    const row = await lease(l.leaseId);
    expect(row.state).toBe('discarded');
    expect(row.reason).toBe(why);
    expect(vols.get(l.volumeId)!.deleted).toBe(true);
  }
  await repoRow(orgA, 'acme/public', { private: false });
  const p = (await leaseFor(orgA, 'acme/public', 'rp', fake))!;
  await vmWithJob(orgA, 'rp', 'acme/public', 'success', new Date(), { event: 'pull_request' });
  await settleSticky(orgA, fake);
  expect((await lease(p.leaseId)).reason).toBe('a job of event pull_request may not write the disk');
  expect((await disk(orgA, 'acme/public')).volume_id).toBeNull();
  expect((await disk(orgA)).volume_id).toBe(cur);
  // A repository whose default branch is not known: nothing is promoted.
  await repoRow(orgA, 'acme/nodefault', { defaultBranch: null });
  const nd = (await leaseFor(orgA, 'acme/nodefault', 'rnd', fake))!;
  await vmWithJob(orgA, 'rnd', 'acme/nodefault', 'success', new Date());
  await settleSticky(orgA, fake);
  expect((await lease(nd.leaseId)).reason).toBe('the repository\'s default branch is not known');
  expect((await disk(orgA, 'acme/nodefault')).volume_id).toBeNull();
});

dbTest('a successful job\'s copy without a fresh clean-stop marker is never promoted', async () => {
  const cur = (await disk(orgA)).volume_id;
  // No marker: the VM was cut off before run-job.sh finished.
  const cut = (await leaseFor(orgA, REPO, 'r-cut', fake))!;
  vols.get(cut.volumeId)!.cleanStop = null;
  // A marker older than the copy: the one the forked version carried, not this VM's.
  const old = (await leaseFor(orgA, REPO, 'r-old', fake))!;
  vols.get(old.volumeId)!.cleanStop = (await lease(old.leaseId)).created_at.getTime() - 1_000;
  const t = Date.now() + 7_200_000;
  await vmWithJob(orgA, 'r-cut', REPO, 'success', new Date(t));
  await vmWithJob(orgA, 'r-old', REPO, 'success', new Date(t));
  await settleSticky(orgA, fake);
  expect((await lease(cut.leaseId))).toMatchObject({ state: 'discarded', reason: `the VM did not stop cleanly (no ${MOUNT_PATH}/${CLEAN_STOP})` });
  expect((await lease(old.leaseId))).toMatchObject({ state: 'discarded', reason: `the VM did not stop cleanly (${MOUNT_PATH}/${CLEAN_STOP} predates the copy)` });
  expect((await disk(orgA)).volume_id).toBe(cur);
});

dbTest('a copy whose VM never got it is deleted at once; a lease no VM ever ended is given up', async () => {
  const l = (await leaseFor(orgA, REPO, 'r-dropped', fake))!;
  await dropLease(orgA, l.leaseId, 'create failed');
  await settleSticky(orgA, fake);
  expect((await lease(l.leaseId)).state).toBe('discarded');
  const s = (await leaseFor(orgA, REPO, 'r-stale', fake))!;
  await settleSticky(orgA, fake, Date.now() + 16 * 60_000);
  expect((await lease(s.leaseId)).state).toBe('discarded');
  expect((await lease(s.leaseId)).reason).toBe('no runner VM has this copy');
});

dbTest('overlapping main jobs: a copy of a version the disk has moved past never replaces the newer one', async () => {
  const R = 'acme/overlap';
  await repoRow(orgA, R);
  const t = Date.now() + 10 * 3_600_000;
  // Generation 1.
  const first = (await leaseFor(orgA, R, 'ov-0', fake))!;
  await vmWithJob(orgA, 'ov-0', R, 'success', new Date(t));
  await settleSticky(orgA, fake);
  expect((await disk(orgA, R))).toMatchObject({ volume_id: first.volumeId, generation: 1 });

  // Three main pushes at once, each a fork of generation 1; a fourth VM (a
  // standby) forks it too and runs its job much later.
  const a = (await leaseFor(orgA, R, 'ov-a', fake))!;
  const b = (await leaseFor(orgA, R, 'ov-b', fake))!;
  const c = (await leaseFor(orgA, R, 'ov-c', fake))!;
  const standby = (await leaseFor(orgA, R, 'ov-s', fake))!;
  for (const l of [a, b, c, standby]) expect((await lease(l.leaseId)).base_generation).toBe(1);

  // A finishes first and becomes generation 2.
  await vmWithJob(orgA, 'ov-a', R, 'success', new Date(t + 60_000));
  await settleSticky(orgA, fake);
  expect((await disk(orgA, R))).toMatchObject({ volume_id: a.volumeId, generation: 2 });

  // B finished later, but its copy is of generation 1: it would throw away
  // everything A added. Discarded; A's version stays.
  await vmWithJob(orgA, 'ov-b', R, 'success', new Date(t + 120_000));
  await settleSticky(orgA, fake);
  expect((await disk(orgA, R))).toMatchObject({ volume_id: a.volumeId, generation: 2 });
  expect(await lease(b.leaseId)).toMatchObject({ state: 'discarded', reason: 'the disk moved on: this copy is of generation 1, the disk is at 2' });
  expect(vols.get(a.volumeId)!.deleted).toBe(false);

  // A job that forked A's version (generation 2) moves it on.
  const d = (await leaseFor(orgA, R, 'ov-d', fake))!;
  await vmWithJob(orgA, 'ov-d', R, 'success', new Date(t + 180_000));
  await settleSticky(orgA, fake);
  expect((await disk(orgA, R))).toMatchObject({ volume_id: d.volumeId, generation: 3 });

  // The standby's job and C finish last of all: both are copies of generation 1, two versions back.
  await vmWithJob(orgA, 'ov-s', R, 'success', new Date(t + 240_000));
  await vmWithJob(orgA, 'ov-c', R, 'success', new Date(t + 300_000));
  await settleSticky(orgA, fake);
  expect((await disk(orgA, R))).toMatchObject({ volume_id: d.volumeId, generation: 3 });
  for (const l of [standby, c]) expect(await lease(l.leaseId)).toMatchObject({ state: 'discarded', reason: 'the disk moved on: this copy is of generation 1, the disk is at 3' });
  expect(vols.get(d.volumeId)!.deleted).toBe(false);
});

dbTest('overlapping main jobs swept by overlapping sweeps: exactly one copy of a version becomes the next one', async () => {
  const R = 'acme/overlap-race';
  await repoRow(orgA, R);
  const t = Date.now() + 20 * 3_600_000;
  const base = (await leaseFor(orgA, R, 'or-0', fake))!;
  await vmWithJob(orgA, 'or-0', R, 'success', new Date(t));
  await settleSticky(orgA, fake);
  expect((await disk(orgA, R)).generation).toBe(1);
  for (let round = 0; round < 5; round++) {
    const gen = (await disk(orgA, R)).generation;
    const ls = await Promise.all([0, 1, 2, 3].map((i) => leaseFor(orgA, R, `or-${round}-${i}`, fake)));
    for (const [i, l] of ls.entries()) {
      expect(l).not.toBeNull();
      await vmWithJob(orgA, `or-${round}-${i}`, R, 'success', new Date(t + (round + 1) * 3_600_000 + i * 1_000));
    }
    // Two sweeps at once (two control-plane instances, or a slow pass overlapping the next).
    await Promise.all([settleSticky(orgA, fake), settleSticky(orgA, fake), settleSticky(orgA, fake)]);
    const after = await disk(orgA, R);
    expect(after.generation).toBe(gen + 1);
    const rows = await Promise.all(ls.map((l) => lease(l!.leaseId)));
    const kept = rows.filter((r) => r.state === 'current');
    expect(kept.length).toBe(1);
    expect(after.volume_id).toBe(kept[0].volume_id);
    for (const r of rows.filter((r) => r.state !== 'current')) {
      expect(r.reason).toBe(`the disk moved on: this copy is of generation ${gen}, the disk is at ${gen + 1}`);
    }
    expect(vols.get(after.volume_id)!.deleted).toBe(false);
  }
  expect(base.volumeId).not.toBe((await disk(orgA, R)).volume_id);
});

dbTest('org isolation: another org with a repository of the same name gets its own disk and never touches this one', async () => {
  const aDisk = await disk(orgA);
  await repoRow(orgB, REPO);
  const b = (await leaseFor(orgB, REPO, 'rb', fake))!;
  // A new volume of org B, not a fork of org A's version.
  expect(vols.get(b.volumeId)).toMatchObject({ org: orgB, from: null });
  expect((await disk(orgB)).id).not.toBe(aDisk.id);
  // Org B's sweep, deletes and reads never reach org A's rows.
  const aLeases = await pg`SELECT id, state, updated_at FROM runner_sticky_leases WHERE org_id = ${orgA} ORDER BY id`;
  await settleSticky(orgB, fake);
  expect(await deleteDisk(orgB, aDisk.id)).toBe(false);
  expect([...(await pg`SELECT id, state, updated_at FROM runner_sticky_leases WHERE org_id = ${orgA} ORDER BY id`)]).toEqual([...aLeases]);
  expect((await disk(orgA)).volume_id).toBe(aDisk.volume_id);
  // Even a disk row pointing at another org's volume cannot fork it.
  await pg`UPDATE runner_sticky_disks SET volume_id = ${aDisk.volume_id} WHERE org_id = ${orgB}`;
  expect(await leaseFor(orgB, REPO, 'rb2', fake)).toBeNull();
  expect(vols.get(aDisk.volume_id)!.deleted).toBe(false);
});

dbTest('the real volume calls refuse another org\'s volume', async () => {
  const id = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
           VALUES (${id}, ${orgA}, ${'sticky-iso-' + id.slice(-6).toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 2, 0)`;
  await expect(stickyVolumes.fork(orgB, id, 'stolen')).rejects.toThrow('is not this organization\'s');
  expect(await stickyVolumes.remove(orgB, id)).toBe('gone');
  expect(await stickyVolumes.mounted(orgB, id)).toBe(false);
  const [row] = await pg`SELECT deleted_at FROM volumes WHERE id = ${id}`;
  expect(row.deleted_at).toBeNull();
  // Its own org deletes it.
  expect(await stickyVolumes.remove(orgA, id)).toBe('gone');
  expect((await pg`SELECT deleted_at FROM volumes WHERE id = ${id}`)[0].deleted_at).not.toBeNull();
});

type Who = { orgId: string; orgRole: 'owner' | 'admin' | 'member'; scopes?: string[] };
const call = async (who: Who, method: string, path: string, body?: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { apiKeyId: null, role: 'org', ...who }); await next(); });
  app.route('/v1/runners', runnersRoute);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as any };
};

dbTest('routes: an org reads only its disks; only an owner or admin deletes one or changes the settings', async () => {
  // Without the runner App every route but the catalog answers 503.
  await configure(false);
  expect((await call({ orgId: orgA, orgRole: 'owner' }, 'GET', '/v1/runners/sticky')).body.code).toBe('runners_unconfigured');
  await configure(true);
  const a = await call({ orgId: orgA, orgRole: 'member' }, 'GET', '/v1/runners/sticky');
  expect(a.status).toBe(200);
  expect(a.body.disks.every((d: any) => d.repo && d.id)).toBe(true);
  const b = await call({ orgId: orgB, orgRole: 'owner' }, 'GET', '/v1/runners/sticky');
  const aIds = new Set(a.body.disks.map((d: any) => d.id));
  expect(b.body.disks.some((d: any) => aIds.has(d.id))).toBe(false);
  const target = a.body.disks.find((d: any) => d.repo === 'acme/public').id;
  expect((await call({ orgId: orgB, orgRole: 'owner' }, 'DELETE', `/v1/runners/sticky/disks/${target}`)).status).toBe(404);
  expect((await call({ orgId: orgA, orgRole: 'member' }, 'DELETE', `/v1/runners/sticky/disks/${target}`)).status).toBe(403);
  expect((await call({ orgId: orgA, orgRole: 'member' }, 'PATCH', `/v1/runners/repos/${REPO}`, { sticky_disk: false })).status).toBe(403);
  expect((await call({ orgId: orgA, orgRole: 'owner' }, 'PATCH', `/v1/runners/repos/${REPO}`, { debug_hold_minutes: 61 })).status).toBe(400);
  const ok = await call({ orgId: orgA, orgRole: 'owner' }, 'PATCH', `/v1/runners/repos/${REPO}`, { debug_hold_minutes: 15 });
  expect(ok.status).toBe(200);
  expect(ok.body).toMatchObject({ full_name: REPO, sticky_disk: true, debug_hold_minutes: 15, enabled: true });
  expect((await call({ orgId: orgA, orgRole: 'owner' }, 'DELETE', `/v1/runners/sticky/disks/${target}`)).status).toBe(200);
});

dbTest('deleting a disk discards its current version; the next job starts cold', async () => {
  const d = await disk(orgA);
  const cur = d.volume_id;
  expect(await deleteDisk(orgA, d.id)).toBe(true);
  await settleSticky(orgA, fake);
  expect(vols.get(cur)!.deleted).toBe(true);
  const l = (await leaseFor(orgA, REPO, 'r-cold', fake))!;
  expect(vols.get(l.volumeId)!.from).toBeNull();
});

dbTest('a debug shell opens on the org\'s live, running runner VM only, for an owner or admin, under the terminal\'s rules', async () => {
  const sbx = await makeSandbox(pg, { orgId: orgA, templateId: tpl }, { state: 'running' });
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, hold_until)
           VALUES (${sbx}, ${orgA}, ${REPO}, 'platinum-2vcpu-ubuntu-2404', 'r-shell', 'busy', ${new Date(Date.now() + 10 * 60_000)})`;
  const owner = { orgId: orgA, apiKeyId: null, role: 'org', orgRole: 'owner' } as any;
  const t = await shellTarget(owner, sbx);
  expect(t).toMatchObject({ sandbox_id: sbx, runner_name: 'r-shell', repo: REPO, terminal_path: `/v1/sandboxes/${sbx}/terminal` });
  expect(typeof t.api_url).toBe('string');
  // An owner or admin with a shell-capable credential; a member never (the VM's job holds its tokens and secrets).
  await expect(shellTarget({ ...owner, orgRole: 'admin' }, sbx)).resolves.toMatchObject({ sandbox_id: sbx });
  await expect(shellTarget({ ...owner, orgRole: 'member' }, sbx)).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  await expect(shellTarget({ ...owner, orgRole: 'member', apiKeyId: 'k', scopes: ['sandboxes:write'] }, sbx)).rejects.toMatchObject({ status: 403 });
  await configure(true);
  expect((await call({ orgId: orgA, orgRole: 'member' }, 'GET', `/v1/runners/vms/${sbx}/shell`)).status).toBe(403);
  const viaRoute = await call({ orgId: orgA, orgRole: 'owner' }, 'GET', `/v1/runners/vms/${sbx}/shell`);
  expect([viaRoute.status, viaRoute.body.sandbox_id]).toEqual([200, sbx]);
  // A read-only key, another org, a host credential: refused.
  await expect(shellTarget({ ...owner, apiKeyId: 'k', scopes: ['sandboxes:read'] }, sbx)).rejects.toMatchObject({ status: 403 });
  await expect(shellTarget({ ...owner, orgId: orgB }, sbx)).rejects.toMatchObject({ status: 404 });
  await expect(shellTarget({ ...owner, role: 'host' }, sbx)).rejects.toMatchObject({ status: 403 });
  // Another org's release does nothing; the org's own ends the hold.
  expect(await releaseHold({ ...owner, orgId: orgB }, sbx)).toBe(false);
  expect(await releaseHold(owner, sbx)).toBe(true);
  expect(await releaseHold(owner, sbx)).toBe(false);
  // Not running: 409; gone: 404.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sbx}`;
  await expect(shellTarget(owner, sbx)).rejects.toMatchObject({ status: 409 });
  await pg`UPDATE runner_vms SET state = 'done' WHERE sandbox_id = ${sbx}`;
  await expect(shellTarget(owner, sbx)).rejects.toMatchObject({ status: 404 });
});
