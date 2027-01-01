import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { url } from '../src/db/client';
import { DB_READY, dbTest } from '../src/test/integration';
import type { Summary } from './runners-import';

// scripts/runners-import.ts end to end: a scratch source database with the
// CI-runner service's tables (only the columns the importer reads), a scratch
// Platinum database migrated by the real migrator, two mapped tenants and one
// that is not, then: dry run, import, re-run, catch-up with --since.

const API = join(import.meta.dir, '..');
const tag = `${process.pid}_${Date.now().toString(36)}`;
const SRC_DB = `platinum_import_src_${tag}`;
const DST_DB = `platinum_import_dst_${tag}`;
const dbUrl = (name: string) => { const u = new URL(url); u.pathname = `/${name}`; return u.toString(); };

const ORG_A = `org_imp_a_${tag}`, ORG_B = `org_imp_b_${tag}`, ORG_OTHER = `org_imp_x_${tag}`;
const T = 1_760_000_000_000;   // source times are epoch ms
const iso = (msv: number) => new Date(msv).toISOString();

let admin: ReturnType<typeof postgres> | null = null;
let src: ReturnType<typeof postgres>;
let dst: ReturnType<typeof postgres>;
let mapFile = '';

const SOURCE_DDL = `
CREATE TABLE orgs (id BIGSERIAL PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
CREATE TABLE installations (id BIGINT PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), account_login TEXT NOT NULL,
  account_id BIGINT, account_type TEXT NOT NULL DEFAULT 'Organization', created_at BIGINT NOT NULL, suspended_at BIGINT);
CREATE TABLE installation_links (installation_id BIGINT PRIMARY KEY REFERENCES installations(id), org_id BIGINT NOT NULL,
  method TEXT NOT NULL, linked_by BIGINT, linked_at BIGINT NOT NULL, repository_selection TEXT, suspended_repos TEXT[] NOT NULL DEFAULT '{}');
CREATE TABLE repos (full_name TEXT PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), private BOOLEAN NOT NULL DEFAULT true,
  installation_id BIGINT, owner_type TEXT NOT NULL DEFAULT 'User', enabled BOOLEAN NOT NULL DEFAULT false, added_at BIGINT NOT NULL,
  repo_id BIGINT, owner_id BIGINT, default_branch TEXT);
CREATE TABLE runs (id BIGINT PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), repo TEXT NOT NULL, workflow TEXT NOT NULL,
  run_number INT, run_attempt INT NOT NULL DEFAULT 1, event TEXT, title TEXT, actor TEXT, actor_avatar TEXT, head_branch TEXT,
  head_sha TEXT, pr_number INT, status TEXT NOT NULL, conclusion TEXT, html_url TEXT, created_at BIGINT NOT NULL, started_at BIGINT,
  completed_at BIGINT, updated_at BIGINT NOT NULL);
CREATE TABLE jobs (id BIGINT PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), run_id BIGINT NOT NULL, repo TEXT NOT NULL,
  workflow TEXT, name TEXT NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL, conclusion TEXT, html_url TEXT, head_branch TEXT,
  head_sha TEXT, created_at BIGINT NOT NULL, started_at BIGINT, completed_at BIGINT, runner_name TEXT, sandbox_id TEXT,
  updated_at BIGINT NOT NULL, seen_at BIGINT, seen_via TEXT);
CREATE TABLE runners (sandbox_id TEXT PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), repo TEXT NOT NULL, label TEXT NOT NULL,
  runner_name TEXT NOT NULL, state TEXT NOT NULL, created_at BIGINT NOT NULL, ready_at BIGINT, finished_at BIGINT, reason TEXT,
  job_id BIGINT, pool_requested TEXT, pool TEXT, gh_runner_id BIGINT, busy_at BIGINT, held_at BIGINT, decided_at BIGINT,
  create_requested_at BIGINT, running_at BIGINT, spawn_why TEXT, guest_vcpu INT);
CREATE TABLE spawn_failures (id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), t BIGINT NOT NULL, repo TEXT NOT NULL,
  label TEXT NOT NULL, sandbox_id TEXT, attempts INTEGER NOT NULL, reason TEXT NOT NULL);
`;

async function importer(...args: string[]): Promise<Summary> {
  const p = Bun.spawn([process.execPath, 'scripts/runners-import.ts', '--orgs', mapFile, '--json', '--batch', '2', ...args], {
    cwd: API, env: { ...process.env, SOURCE_DATABASE_URL: dbUrl(SRC_DB), DATABASE_URL: dbUrl(DST_DB) }, stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`runners-import exited ${code}: ${err}`);
  return JSON.parse(out) as Summary;
}

const counts = async () => Object.fromEntries(await Promise.all(
  ['runner_installations', 'runner_repos', 'runner_runs', 'runner_jobs', 'runner_vms', 'runner_spawn_failures']
    .map(async (t) => [t, (await dst.unsafe(`SELECT count(*)::int AS n FROM ${t}`))[0]!.n as number])));

beforeAll(async () => {
  if (!DB_READY) return;
  admin = postgres(url, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${SRC_DB}`);
  await admin.unsafe(`CREATE DATABASE ${DST_DB}`);
  const mig = Bun.spawnSync([process.execPath, 'src/db/migrate.ts'], { cwd: API, env: { ...process.env, DATABASE_URL: dbUrl(DST_DB) }, stdout: 'pipe', stderr: 'pipe' });
  if (mig.exitCode !== 0) throw new Error(`migrate failed: ${mig.stderr.toString()}`);
  src = postgres(dbUrl(SRC_DB), { max: 1, onnotice: () => {} });
  // GitHub ids read back as numbers (they fit in 2^53).
  dst = postgres(dbUrl(DST_DB), { max: 1, onnotice: () => {}, types: { bigint: { to: 20, from: [20], serialize: String, parse: Number } } as never });

  for (const o of [ORG_A, ORG_B, ORG_OTHER]) await dst`INSERT INTO bauth_organization (id, name, slug) VALUES (${o}, ${o}, ${o})`;
  // Installation 104 is already linked to a different Platinum org.
  await dst`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method) VALUES (104, ${ORG_OTHER}, 'elsewhere', 'verified')`;

  await src.unsafe(SOURCE_DDL);
  await src.unsafe(`
    INSERT INTO orgs (id, slug, name) VALUES (1, 'alpha', 'Alpha'), (2, 'beta', 'Beta'), (3, 'gamma', 'Gamma');
    INSERT INTO installations VALUES (101, 1, 'alpha', 7001, 'Organization', ${T}, NULL), (102, 2, 'beta', 7002, 'User', ${T}, ${T + 5}),
      (103, 3, 'gamma', 7003, 'Organization', ${T}, NULL), (104, 1, 'alpha-two', 7004, 'Organization', ${T}, NULL);
    INSERT INTO installation_links VALUES (101, 1, 'verified', 42, ${T + 1}, 'selected', '{}'), (102, 2, 'legacy', NULL, ${T + 2}, 'all', '{beta/svc}');
    INSERT INTO repos VALUES
      ('alpha/web', 1, true, 101, 'Organization', true, ${T}, 501, 7001, 'main'),
      ('alpha/web~777', 1, true, 101, 'Organization', false, ${T}, 777, 7001, 'main'),
      ('alpha/lib', 1, false, 104, 'Organization', true, ${T}, 502, 7004, 'trunk'),
      ('beta/svc', 2, true, 102, 'User', false, ${T}, 503, 7002, 'main'),
      ('gamma/x', 3, true, 103, 'Organization', true, ${T}, 504, 7003, 'main');
    INSERT INTO runs VALUES
      (9001, 1, 'alpha/web', 'ci', 12, 1, 'push', 'fix it', 'ann', 'https://a/ann.png', 'main', 'aaa', NULL, 'completed', 'success',
       'https://gh/run/9001', ${T + 100}, ${T + 100}, ${T + 900}, ${T + 900}),
      (9002, 2, 'beta/svc', 'build', 3, 2, 'pull_request', 'pr', 'bob', NULL, 'feat', 'bbb', 7, 'in_progress', NULL, NULL,
       ${T + 200}, ${T + 200}, NULL, ${T + 300}),
      (9003, 3, 'gamma/x', 'ci', 1, 1, 'push', NULL, NULL, NULL, NULL, NULL, NULL, 'completed', 'failure', NULL, ${T}, NULL, ${T + 1}, ${T + 1});
    INSERT INTO jobs (id, org_id, run_id, repo, workflow, name, label, status, conclusion, html_url, head_branch, head_sha,
                      created_at, started_at, completed_at, runner_name, sandbox_id, updated_at, seen_at, seen_via) VALUES
      (1, 1, 9001, 'alpha/web', 'ci', 'test', 'vulcan-4vcpu-ubuntu-2404', 'completed', 'success', 'https://gh/job/1', 'main', 'aaa',
       ${T + 100}, ${T + 150}, ${T + 900}, 'rn-a1', 'sb_a1', ${T + 900}, ${T + 101}, 'webhook'),
      (2, 1, 9001, 'alpha/web', 'ci', 'lint', 'platinum-2vcpu-ubuntu-2404', 'in_progress', NULL, NULL, 'main', 'aaa',
       ${T + 100}, ${T + 160}, NULL, 'rn-a2', 'sb_a2', ${T + 160}, ${T + 102}, 'poll'),
      (3, 2, 9002, 'beta/svc', 'build', 'build', 'vulcan-8vcpu-ubuntu-2204', 'queued', NULL, NULL, 'feat', 'bbb',
       ${T + 200}, NULL, NULL, NULL, NULL, ${T + 200}, ${T + 201}, 'webhook'),
      (4, 3, 9003, 'gamma/x', 'ci', 'test', 'vulcan-2vcpu-ubuntu-2404', 'completed', 'failure', NULL, NULL, NULL,
       ${T}, ${T}, ${T + 1}, NULL, NULL, ${T + 1}, NULL, NULL);
    INSERT INTO runners (sandbox_id, org_id, repo, label, runner_name, state, created_at, ready_at, finished_at, reason, job_id,
                         pool_requested, pool, gh_runner_id, busy_at, held_at, decided_at, create_requested_at, running_at, spawn_why, guest_vcpu) VALUES
      ('sb_a1', 1, 'alpha/web', 'vulcan-4vcpu-ubuntu-2404', 'rn-a1', 'done', ${T + 110}, ${T + 140}, ${T + 950}, 'job done', 1,
       'fast', 'fast', 88001, ${T + 150}, NULL, ${T + 105}, ${T + 111}, ${T + 130}, 'webhook', 4),
      ('sb_a2', 1, 'alpha/web', 'platinum-2vcpu-ubuntu-2404', 'rn-a2', 'busy', ${T + 110}, ${T + 140}, NULL, NULL, 2,
       NULL, 'default', 88002, ${T + 160}, NULL, NULL, NULL, NULL, 'poll', NULL),
      ('pending:rn-a3', 1, 'alpha/web', 'vulcan-4vcpu-ubuntu-2404', 'rn-a3', 'failed', ${T + 110}, NULL, ${T + 120}, 'spawn failed', NULL,
       NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'warm', NULL),
      ('sb_b1', 2, 'beta/svc', 'vulcan-8vcpu-ubuntu-2204', 'rn-b1', 'failed', ${T + 210}, NULL, ${T + 260}, 'boot timeout', NULL,
       NULL, 'default', NULL, NULL, NULL, NULL, NULL, NULL, 'webhook', 8),
      ('sb_c1', 3, 'gamma/x', 'vulcan-2vcpu-ubuntu-2404', 'rn-c1', 'done', ${T}, NULL, ${T + 1}, NULL, 4,
       NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    INSERT INTO spawn_failures (id, org_id, t, repo, label, sandbox_id, attempts, reason) VALUES
      (1, 1, ${T + 120}, 'alpha/web', 'vulcan-4vcpu-ubuntu-2404', 'pending:rn-a3', 3, 'no capacity'),
      (2, 2, ${T + 260}, 'beta/svc', 'vulcan-8vcpu-ubuntu-2204', 'sb_b1', 1, 'boot timeout');
  `);
  mapFile = join(mkdtempSync(join(tmpdir(), 'runners-import-')), 'orgs.json');
  writeFileSync(mapFile, JSON.stringify({ 1: ORG_A, 2: ORG_B }));
}, 120_000);

afterAll(async () => {
  if (!admin) return;
  await Promise.all([src?.end(), dst?.end()]);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${SRC_DB} WITH (FORCE)`);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${DST_DB} WITH (FORCE)`);
  await admin.end();
});

dbTest('imports two tenants, skips what does not map, re-runs to no change, and catches up with --since', async () => {
  // A dry run reports and writes nothing.
  const before = await counts();
  const dry = await importer();
  expect(dry.mode).toBe('dry-run');
  expect(await counts()).toEqual(before);
  const t = dry.tables;
  expect(t.runner_installations).toMatchObject({ read: 4, insert: 2, update: 0,
    skip: { 'source org 3 not mapped': 1, 'its key is held by another Platinum org': 1 } });
  expect(t.runner_repos).toMatchObject({ read: 5, insert: 3,
    skip: { 'source org 3 not mapped': 1, 'parked rename row (name~id)': 1 },
    notes: {
      'its installation is not in the same Platinum org: imported unlinked': 1,
      'enabled in the source, imported disabled (switch on in Platinum when moved)': 2,
    },
    enabledInSource: [`${ORG_A} alpha/lib`, `${ORG_A} alpha/web`] });
  expect(t.runner_runs).toMatchObject({ read: 3, insert: 2, skip: { 'source org 3 not mapped': 1 } });
  expect(t.runner_jobs).toMatchObject({ read: 4, insert: 3, skip: { 'source org 3 not mapped': 1 } });
  expect(t.runner_vms).toMatchObject({ read: 5, insert: 2, skip: {
    'source org 3 not mapped': 1, 'live in the source (a later --since run imports it once finished)': 1, 'never got a sandbox (pending id)': 1 } });
  expect(t.runner_spawn_failures).toMatchObject({ read: 2, insert: 2 });

  // The import writes what the dry run said.
  const run1 = await importer('--execute');
  for (const [name, s] of Object.entries(dry.tables)) expect(run1.tables[name]).toEqual(s);
  expect(await counts()).toEqual({
    runner_installations: 3, runner_repos: 3, runner_runs: 2, runner_jobs: 3, runner_vms: 2, runner_spawn_failures: 2,
  });

  // Fields, times and org mapping.
  const [inst] = await dst`SELECT * FROM runner_installations WHERE installation_id = 101`;
  expect(inst).toMatchObject({ org_id: ORG_A, account_login: 'alpha', account_id: 7001, link_method: 'legacy', linked_by: null,
    repository_selection: 'selected' });
  expect(inst!.linked_at.toISOString()).toBe(iso(T + 1));
  const [b] = await dst`SELECT * FROM runner_installations WHERE installation_id = 102`;
  expect(b).toMatchObject({ org_id: ORG_B, account_type: 'User', suspended_repos: ['beta/svc'] });
  expect(b!.suspended_at.toISOString()).toBe(iso(T + 5));
  const [held] = await dst`SELECT org_id, account_login FROM runner_installations WHERE installation_id = 104`;
  expect(held).toEqual({ org_id: ORG_OTHER, account_login: 'elsewhere' });

  const repos = await dst`SELECT org_id, full_name, enabled, installation_id, repo_id, default_branch FROM runner_repos ORDER BY full_name`;
  expect(repos).toEqual([
    { org_id: ORG_A, full_name: 'alpha/lib', enabled: false, installation_id: null, repo_id: 502, default_branch: 'trunk' },
    // Enabled in the source, imported disabled: the cutover switches repositories on one by one.
    { org_id: ORG_A, full_name: 'alpha/web', enabled: false, installation_id: 101, repo_id: 501, default_branch: 'main' },
    { org_id: ORG_B, full_name: 'beta/svc', enabled: false, installation_id: 102, repo_id: 503, default_branch: 'main' },
  ]);

  const [job1] = await dst`SELECT * FROM runner_jobs WHERE id = 1`;
  expect(job1).toMatchObject({ org_id: ORG_A, run_id: 9001, label: 'vulcan-4vcpu-ubuntu-2404', status: 'completed', conclusion: 'success',
    runner_name: 'rn-a1', sandbox_id: 'sb_a1', seen_via: 'webhook' });
  expect([job1!.created_at, job1!.started_at, job1!.completed_at, job1!.seen_at].map((d: Date) => d.toISOString()))
    .toEqual([iso(T + 100), iso(T + 150), iso(T + 900), iso(T + 101)]);
  const [run2] = await dst`SELECT * FROM runner_runs WHERE id = 9002`;
  expect(run2).toMatchObject({ org_id: ORG_B, run_attempt: 2, pr_number: 7, status: 'in_progress', conclusion: null, completed_at: null });
  const [vm] = await dst`SELECT * FROM runner_vms WHERE sandbox_id = 'sb_a1'`;
  expect(vm).toMatchObject({ org_id: ORG_A, state: 'done', gh_runner_id: 88001, guest_vcpu: 4, pool: 'fast', spawn_why: 'webhook' });
  expect(vm!.finished_at.toISOString()).toBe(iso(T + 950));
  expect((await dst`SELECT id, org_id, failed_at FROM runner_spawn_failures ORDER BY id`).map((r) => [r.id, r.org_id, r.failed_at.toISOString()]))
    .toEqual([['rsf_import_1', ORG_A, iso(T + 120)], ['rsf_import_2', ORG_B, iso(T + 260)]]);

  // Org isolation: each Platinum org holds exactly its own tenant's rows; the unmapped tenant is nowhere.
  const byOrg = async (org: string) => (await dst`
    SELECT (SELECT array_agg(id ORDER BY id) FROM runner_jobs WHERE org_id = ${org}) AS jobs,
           (SELECT array_agg(id ORDER BY id) FROM runner_runs WHERE org_id = ${org}) AS runs,
           (SELECT array_agg(sandbox_id ORDER BY sandbox_id) FROM runner_vms WHERE org_id = ${org}) AS vms`)[0];
  expect(await byOrg(ORG_A)).toEqual({ jobs: [1, 2], runs: [9001], vms: ['sb_a1'] });
  expect(await byOrg(ORG_B)).toEqual({ jobs: [3], runs: [9002], vms: ['sb_b1'] });
  expect(await byOrg(ORG_OTHER)).toEqual({ jobs: null, runs: null, vms: null });
  expect((await dst`SELECT count(*)::int AS n FROM runner_repos WHERE full_name LIKE 'gamma/%'`)[0]!.n).toBe(0);

  // A re-run changes nothing.
  const after1 = await counts();
  const run2s = await importer('--execute');
  for (const s of Object.values(run2s.tables)) { expect(s.insert).toBe(0); expect(s.update).toBe(0); }
  expect(run2s.tables.runner_jobs!.unchanged).toBe(3);
  expect(await counts()).toEqual(after1);

  // A re-run never flips enabled: a repository switched on in Platinum stays on
  // (while its other fields still follow the source), and one the source
  // switches on stays off in Platinum.
  await dst`UPDATE runner_repos SET enabled = true WHERE org_id = ${ORG_A} AND full_name = 'alpha/web'`;
  await src.unsafe(`UPDATE repos SET default_branch = 'develop' WHERE full_name = 'alpha/web';
                    UPDATE repos SET enabled = true WHERE full_name = 'beta/svc'`);
  const flip = await importer('--execute');
  expect(flip.tables.runner_repos).toMatchObject({ insert: 0, update: 1 });
  expect(await dst`SELECT full_name, enabled, default_branch FROM runner_repos ORDER BY full_name`).toEqual([
    { full_name: 'alpha/lib', enabled: false, default_branch: 'trunk' },
    { full_name: 'alpha/web', enabled: true, default_branch: 'develop' },
    { full_name: 'beta/svc', enabled: false, default_branch: 'main' },
  ]);

  // A row Platinum wrote later is not overwritten by the older source copy.
  await dst`UPDATE runner_jobs SET conclusion = 'cancelled', updated_at = ${new Date(T + 10_000_000)} WHERE id = 1`;
  const run3 = await importer('--execute');
  expect(run3.tables.runner_jobs).toMatchObject({ insert: 0, update: 0, newer: 1 });
  expect((await dst`SELECT conclusion FROM runner_jobs WHERE id = 1`)[0]!.conclusion).toBe('cancelled');

  // The source keeps running: a job finishes, its VM is reaped, new rows arrive. --since catches up only those.
  const since = T + 1000;
  await src.unsafe(`
    UPDATE jobs SET status = 'completed', conclusion = 'success', completed_at = ${T + 2000}, updated_at = ${T + 2000} WHERE id = 2;
    UPDATE runners SET state = 'done', finished_at = ${T + 2100}, reason = 'job done' WHERE sandbox_id = 'sb_a2';
    INSERT INTO runs VALUES (9004, 2, 'beta/svc', 'build', 4, 1, 'push', 'next', 'bob', NULL, 'main', 'ccc', NULL, 'queued', NULL, NULL,
      ${T + 3000}, NULL, NULL, ${T + 3000});
    INSERT INTO jobs (id, org_id, run_id, repo, workflow, name, label, status, created_at, updated_at, seen_at, seen_via)
      VALUES (5, 2, 9004, 'beta/svc', 'build', 'build', 'vulcan-8vcpu-ubuntu-2204', 'queued', ${T + 3000}, ${T + 3000}, ${T + 3001}, 'webhook');
    INSERT INTO spawn_failures (id, org_id, t, repo, label, attempts, reason) VALUES (3, 2, ${T + 3100}, 'beta/svc', 'vulcan-8vcpu-ubuntu-2204', 2, 'no capacity');
  `);
  const dryCatch = await importer('--since', iso(since));
  expect(dryCatch.since).toBe(iso(since));
  const catchUp = await importer('--execute', '--since', String(since));
  expect(catchUp.tables).toEqual(dryCatch.tables);
  expect(catchUp.tables.runner_jobs).toMatchObject({ read: 2, insert: 1, update: 1 });
  expect(catchUp.tables.runner_runs).toMatchObject({ read: 1, insert: 1 });
  expect(catchUp.tables.runner_vms).toMatchObject({ read: 1, insert: 1, skip: {} });
  expect(catchUp.tables.runner_spawn_failures).toMatchObject({ read: 1, insert: 1 });
  expect(await counts()).toEqual({
    runner_installations: 3, runner_repos: 3, runner_runs: 3, runner_jobs: 4, runner_vms: 3, runner_spawn_failures: 3,
  });
  const [job2] = await dst`SELECT status, conclusion, completed_at FROM runner_jobs WHERE org_id = ${ORG_A} AND id = 2`;
  expect(job2).toMatchObject({ status: 'completed', conclusion: 'success' });
  expect(job2!.completed_at.toISOString()).toBe(iso(T + 2000));
  expect((await dst`SELECT org_id FROM runner_jobs WHERE id = 5`)[0]!.org_id).toBe(ORG_B);
  expect((await dst`SELECT state FROM runner_vms WHERE sandbox_id = 'sb_a2'`)[0]!.state).toBe('done');
}, 120_000);

dbTest('refuses a mapping that names a Platinum org that does not exist, and the same database twice', async () => {
  const bad = join(mkdtempSync(join(tmpdir(), 'runners-import-')), 'orgs.json');
  writeFileSync(bad, JSON.stringify({ 1: 'org_does_not_exist' }));
  const run = async (env: Record<string, string>, map: string) => {
    const p = Bun.spawn([process.execPath, 'scripts/runners-import.ts', '--orgs', map], { cwd: API, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    return { err, code };
  };
  const a = await run({ SOURCE_DATABASE_URL: dbUrl(SRC_DB), DATABASE_URL: dbUrl(DST_DB) }, bad);
  expect(a.code).toBe(2);
  expect(a.err).toContain('org_does_not_exist');
  // Same database under two spellings of its URL.
  const u = new URL(dbUrl(DST_DB)); u.searchParams.set('application_name', 'x');
  const b = await run({ SOURCE_DATABASE_URL: u.toString(), DATABASE_URL: dbUrl(DST_DB) }, mapFile);
  expect(b.code).toBe(2);
  expect(b.err).toContain('same database');
}, 60_000);

dbTest('a repository first imported takes its sticky disk and debug-hold settings from the source; an imported one keeps Platinum\'s', async () => {
  await src.unsafe(`
    CREATE TABLE org_settings (org_id BIGINT NOT NULL, feature TEXT NOT NULL, key TEXT NOT NULL, value JSONB NOT NULL, updated_at BIGINT NOT NULL,
      PRIMARY KEY (org_id, feature, key));
    CREATE TABLE sticky_repos (org_id BIGINT NOT NULL, repo TEXT NOT NULL, repo_id BIGINT, enabled BOOLEAN NOT NULL, updated_at BIGINT NOT NULL);
    -- alpha: opt-in sticky disks, failed jobs of the listed repository held 25 min.
    INSERT INTO org_settings VALUES (1, 'ssh', 'holdRepos', '"Alpha/Opted, id:999"', 0), (1, 'ssh', 'holdMinutes', '25', 0);
    -- beta: every repository gets a disk unless opted out; every failed job held, for the source's default 15 min.
    INSERT INTO org_settings VALUES (2, 'sticky', 'allRepos', 'true', 0), (2, 'ssh', 'holdOnFailure', 'true', 0), (2, 'ssh', 'holdMinutes', '500', 0);
    INSERT INTO sticky_repos VALUES (1, 'alpha/opted', 601, true, 0), (2, 'beta/out', 603, false, 0),
      (1, 'alpha/web', 501, true, 0);
    INSERT INTO repos VALUES
      ('alpha/opted', 1, true, 101, 'Organization', true, ${T}, 601, 7001, 'main'),
      ('alpha/plain', 1, true, 101, 'Organization', true, ${T}, 602, 7001, 'main'),
      ('beta/out', 2, true, 102, 'User', false, ${T}, 603, 7002, 'main'),
      ('beta/all', 2, true, 102, 'User', false, ${T}, 604, 7002, 'main');
  `);
  const run = await importer('--execute');
  expect(run.tables.runner_repos!.notes).toMatchObject({ 'sticky disk on in the source': 4, 'failed jobs held for a debug shell in the source': 4 });
  const rows = await dst`SELECT full_name, sticky_disk, debug_hold_minutes FROM runner_repos ORDER BY full_name`;
  expect(rows.map((r) => [r.full_name, r.sticky_disk, r.debug_hold_minutes])).toEqual([
    ['alpha/lib', false, 0],
    ['alpha/opted', true, 25],
    ['alpha/plain', false, 0],
    // Already in Platinum: its settings are Platinum's now, not the source's.
    ['alpha/web', false, 0],
    ['beta/all', true, 60],
    ['beta/out', false, 60],
    ['beta/svc', false, 0],
  ]);
}, 60_000);
