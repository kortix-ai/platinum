import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { url } from '../src/db/client';
import { DB_READY, dbTest } from '../src/test/integration';
import type { Result } from './runners-cutover';

// scripts/runners-cutover.ts end to end, against two scratch databases:
//   - the previous runner service's, built from its own migrations when
//     RUNNERS_SOURCE_CHECKOUT names a checkout of it (every
//     src/db/migrations and src/features/*/migrations file, in version order),
//     else from the tables and columns the cutover and the importer read;
//   - Platinum's, migrated by db:migrate plus the hand migrations in
//     apps/api/migrations (psql, as they are applied in production).
// One repository moves while another of the same org stays put: a dry run,
// a refusal while a job runs there, the cutover (through the previous
// service's API, a stand-in that writes its database), a re-run, a rollback.

const API = join(import.meta.dir, '..');
const tag = `${process.pid}_${Date.now().toString(36)}`;
const SRC_DB = `platinum_cutover_src_${tag}`;
const DST_DB = `platinum_cutover_dst_${tag}`;
const dbUrl = (name: string) => { const u = new URL(url); u.pathname = `/${name}`; return u.toString(); };

const ORG = `org_cut_${tag}`;
const REPO_ID = 9101, OTHER_ID = 9102;
const T = 1_760_000_000_000;
const SECRET = `cut-secret-${tag}`;

let admin: ReturnType<typeof postgres> | null = null;
let src: ReturnType<typeof postgres>;
let dst: ReturnType<typeof postgres>;
let fakeApi: ReturnType<typeof Bun.serve> | null = null;
let apiCalls = 0;

// Only the columns the cutover and the importer read, for a run without a checkout.
const SOURCE_DDL = `
CREATE TABLE orgs (id BIGSERIAL PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at BIGINT NOT NULL);
CREATE TABLE installations (id BIGINT PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), account_login TEXT NOT NULL,
  account_id BIGINT, account_type TEXT NOT NULL DEFAULT 'Organization', created_at BIGINT NOT NULL, suspended_at BIGINT);
CREATE TABLE repos (full_name TEXT PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), private BOOLEAN NOT NULL DEFAULT true,
  installation_id BIGINT, owner_type TEXT NOT NULL DEFAULT 'User', enabled BOOLEAN NOT NULL DEFAULT false, added_at BIGINT NOT NULL,
  repo_id BIGINT, owner_id BIGINT, default_branch TEXT);
CREATE TABLE repo_aliases (org_id BIGINT NOT NULL, full_name TEXT NOT NULL, repo_id BIGINT NOT NULL, retired_at BIGINT NOT NULL);
CREATE TABLE runs (id BIGINT PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), repo TEXT NOT NULL, workflow TEXT NOT NULL,
  run_number INT, run_attempt INT NOT NULL DEFAULT 1, event TEXT, title TEXT, actor TEXT, actor_avatar TEXT, head_branch TEXT,
  head_sha TEXT, pr_number INT, status TEXT NOT NULL, conclusion TEXT, html_url TEXT, created_at BIGINT NOT NULL, started_at BIGINT,
  completed_at BIGINT, updated_at BIGINT NOT NULL, repo_id BIGINT);
CREATE TABLE jobs (id BIGINT PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), run_id BIGINT NOT NULL, repo TEXT NOT NULL,
  workflow TEXT, name TEXT NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL, conclusion TEXT, html_url TEXT, head_branch TEXT,
  head_sha TEXT, created_at BIGINT NOT NULL, started_at BIGINT, completed_at BIGINT, runner_name TEXT, sandbox_id TEXT,
  updated_at BIGINT NOT NULL, seen_at BIGINT, seen_via TEXT, repo_id BIGINT);
CREATE TABLE runners (sandbox_id TEXT PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), repo TEXT NOT NULL, label TEXT NOT NULL,
  runner_name TEXT NOT NULL, state TEXT NOT NULL, created_at BIGINT NOT NULL, ready_at BIGINT, finished_at BIGINT, reason TEXT,
  job_id BIGINT, pool_requested TEXT, pool TEXT, gh_runner_id BIGINT, busy_at BIGINT, held_at BIGINT, decided_at BIGINT,
  create_requested_at BIGINT, running_at BIGINT, spawn_why TEXT, guest_vcpu INT, repo_id BIGINT);
CREATE TABLE spawn_failures (id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES orgs(id), t BIGINT NOT NULL, repo TEXT NOT NULL,
  label TEXT NOT NULL, sandbox_id TEXT, attempts INTEGER NOT NULL, reason TEXT NOT NULL, repo_id BIGINT);
CREATE TABLE events (id BIGSERIAL PRIMARY KEY, org_id BIGINT REFERENCES orgs(id), t BIGINT NOT NULL, level TEXT NOT NULL,
  msg TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}');
`;

const psql = Bun.which('psql');
function psqlFile(db: string, file: string, single: boolean) {
  const p = Bun.spawnSync([psql!, dbUrl(db), '-q', '-v', 'ON_ERROR_STOP=1', ...(single ? ['-1'] : []), '-f', file],
    { stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(`psql ${basename(file)}: ${p.stderr.toString().slice(0, 500)}`);
}

/** The previous service's migration files, in its version order (NNNN_name.sql, one global sequence). */
function sourceMigrations(root: string): string[] {
  const dirs = [join(root, 'src/db/migrations')];
  const features = join(root, 'src/features');
  if (existsSync(features)) {
    for (const d of readdirSync(features)) if (existsSync(join(features, d, 'migrations'))) dirs.push(join(features, d, 'migrations'));
  }
  return dirs.flatMap((d) => readdirSync(d).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).map((f) => join(d, f)))
    .sort((a, b) => basename(a).localeCompare(basename(b)));
}

type Run = { code: number; out: string; err: string; r: Result | null };
async function cutover(args: string[], extraEnv: Record<string, string> = {}, during?: () => Promise<void>): Promise<Run> {
  const env: Record<string, string | undefined> = { ...process.env, SOURCE_DATABASE_URL: dbUrl(SRC_DB), DATABASE_URL: dbUrl(DST_DB), ...extraEnv };
  for (const k of ['SOURCE_API_URL', 'SOURCE_API_COOKIE', 'SOURCE_API_ORG_HEADER']) if (!(k in extraEnv)) delete env[k];
  const p = Bun.spawn([process.execPath, 'scripts/runners-cutover.ts', ORG, String(REPO_ID), '--json', '--poll', '0.2', ...args],
    { cwd: API, env, stdout: 'pipe', stderr: 'pipe' });
  if (during) await during();
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  let r: Result | null = null;
  try { r = JSON.parse(out) as Result; } catch { console.error(`runners-cutover exited ${code}: ${err}`); }
  return { code, out, err, r };
}

/** Everything a run could change, on both sides. */
async function snapshot() {
  return {
    srcRepos: await src`SELECT full_name, enabled FROM repos ORDER BY full_name`,
    srcEvents: (await src`SELECT count(*)::int AS n FROM events`)[0]!.n,
    dst: Object.fromEntries(await Promise.all(
      ['runner_installations', 'runner_repos', 'runner_runs', 'runner_jobs', 'runner_vms', 'runner_spawn_failures', 'audit_events']
        .map(async (t) => [t, (await dst.unsafe(`SELECT count(*)::int AS n FROM ${t}`))[0]!.n as number]))),
    dstRepos: await dst`SELECT full_name, repo_id, enabled, installation_id FROM runner_repos ORDER BY full_name`,
  };
}
const srcEnabled = async (name: string) => (await src`SELECT enabled FROM repos WHERE full_name = ${name}`)[0]!.enabled as boolean;
const dstEnabled = async () => (await dst`SELECT enabled FROM runner_repos WHERE org_id = ${ORG} AND repo_id = ${REPO_ID}`)[0]!.enabled as boolean;

beforeAll(async () => {
  if (!DB_READY) return;
  admin = postgres(url, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${SRC_DB}`);
  await admin.unsafe(`CREATE DATABASE ${DST_DB}`);

  // Platinum: the versioned migrator, then the hand migrations (not the one-time auth cutover, which truncates).
  const mig = Bun.spawnSync([process.execPath, 'src/db/migrate.ts'], { cwd: API, env: { ...process.env, DATABASE_URL: dbUrl(DST_DB) }, stdout: 'pipe', stderr: 'pipe' });
  if (mig.exitCode !== 0) throw new Error(`migrate failed: ${mig.stderr.toString()}`);
  if (psql) {
    const hand = join(API, 'migrations');
    for (const f of readdirSync(hand).filter((f) => /^\d{4}-\d{2}-\d{2}-.+\.sql$/.test(f)).sort()) psqlFile(DST_DB, join(hand, f), false);
  } else {
    console.warn('[runners-cutover test] psql not found: the hand migrations in apps/api/migrations are not applied');
  }

  // The previous service: its own migrations when a checkout is named, else the columns read.
  const checkout = process.env.RUNNERS_SOURCE_CHECKOUT;
  if (checkout) {
    if (!psql) throw new Error('RUNNERS_SOURCE_CHECKOUT needs psql');
    const files = sourceMigrations(checkout);
    if (!files.length) throw new Error(`RUNNERS_SOURCE_CHECKOUT: no migrations under ${checkout}`);
    for (const f of files) psqlFile(SRC_DB, f, true);
  } else {
    const p = postgres(dbUrl(SRC_DB), { max: 1, onnotice: () => {} });
    await p.unsafe(SOURCE_DDL);
    await p.end();
  }
  src = postgres(dbUrl(SRC_DB), { max: 1, onnotice: () => {} });
  dst = postgres(dbUrl(DST_DB), { max: 1, onnotice: () => {}, types: { bigint: { to: 20, from: [20], serialize: String, parse: Number } } as never });

  await src.unsafe(`
    INSERT INTO orgs (id, slug, name, created_at) VALUES (1, 'acme', 'Acme', ${T});
    INSERT INTO installations (id, org_id, account_login, account_id, account_type, created_at) VALUES (201, 1, 'acme', 7001, 'Organization', ${T});
    INSERT INTO repos (full_name, org_id, private, installation_id, owner_type, enabled, added_at, repo_id, owner_id, default_branch) VALUES
      ('acme/app', 1, true, 201, 'Organization', true, ${T}, ${REPO_ID}, 7001, 'main'),
      ('acme/other', 1, true, 201, 'Organization', true, ${T}, ${OTHER_ID}, 7001, 'main');
    -- acme/app was called acme/legacy-app; history under that name is its history.
    INSERT INTO repo_aliases (org_id, full_name, repo_id, retired_at) VALUES (1, 'acme/legacy-app', ${REPO_ID}, ${T});
    INSERT INTO runs (id, org_id, repo, workflow, run_attempt, status, conclusion, created_at, updated_at, repo_id) VALUES
      (8001, 1, 'acme/app', 'ci', 1, 'in_progress', NULL, ${T + 100}, ${T + 100}, ${REPO_ID}),
      (8002, 1, 'acme/other', 'ci', 1, 'completed', 'success', ${T + 100}, ${T + 100}, ${OTHER_ID});
    INSERT INTO jobs (id, org_id, run_id, repo, name, label, status, conclusion, created_at, started_at, completed_at, runner_name, sandbox_id, updated_at, repo_id) VALUES
      (1, 1, 8001, 'acme/app', 'build', 'vulcan-4vcpu-ubuntu-2404', 'completed', 'success', ${T + 100}, ${T + 110}, ${T + 200}, 'rn-done', 'sb_done', ${T + 200}, ${REPO_ID}),
      (2, 1, 7000, 'acme/legacy-app', 'old', 'vulcan-2vcpu-ubuntu-2404', 'completed', 'success', ${T}, ${T}, ${T + 1}, NULL, NULL, ${T + 1}, NULL),
      (3, 1, 8001, 'acme/app', 'test', 'vulcan-4vcpu-ubuntu-2404', 'in_progress', NULL, ${T + 100}, ${T + 300}, NULL, 'rn-live', 'sb_live', ${T + 300}, ${REPO_ID}),
      (4, 1, 8001, 'acme/app', 'lint', 'vulcan-2vcpu-ubuntu-2404', 'queued', NULL, ${T + 100}, NULL, NULL, NULL, NULL, ${T + 100}, ${REPO_ID}),
      (5, 1, 8002, 'acme/other', 'build', 'vulcan-2vcpu-ubuntu-2404', 'completed', 'success', ${T + 100}, ${T + 100}, ${T + 150}, NULL, NULL, ${T + 150}, ${OTHER_ID});
    INSERT INTO runners (sandbox_id, org_id, repo, label, runner_name, state, created_at, ready_at, finished_at, job_id, busy_at, repo_id) VALUES
      ('sb_done', 1, 'acme/app', 'vulcan-4vcpu-ubuntu-2404', 'rn-done', 'done', ${T + 105}, ${T + 108}, ${T + 210}, 1, ${T + 110}, ${REPO_ID}),
      ('sb_live', 1, 'acme/app', 'vulcan-4vcpu-ubuntu-2404', 'rn-live', 'busy', ${T + 295}, ${T + 298}, NULL, 3, ${T + 300}, ${REPO_ID}),
      ('sb_other', 1, 'acme/other', 'vulcan-2vcpu-ubuntu-2404', 'rn-other', 'busy', ${T + 100}, ${T + 100}, NULL, NULL, NULL, ${OTHER_ID});
  `);

  // Platinum: the org linked the runner App's installation, which granted acme/app (off until the cutover).
  await dst`INSERT INTO bauth_organization (id, name, slug) VALUES (${ORG}, ${ORG}, ${ORG})`;
  await dst`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method) VALUES (301, ${ORG}, 'acme', 'verified')`;
  await dst`INSERT INTO runner_repos (org_id, full_name, repo_id, owner_type, installation_id, enabled)
            VALUES (${ORG}, 'acme/app', ${REPO_ID}, 'Organization', 301, false)`;

  // The previous service's repository switch, as its API does it: an org admin's session, the org named by a header.
  fakeApi = Bun.serve({
    port: 0,
    async fetch(req) {
      const m = /^\/api\/repos\/([^/]+)\/([^/]+)$/.exec(new URL(req.url).pathname);
      if (req.method !== 'PATCH' || !m) return new Response('not found', { status: 404 });
      if (req.headers.get('cookie') !== `session=${SECRET}` || req.headers.get('x-org') !== 'acme') return Response.json({ error: 'unauthorized' }, { status: 401 });
      apiCalls++;
      const { enabled } = await req.json() as { enabled: boolean };
      const r = await src`UPDATE repos SET enabled = ${!!enabled} WHERE full_name = ${`${decodeURIComponent(m[1]!)}/${decodeURIComponent(m[2]!)}`} AND org_id = 1`;
      return r.count ? Response.json({ ok: true }) : Response.json({ error: 'no such repository' }, { status: 404 });
    },
  });
}, 180_000);

afterAll(async () => {
  fakeApi?.stop(true);
  if (!admin) return;
  await Promise.all([src?.end(), dst?.end()]);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${SRC_DB} WITH (FORCE)`);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${DST_DB} WITH (FORCE)`);
  await admin.end();
});

dbTest('a dry run reads both sides, plans the cutover, and changes nothing', async () => {
  const before = await snapshot();
  const run = await cutover([]);
  expect(run.code).toBe(0);
  expect(run.r).toMatchObject({ action: 'cutover', mode: 'dry-run', outcome: 'would', switchVia: 'database' });
  expect(run.r!.before.source).toMatchObject({ repo: 'acme/app', org: '1', enabled: true, liveVms: 1, queuedJobs: 1, runningJobs: 1 });
  expect(run.r!.before.platinum).toMatchObject({ repo: 'acme/app', enabled: false, blocked: null, installation: '301' });
  // The scoped import's dry run: this repository's rows, under both its names, and nothing of acme/other.
  const t = run.r!.imports[0]!.tables;
  expect(t.runner_jobs).toMatchObject({ read: 4, insert: 4 });
  expect(t.runner_runs).toMatchObject({ read: 1, insert: 1 });
  expect(t.runner_vms).toMatchObject({ read: 2, insert: 1, skip: { 'live in the source (a later --since run imports it once finished)': 1 } });
  expect(t.runner_repos).toMatchObject({ read: 1, insert: 0, update: 1 });   // owner id and default branch from the source
  expect(t.runner_installations).toMatchObject({ read: 1, insert: 1 });
  expect(await snapshot()).toEqual(before);
}, 60_000);

dbTest('refuses while a job runs there: the previous service is switched back on and Platinum stays off', async () => {
  const run = await cutover(['--execute', '--wait-timeout', '1']);
  expect(run.code).toBe(3);
  expect(run.r).toMatchObject({ outcome: 'refused' });
  expect(run.r!.reason).toContain('1 live VM(s)');
  expect(run.r!.steps).toContain('switched acme/app off in the previous service');
  expect(run.r!.steps).toContain('switched acme/app back on in the previous service');
  expect(await srcEnabled('acme/app')).toBe(true);
  expect(await srcEnabled('acme/other')).toBe(true);
  expect(await dstEnabled()).toBe(false);
  // Its own switch's feed entries, off then on.
  expect((await src`SELECT msg FROM events ORDER BY id`).map((e) => e.msg)).toEqual(['repository disabled', 'repository enabled']);
}, 60_000);

dbTest('cuts over through the API: waits for the running job, imports, then switches Platinum on', async () => {
  const run = await cutover(['--execute', '--wait-timeout', '30'], {
    SOURCE_API_URL: `http://127.0.0.1:${fakeApi!.port}`, SOURCE_API_COOKIE: `session=${SECRET}`, SOURCE_API_ORG_HEADER: 'x-org: acme',
  }, async () => {
    // The job finishes on the previous service while the cutover waits (switched off there, still off in Platinum).
    for (let i = 0; i < 150 && await srcEnabled('acme/app'); i++) await Bun.sleep(100);
    await Bun.sleep(600);
    expect(await srcEnabled('acme/app')).toBe(false);
    expect(await dstEnabled()).toBe(false);
    await src`UPDATE runners SET state = 'done', finished_at = ${T + 400} WHERE sandbox_id = 'sb_live'`;
  });
  expect(run.code).toBe(0);
  expect(run.r).toMatchObject({ outcome: 'done', switchVia: 'api' });
  expect(apiCalls).toBe(1);
  expect(run.out + run.err).not.toContain(SECRET);
  expect(run.r!.after.source).toMatchObject({ enabled: false, liveVms: 0 });
  expect(run.r!.after.platinum).toMatchObject({ enabled: true, installation: '301' });
  expect(await srcEnabled('acme/other')).toBe(true);

  // Every row of acme/app, under both names; the queued job is Platinum's to run now; nothing of acme/other.
  expect((await dst`SELECT id, repo, status FROM runner_jobs WHERE org_id = ${ORG} ORDER BY id`).map((j) => [j.id, j.repo, j.status])).toEqual([
    [1, 'acme/app', 'completed'], [2, 'acme/legacy-app', 'completed'], [3, 'acme/app', 'in_progress'], [4, 'acme/app', 'queued'],
  ]);
  expect((await dst`SELECT sandbox_id FROM runner_vms ORDER BY sandbox_id`).map((v) => v.sandbox_id)).toEqual(['sb_done', 'sb_live']);
  expect(await dst`SELECT id FROM runner_runs`).toHaveLength(1);
  // The installation Platinum linked stays; the source's is imported beside it, as imported.
  expect([...await dst`SELECT installation_id, enabled FROM runner_repos WHERE org_id = ${ORG}`]).toEqual([{ installation_id: 301, enabled: true }]);
  expect((await dst`SELECT link_method FROM runner_installations WHERE installation_id = 201`)[0]).toEqual({ link_method: 'legacy' });
  expect([...await dst`SELECT resource_id, metadata FROM audit_events WHERE org_id = ${ORG} AND action = 'runner.repo.update'`]).toEqual([
    { resource_id: 'acme/app', metadata: { enabled: true, via: 'runners-cutover', repo_id: String(REPO_ID) } },
  ]);
}, 60_000);

dbTest('a re-run after the cutover changes nothing', async () => {
  const before = await snapshot();
  const run = await cutover(['--execute']);
  expect(run.code).toBe(0);
  expect(run.r).toMatchObject({ outcome: 'already' });
  for (const s of Object.values(run.r!.imports[0]!.tables)) expect([s.insert, s.update]).toEqual([0, 0]);
  expect(await snapshot()).toEqual(before);
}, 60_000);

dbTest('rolls back: off in Platinum, then on in the previous service; again is a no-op', async () => {
  const before = await snapshot();
  const dry = await cutover(['--rollback']);
  expect(dry.code).toBe(0);
  expect(dry.r).toMatchObject({ action: 'rollback', outcome: 'would' });
  expect(await snapshot()).toEqual(before);

  const run = await cutover(['--rollback', '--execute']);
  expect(run.code).toBe(0);
  expect(run.r).toMatchObject({ action: 'rollback', outcome: 'done' });
  expect(await dstEnabled()).toBe(false);
  expect(await srcEnabled('acme/app')).toBe(true);
  expect(await srcEnabled('acme/other')).toBe(true);

  const again = await cutover(['--rollback', '--execute']);
  expect(again.r).toMatchObject({ outcome: 'already' });
}, 60_000);
