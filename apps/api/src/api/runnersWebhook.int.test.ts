// POST /v1/runners/webhook/github against real Postgres: the signature, the
// delivery receipt, how workflow_job deliveries become runner_jobs rows, and
// an installation's suspend and a repository's rename. The installation and
// its repositories are seeded as linking leaves them; the rest is real.

import { expect, beforeAll, afterAll } from 'bun:test';
import { createHash, createHmac } from 'crypto';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { K, loadConfig, setConfig } from '../config';
import { runnersWebhookHandler } from './runnersWebhook';
import { onRunnerWake, type RunnerWake } from '../runners/wake';

const pg = intPg();
const SECRET = 'whsec-runners-test';
const INST = 7101;
const LABEL = 'platinum-4vcpu-ubuntu-2404';

const app = new Hono();
app.post('/v1/runners/webhook/github', runnersWebhookHandler);

let n = 0;
const nextId = () => `dlv-${Date.now()}-${++n}`;
async function deliver(event: string, payload: unknown, o: { id?: string; secret?: string; sig?: string; body?: string } = {}) {
  const body = o.body ?? JSON.stringify(payload);
  const sig = o.sig ?? 'sha256=' + createHmac('sha256', o.secret ?? SECRET).update(body).digest('hex');
  const res = await app.request('/v1/runners/webhook/github', {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': o.id ?? nextId(), 'x-hub-signature-256': sig },
  });
  return { status: res.status, body: await res.json() as any };
}

const repository = (name: string, id: number) => ({ id, full_name: `acme/${name}`, name, private: true, owner: { id: 900, login: 'acme', type: 'Organization' } });
const job = (id: number, status: string, o: { labels?: string[]; repo?: string; repoId?: number; runner?: string } = {}) => ({
  action: status, installation: { id: INST }, repository: repository(o.repo ?? 'api', o.repoId ?? 11),
  workflow_job: {
    id, run_id: 500, name: 'test', workflow_name: 'CI', status, conclusion: status === 'completed' ? 'success' : null,
    labels: o.labels ?? [LABEL], html_url: `https://github.com/acme/api/actions/runs/500/job/${id}`, head_branch: 'main', head_sha: 'abc',
    created_at: '2026-11-15T10:00:00Z', started_at: status === 'queued' ? null : '2026-11-15T10:00:05Z',
    completed_at: status === 'completed' ? '2026-11-15T10:01:00Z' : null, runner_name: status === 'queued' ? null : (o.runner ?? 'runner-x'),
  },
});

let org = '';
const woken: RunnerWake[] = [];
let stopListening = () => {};

async function seed() {
  await pg`DELETE FROM runner_jobs WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_runs WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_vms WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_repos WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_installations WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_webhook_deliveries WHERE org_id = ${org}`;
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, account_id, link_method)
           VALUES (${INST}, ${org}, 'acme', 900, 'verified')`;
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, installation_id, enabled) VALUES
           (${org}, 'acme/api', 11, ${INST}, true), (${org}, 'acme/web', 12, ${INST}, true), (${org}, 'acme/off', 13, ${INST}, false)`;
  woken.length = 0;
}
const jobRow = async (id: number) => (await pg`SELECT repo, status, conclusion, seen_via, seen_at FROM runner_jobs WHERE org_id = ${org} AND id = ${id}`)[0];
const repos = async () => (await pg`SELECT full_name, enabled, installation_id FROM runner_repos WHERE org_id = ${org} ORDER BY full_name`)
  .map((r: any) => `${r.full_name}:${r.enabled ? 'on' : 'off'}:${r.installation_id ?? '-'}`);

async function configure(secret: string) {
  await setConfig(K.RUNNERS_GITHUB_APP_WEBHOOK_SECRET, secret, 'runnersWebhook.int.test');
  await loadConfig();
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  stopListening = onRunnerWake((j) => { if (j.orgId === org) woken.push(j); });
});
afterAll(async () => {
  stopListening();
  if (!DB_READY) return;
  await configure('');
  await pg`DELETE FROM runner_webhook_deliveries WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_jobs WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_runs WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_vms WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_repos WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_installations WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('only a delivery signed with the webhook secret is read', async () => {
  await configure('');
  expect((await deliver('workflow_job', job(1, 'queued'))).body.code).toBe('runners_unconfigured');
  await configure(SECRET);
  await seed();
  for (const o of [{ secret: 'wrong' }, { sig: '' }, { sig: 'sha256=00' }]) {
    const r = await deliver('workflow_job', job(1, 'queued'), o);
    expect(r.status).toBe(401);
  }
  expect(await jobRow(1)).toBeUndefined();
});

dbTest('a redelivery is acknowledged and changes nothing', async () => {
  await configure(SECRET);
  await seed();
  const id = nextId();
  const first = await deliver('workflow_job', job(2, 'queued'), { id });
  expect(first.body).toMatchObject({ ok: true, job: 2, status: 'queued' });
  const updated = async () => (await pg`SELECT updated_at FROM runner_jobs WHERE org_id = ${org} AND id = 2`)[0].updated_at.getTime();
  const before = await updated();
  const again = await deliver('workflow_job', job(2, 'queued'), { id });
  expect(again).toEqual({ status: 200, body: { ok: true, duplicate: true } });
  expect(await updated()).toBe(before);
  expect(woken.map((w) => w.jobId)).toEqual([2]);
  // The receipt is the signed body's hash.
  const key = `sha256:${createHash('sha256').update(JSON.stringify(job(2, 'queued'))).digest('hex')}`;
  expect((await pg`SELECT kind, action, job_id FROM runner_webhook_deliveries WHERE id = ${key}`)[0])
    .toMatchObject({ kind: 'workflow_job', action: 'queued' });
});

dbTest('a captured signed body resent under another event\'s header, or under a new delivery id, changes nothing', async () => {
  await configure(SECRET);
  await seed();
  // GitHub signed this as repository.deleted; the event header is not signed.
  const deleted = JSON.stringify({ action: 'deleted', installation: { id: INST }, repository: repository('off', 13) });
  expect((await deliver('installation', null, { body: deleted })).body).toEqual({ ok: true, ignored: 'payload does not match the installation event' });
  expect((await pg`SELECT count(*)::int AS n FROM runner_installations WHERE installation_id = ${INST}`)[0].n).toBe(1);
  expect(await repos()).toEqual([`acme/api:on:${INST}`, `acme/off:off:${INST}`, `acme/web:on:${INST}`]);
  // A workflow_job body as a repository event, a repository body as installation_repositories: refused alike.
  expect((await deliver('repository', { ...job(40, 'queued'), action: 'deleted' })).body.ignored).toBe('payload does not match the repository event');
  expect((await deliver('installation_repositories', { action: 'removed', installation: { id: INST }, repository: repository('api', 11) })).body.ignored)
    .toBe('payload does not match the installation_repositories event');
  expect(await repos()).toEqual([`acme/api:on:${INST}`, `acme/off:off:${INST}`, `acme/web:on:${INST}`]);

  // An old suspend, replayed after the unsuspend under a delivery id of the sender's choosing.
  const inst = { id: INST, account: { login: 'acme', id: 900, type: 'Organization' }, suspended_at: '2026-11-15T12:00:00Z' };
  const suspend = JSON.stringify({ action: 'suspend', installation: inst });
  expect((await deliver('installation', null, { body: suspend })).body).toMatchObject({ ok: true, event: 'installation', action: 'suspend' });
  await deliver('installation', { action: 'unsuspend', installation: { ...inst, suspended_at: null } });
  expect((await deliver('installation', null, { body: suspend, id: 'dlv-replayed-with-a-new-id' })).body).toEqual({ ok: true, duplicate: true });
  expect(await repos()).toEqual([`acme/api:on:${INST}`, `acme/off:off:${INST}`, `acme/web:on:${INST}`]);
});

dbTest('a job only moves forward, and each forward move wakes the controller once', async () => {
  await configure(SECRET);
  await seed();
  expect((await deliver('workflow_job', job(3, 'waiting'))).body.status).toBe('waiting');
  expect((await deliver('workflow_job', job(3, 'queued'))).body.status).toBe('queued');
  const seen = await jobRow(3);
  expect(seen).toMatchObject({ status: 'queued', seen_via: 'webhook' });
  expect((await deliver('workflow_job', job(3, 'completed'))).body.status).toBe('completed');
  // Late, out of order: neither moves the job back, nor wakes anything.
  expect((await deliver('workflow_job', job(3, 'in_progress'))).body.status).toBe('completed');
  // The queued delivery again, byte for byte (GitHub's duplicate, or a replay): dropped as a duplicate.
  expect((await deliver('workflow_job', job(3, 'queued'))).body).toEqual({ ok: true, duplicate: true });
  const row = await jobRow(3);
  expect(row).toMatchObject({ status: 'completed', conclusion: 'success', seen_via: 'webhook' });
  expect(row.seen_at.getTime()).toBe(seen.seen_at.getTime());
  // waiting wakes nothing; queued and completed each once; the late replays none.
  expect(woken).toEqual([
    { orgId: org, repo: 'acme/api', label: LABEL, jobId: 3, status: 'queued' },
    { orgId: org, repo: 'acme/api', label: LABEL, jobId: 3, status: 'completed' },
  ]);

  // Completed before it was ever seen queued: recorded, no sighting, and one wake (a runner may be spare).
  await deliver('workflow_job', job(4, 'completed'));
  expect(await jobRow(4)).toMatchObject({ status: 'completed', seen_via: null });
  expect(woken.map((w) => `${w.jobId}:${w.status}`)).toEqual(['3:queued', '3:completed', '4:completed']);
});

dbTest('a job for GitHub\'s own runners, or in a disabled repository, is ignored', async () => {
  await configure(SECRET);
  await seed();
  const hosted = await deliver('workflow_job', job(5, 'queued', { labels: ['ubuntu-latest', 'platinum-3vcpu-ubuntu-2404'] }));
  expect(hosted.body).toEqual({ ok: true, ignored: 'not a runner job' });
  const off = await deliver('workflow_job', job(6, 'queued', { repo: 'off', repoId: 13 }));
  expect(off.body).toEqual({ ok: true, ignored: 'repository not enabled' });
  const unlinked = await deliver('workflow_job', { ...job(7, 'queued'), installation: { id: INST + 1 } });
  expect(unlinked.body).toEqual({ ok: true, ignored: 'installation not linked' });
  for (const id of [5, 6, 7]) expect(await jobRow(id)).toBeUndefined();
  expect(woken).toEqual([]);
});

dbTest('a suspended installation switches its repositories off; unsuspending restores those', async () => {
  await configure(SECRET);
  await seed();
  const inst = { id: INST, account: { login: 'acme', id: 900, type: 'Organization' }, suspended_at: '2026-11-15T11:00:00Z' };
  expect((await deliver('installation', { action: 'suspend', installation: inst })).body).toMatchObject({ ok: true, event: 'installation' });
  expect(await repos()).toEqual([`acme/api:off:${INST}`, `acme/off:off:${INST}`, `acme/web:off:${INST}`]);
  expect((await pg`SELECT suspended_repos FROM runner_installations WHERE installation_id = ${INST}`)[0].suspended_repos.sort())
    .toEqual(['acme/api', 'acme/web']);
  expect((await deliver('workflow_job', job(8, 'queued'))).body).toEqual({ ok: true, ignored: 'repository not enabled' });

  await deliver('installation', { action: 'unsuspend', installation: { ...inst, suspended_at: null } });
  // The one switched off before the suspension stays off.
  expect(await repos()).toEqual([`acme/api:on:${INST}`, `acme/off:off:${INST}`, `acme/web:on:${INST}`]);
});

dbTest('a rename moves the repository and its jobs to the new name', async () => {
  await configure(SECRET);
  await seed();
  await deliver('workflow_job', job(9, 'queued'));
  const renamed = { ...repository('core', 11) };
  await deliver('repository', { action: 'renamed', installation: { id: INST }, repository: renamed, changes: { repository: { name: { from: 'api' } } } });
  expect(await repos()).toEqual([`acme/core:on:${INST}`, `acme/off:off:${INST}`, `acme/web:on:${INST}`]);
  expect((await jobRow(9)).repo).toBe('acme/core');
  // GitHub now reports the job under the new name; it is the same job.
  expect((await deliver('workflow_job', job(9, 'in_progress', { repo: 'core' }))).body.status).toBe('in_progress');
});

const run = (id: number, status: string) => ({
  action: status === 'completed' ? 'completed' : 'in_progress', installation: { id: INST }, repository: repository('api', 11),
  workflow_run: {
    id, name: 'CI', run_number: 1, run_attempt: 1, event: 'push', status, conclusion: status === 'completed' ? 'success' : null,
    head_branch: 'main', head_sha: 'abc', created_at: '2026-11-15T10:00:00Z', run_started_at: '2026-11-15T10:00:00Z',
    updated_at: '2026-11-15T10:02:00Z',
  },
});

dbTest('switching a repository off admits no new job, but one already recorded is followed to its end', async () => {
  await configure(SECRET);
  await seed();
  await deliver('workflow_job', job(20, 'queued'));
  await deliver('workflow_run', run(600, 'in_progress'));
  await pg`UPDATE runner_repos SET enabled = false WHERE org_id = ${org} AND full_name = 'acme/api'`;

  expect((await deliver('workflow_job', job(20, 'completed'))).body).toMatchObject({ ok: true, job: 20, status: 'completed' });
  expect(await jobRow(20)).toMatchObject({ status: 'completed', conclusion: 'success' });
  expect((await deliver('workflow_run', run(600, 'completed'))).body).toMatchObject({ ok: true, event: 'workflow_run' });
  expect((await pg`SELECT status, conclusion FROM runner_runs WHERE org_id = ${org} AND id = 600`)[0])
    .toMatchObject({ status: 'completed', conclusion: 'success' });

  expect((await deliver('workflow_job', job(21, 'queued'))).body).toEqual({ ok: true, ignored: 'repository not enabled' });
  expect((await deliver('workflow_run', run(601, 'in_progress'))).body).toEqual({ ok: true, ignored: 'repository not enabled' });
  expect(await jobRow(21)).toBeUndefined();
});

dbTest('a repository renamed while suspended is switched back on under its new name', async () => {
  await configure(SECRET);
  await seed();
  const inst = { id: INST, account: { login: 'acme', id: 900, type: 'Organization' }, suspended_at: '2026-11-15T11:00:00Z' };
  await deliver('installation', { action: 'suspend', installation: inst });
  await deliver('repository', { action: 'renamed', installation: { id: INST }, repository: repository('core', 11), changes: { repository: { name: { from: 'api' } } } });
  await deliver('installation', { action: 'unsuspend', installation: { ...inst, suspended_at: null } });
  expect(await repos()).toEqual([`acme/core:on:${INST}`, `acme/off:off:${INST}`, `acme/web:on:${INST}`]);
});

dbTest('a repository removed under a name this side never heard is still found by its id', async () => {
  await configure(SECRET);
  await seed();
  await deliver('installation_repositories', {
    action: 'removed', installation: { id: INST }, repository_selection: 'selected',
    repositories_added: [], repositories_removed: [{ id: 11, full_name: 'acme/core' }],
  });
  expect(await repos()).toEqual(['acme/api:off:-', `acme/off:off:${INST}`, `acme/web:on:${INST}`]);
});

dbTest('a job names the runner VM it ran on, though the VM was started for another of the org\'s repositories', async () => {
  await configure(SECRET);
  await seed();
  // An organization's runners serve all its repositories: this VM was started for acme/api.
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state)
           VALUES ('sbx_pool_1', ${org}, 'acme/api', ${LABEL}, 'runner-pool-1', 'idle'), ('pending:runner-pool-2', ${org}, 'acme/api', ${LABEL}, 'runner-pool-2', 'creating')`;
  await deliver('workflow_job', job(30, 'in_progress', { repo: 'web', repoId: 12, runner: 'runner-pool-1' }));
  expect((await pg`SELECT sandbox_id FROM runner_jobs WHERE org_id = ${org} AND id = 30`)[0].sandbox_id).toBe('sbx_pool_1');
  // A VM whose sandbox does not exist yet names none.
  await deliver('workflow_job', job(31, 'in_progress', { runner: 'runner-pool-2' }));
  expect((await pg`SELECT sandbox_id FROM runner_jobs WHERE org_id = ${org} AND id = 31`)[0].sandbox_id).toBeNull();
});

async function switchRunners(on: boolean) {
  await setConfig(K.RUNNERS_ENABLED, on, 'runnersWebhook.int.test');
  await loadConfig();
}

dbTest('switched off: no new job is admitted or woken, one already recorded still closes, and GitHub sees no error', async () => {
  await configure(SECRET);
  await seed();
  await deliver('workflow_job', job(30, 'queued'));
  await deliver('workflow_run', run(610, 'in_progress'));
  woken.length = 0;
  await switchRunners(false);
  try {
    const fresh = await deliver('workflow_job', job(31, 'queued'));
    expect(fresh).toEqual({ status: 200, body: { ok: true, ignored: 'runners are switched off' } });
    expect(await jobRow(31)).toBeUndefined();
    // A job already running on a runner VM is followed to its end, so its history closes.
    expect((await deliver('workflow_job', job(30, 'completed'))).body).toMatchObject({ ok: true, job: 30, status: 'completed' });
    expect((await deliver('workflow_run', run(610, 'completed'))).body).toMatchObject({ ok: true, event: 'workflow_run' });
    expect(woken).toEqual([]);
    // No secret on the deployment: still a 200, not the 503 a switched-on deployment answers.
    await configure('');
    expect(await deliver('workflow_job', job(32, 'queued'))).toEqual({ status: 200, body: { ok: true, ignored: 'runners are switched off' } });
  } finally {
    await switchRunners(true);
    await configure(SECRET);
  }
  // Back on without a restart: a new job is admitted and wakes the controller again.
  expect((await deliver('workflow_job', job(33, 'queued'))).body).toMatchObject({ ok: true, job: 33, status: 'queued' });
  expect(woken.map((w) => w.jobId)).toEqual([33]);
});

dbTest('by GitHub id first; a name is a fallback only for a row with no id, never for one holding another repository\'s id', async () => {
  await configure(SECRET);
  await seed();
  // A different repository (id 999) at the name a row with id 11 has: not that row.
  expect((await deliver('workflow_job', job(40, 'queued', { repo: 'api', repoId: 999 }))).body).toEqual({ ok: true, ignored: 'repository not enabled' });
  expect(await jobRow(40)).toBeUndefined();
  // The same id under a new name (a rename not heard of yet): the row by id.
  expect((await deliver('workflow_job', job(41, 'queued', { repo: 'api-renamed', repoId: 11 }))).body).toMatchObject({ job: 41, status: 'queued' });
  expect((await jobRow(41)).repo).toBe('acme/api');
  // A row from before ids were known: found by name, and it learns the id.
  await pg`UPDATE runner_repos SET repo_id = NULL WHERE org_id = ${org} AND full_name = 'acme/web'`;
  expect((await deliver('workflow_job', job(42, 'queued', { repo: 'web', repoId: 512 }))).body).toMatchObject({ job: 42 });
  expect(Number((await pg`SELECT repo_id FROM runner_repos WHERE org_id = ${org} AND full_name = 'acme/web'`)[0].repo_id)).toBe(512);
});

dbTest('a completed job expires its runner\'s test upload token and links its early uploads', async () => {
  await configure(SECRET);
  await seed();
  const now = Date.now();
  const expiry = async () => Number((await pg`SELECT expires_at FROM runner_test_tokens WHERE org_id = ${org}`)[0].expires_at);
  await pg`INSERT INTO runner_test_tokens (token_hash, org_id, repo, sandbox_id, runner_name, created_at, expires_at)
           VALUES (${`h-${now}`}, ${org}, 'acme/api', 'sbx-w', 'runner-w', ${now}, ${now + 86_400_000})`;
  await pg`INSERT INTO runner_test_uploads (org_id, repo, runner_name, format, sha256, bytes, created_at)
           VALUES (${org}, 'acme/api', 'runner-w', 'junit', 'x', 1, ${now})`;
  await deliver('workflow_job', job(43, 'in_progress', { runner: 'runner-w' }));
  expect(await expiry()).toBe(now + 86_400_000);
  await deliver('workflow_job', job(43, 'completed', { runner: 'runner-w' }));
  // Done after the delivery's answer, in two statements (ingest.ts expires the token, then links
  // the uploads): wait for BOTH. Waiting on the expiry alone read job_id before the second landed
  // (PR #3723's api-int, 2026-11-23: expected 43, received 0).
  const linked = async () => Number((await pg`SELECT job_id FROM runner_test_uploads WHERE org_id = ${org}`)[0].job_id);
  for (let i = 0; i < 150 && (await expiry() > now + 3_600_000 || await linked() !== 43); i++) await Bun.sleep(20);
  expect(await expiry()).toBeLessThan(now + 3_600_000);
  expect(await linked()).toBe(43);
  await pg`DELETE FROM runner_test_uploads WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_test_tokens WHERE org_id = ${org}`;
});

dbTest('jobs and runs record GitHub\'s repository id, from the row or the delivery; a row without one learns it unless another row has it', async () => {
  await configure(SECRET);
  await seed();
  await deliver('workflow_job', job(31, 'queued'));
  await deliver('workflow_run', run(531, 'in_progress'));
  expect((await pg`SELECT repo_id FROM runner_jobs WHERE org_id = ${org} AND id = 31`)[0].repo_id).toBe('11');
  expect((await pg`SELECT repo_id FROM runner_runs WHERE org_id = ${org} AND id = 531`)[0].repo_id).toBe('11');
  // A row from before ids: matched by name, it learns the id with the job...
  await pg`UPDATE runner_repos SET repo_id = NULL WHERE org_id = ${org} AND full_name = 'acme/web'`;
  await deliver('workflow_job', job(32, 'queued', { repo: 'web', repoId: 12 }));
  expect((await pg`SELECT repo_id FROM runner_repos WHERE org_id = ${org} AND full_name = 'acme/web'`)[0].repo_id).toBe('12');
  expect((await pg`SELECT repo_id FROM runner_jobs WHERE org_id = ${org} AND id = 32`)[0].repo_id).toBe('12');
  // ...but never one another row of the org already has (one row per repository).
  await pg`UPDATE runner_repos SET repo_id = NULL WHERE org_id = ${org} AND full_name = 'acme/web'`;
  await pg`UPDATE runner_jobs SET repo = 'acme/web' WHERE org_id = ${org} AND id = 31`;
  await deliver('workflow_job', job(31, 'in_progress', { repo: 'web', repoId: 11 }));
  expect((await pg`SELECT repo_id FROM runner_repos WHERE org_id = ${org} AND full_name = 'acme/web'`)[0].repo_id).toBeNull();
});
