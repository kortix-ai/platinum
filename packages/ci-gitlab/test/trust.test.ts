// Who may choose a job's caches, who may update them, and which credential a
// job runs with. A job's variables (CUSTOM_ENV_*) are written by whoever can
// push a .gitlab-ci.yml, and GitLab lets a job's own variables override the
// predefined ones (CI_PROJECT_PATH_SLUG, CI_COMMIT_REF_PROTECTED, ...), so
// none of them can decide a cache's identity or a promotion. What can: the
// executor's own settings, and the claims of an OIDC token the API accepted.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockApi, type MockOptions } from './mockApi.ts';
import { BuildFailure, SystemFailure, cleanupStage, prepareStage, runStage, type Ctx } from '../src/stages.ts';
import { readState } from '../src/state.ts';

let api: MockApi;
let dir: string;
let err: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pt-gitlab-trust-')); err = ''; });
afterEach(() => {
  api?.stop();
  rmSync(dir, { recursive: true, force: true });
  rmSync(api.vmRoot, { recursive: true, force: true });
});

const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** A JWT-shaped token; the mock API accepts it by string equality, standing in for a verified exchange. */
export function idToken(claims: Record<string, unknown>): string {
  return `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u(claims)}.c2ln`;
}
const ACME_APP = { project_path: 'acme/app', project_id: '43', ref: 'main', ref_type: 'branch' };

function env(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const e: Record<string, string | undefined> = {
    PLATINUM_API_URL: api.url,
    PLATINUM_API_KEY: 'pt_test_key',
    PLATINUM_STATE_DIR: join(dir, 'state'),
    PLATINUM_GITLAB_HELPER_URL: 'none',
    PLATINUM_START_DOCKER: '0',
    PLATINUM_BUILDS_DIR: join(api.vmRoot, 'builds'),
    PLATINUM_CACHE_DIR: join(api.vmRoot, 'cache'),
    CUSTOM_ENV_CI_JOB_ID: '42',
    CUSTOM_ENV_CI_SERVER_HOST: 'gitlab.example.com',
    CUSTOM_ENV_CI_RUNNER_ID: '7',
    CUSTOM_ENV_CI_PROJECT_PATH_SLUG: 'acme-app',
    ...extra,
  };
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}

function ctx(e: Record<string, string>): Ctx {
  const dec = new TextDecoder();
  return {
    env: e,
    stdout: () => {},
    stderr: (b) => { err += typeof b === 'string' ? b : dec.decode(b); },
    sleep: async () => {},
  };
}

function script(body: string): string {
  const p = join(dir, `s-${Math.random().toString(36).slice(2)}`);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  return p;
}

const createdCaches = () => api.callsTo('POST', /^\/v1\/sandboxes$/).map((c) => c.body?.runner?.caches ?? []);
const finishes = () => api.callsTo('POST', /\/runner\/finish$/).map((c) => c.body);

/** prepare + a passing step_script + cleanup; returns what finish was told. */
async function passingJob(e: Record<string, string>): Promise<unknown> {
  await prepareStage(ctx(e));
  await runStage(ctx(e), script('true'), 'step_script');
  await cleanupStage(ctx(e));
  return finishes().at(-1);
}

function setup(opts: MockOptions = {}) { api = new MockApi(opts); }

describe('a job cannot choose another project\'s cache', () => {
  test('with the shared key, a job\'s cache list does not replace the operator\'s: prepare refuses it, nothing is created', async () => {
    setup();
    const e = env({ PLATINUM_RUNNER_CACHES: 'ops-deps:/ci-cache/deps', CUSTOM_ENV_PLATINUM_RUNNER_CACHES: 'other-project-deps:/ci-cache/deps' });
    await expect(prepareStage(ctx(e))).rejects.toThrow(/PLATINUM_JOB_CACHES/);
    expect(api.callsTo('POST', /^\/v1\/sandboxes$/)).toHaveLength(0);
  });

  test("with the shared key, {project} is not taken from the job's (overridable) CI_PROJECT_PATH_SLUG", async () => {
    setup();
    const e = env({ PLATINUM_RUNNER_CACHES: '{project}-deps:/ci-cache/deps', CUSTOM_ENV_CI_PROJECT_PATH_SLUG: 'victim-app' });
    await expect(prepareStage(ctx(e))).rejects.toThrow(/\{project\}/);
    expect(api.callsTo('POST', /^\/v1\/sandboxes$/)).toHaveLength(0);
  });

  test('a job may still turn caches off with none', async () => {
    setup();
    await prepareStage(ctx(env({ PLATINUM_RUNNER_CACHES: 'ops-deps:/d', CUSTOM_ENV_PLATINUM_RUNNER_CACHES: 'none' })));
    expect(createdCaches()).toEqual([[]]);
  });

  test('with OIDC, {project} comes from the verified token, not from the job variable', async () => {
    const tok = idToken(ACME_APP);
    setup({ oidc: { token: tok, key: 'pt_minted' } });
    const e = env({ PLATINUM_API_KEY: undefined, CUSTOM_ENV_PLATINUM_ID_TOKEN: tok, PLATINUM_RUNNER_CACHES: '{project}-deps:/d', CUSTOM_ENV_CI_PROJECT_PATH_SLUG: 'victim-app' });
    await prepareStage(ctx(e));
    expect(createdCaches()).toEqual([[{ tag: 'p43-deps', path: '/d' }]]);
  });

  test('{project} names one project only: two paths with the same GitLab slug get different caches', async () => {
    // GitLab's slug maps every non-alphanumeric to '-', so grp/sub/app and
    // grp/sub-app are both grp-sub-app: a slug-named cache would be shared by
    // two projects. The verified project id is unique.
    const tags: string[] = [];
    for (const [path, pid] of [['grp/sub/app', '101'], ['grp/sub-app', '202']] as const) {
      const tok = idToken({ project_path: path, project_id: pid, ref: 'main' });
      setup({ oidc: { token: tok, key: 'pt_minted' } });
      await prepareStage(ctx(env({ PLATINUM_API_KEY: undefined, CUSTOM_ENV_PLATINUM_ID_TOKEN: tok, PLATINUM_RUNNER_CACHES: '{project}-deps:/d' })));
      tags.push(createdCaches()[0]![0]!.tag);
      api.stop();
      rmSync(join(dir, 'state'), { recursive: true, force: true });
    }
    expect(tags).toEqual(['p101-deps', 'p202-deps']);
  });

  test('{project} needs the token\'s project_id: a token without one is refused before any VM', async () => {
    const tok = idToken({ project_path: 'acme/app', ref: 'main' });
    setup({ oidc: { token: tok, key: 'pt_minted' } });
    await expect(prepareStage(ctx(env({ PLATINUM_API_KEY: undefined, CUSTOM_ENV_PLATINUM_ID_TOKEN: tok, PLATINUM_RUNNER_CACHES: '{project}-deps:/d' })))).rejects.toThrow(/\{project\}/);
    expect(api.callsTo('POST', /^\/v1\/sandboxes$/)).toHaveLength(0);
  });

  test("PLATINUM_JOB_CACHES=project: a job adds caches namespaced to its verified project id, beside the operator's", async () => {
    const tok = idToken(ACME_APP);
    setup({ oidc: { token: tok, key: 'pt_minted' } });
    const e = env({
      PLATINUM_API_KEY: undefined, CUSTOM_ENV_PLATINUM_ID_TOKEN: tok, PLATINUM_JOB_CACHES: 'project',
      PLATINUM_RUNNER_CACHES: 'ops:/ops', CUSTOM_ENV_PLATINUM_RUNNER_CACHES: 'victim-deps:/n:5',
    });
    await prepareStage(ctx(e));
    expect(createdCaches()).toEqual([[{ tag: 'ops', path: '/ops' }, { tag: 'p43.victim-deps', path: '/n', size_gb: 5 }]]);
  });

  test('PLATINUM_JOB_CACHES=project needs a verified project: with the shared key the job\'s list is refused', async () => {
    setup();
    await expect(prepareStage(ctx(env({ PLATINUM_JOB_CACHES: 'project', CUSTOM_ENV_PLATINUM_RUNNER_CACHES: 'x:/x' })))).rejects.toThrow(/verified project/);
    expect(api.callsTo('POST', /^\/v1\/sandboxes$/)).toHaveLength(0);
  });

  test('PLATINUM_JOB_CACHES=any is the explicit opt-in to job-named org tags (still added to, not replacing, the operator list)', async () => {
    setup();
    await prepareStage(ctx(env({ PLATINUM_JOB_CACHES: 'any', PLATINUM_RUNNER_CACHES: 'ops:/ops', CUSTOM_ENV_PLATINUM_RUNNER_CACHES: 'shared:/s' })));
    expect(createdCaches()).toEqual([[{ tag: 'ops', path: '/ops' }, { tag: 'shared', path: '/s' }]]);
  });

  test('PLATINUM_CACHE_UNPROTECTED=none: a job not verified as protected mounts no cache', async () => {
    setup();
    await prepareStage(ctx(env({ PLATINUM_CACHE_UNPROTECTED: 'none', PLATINUM_RUNNER_CACHES: 'ops:/ops', CUSTOM_ENV_CI_COMMIT_REF_PROTECTED: 'true' })));
    expect(createdCaches()).toEqual([[]]);
    expect(err).toContain('not verified as protected');
  });
});

describe('promotion needs a protected ref, or the operator saying so', () => {
  test('by default a successful job on an unverified ref does not promote', async () => {
    setup();
    expect(await passingJob(env({ PLATINUM_RUNNER_CACHES: 'ops:/ops' }))).toEqual({ success: false });
    expect(err).toContain('not verified as protected');
  });

  test("the job's own CI_COMMIT_REF_PROTECTED=true is not evidence", async () => {
    setup();
    expect(await passingJob(env({ PLATINUM_CACHE_PROMOTE: 'protected', PLATINUM_RUNNER_CACHES: 'ops:/ops', CUSTOM_ENV_CI_COMMIT_REF_PROTECTED: 'true' }))).toEqual({ success: false });
  });

  test('a verified ref_protected claim promotes; a verified false does not', async () => {
    for (const [prot, want] of [['true', true], ['false', false]] as const) {
      const tok = idToken({ ...ACME_APP, ref_protected: prot });
      setup({ oidc: { token: tok, key: 'pt_minted' } });
      expect(await passingJob(env({ PLATINUM_API_KEY: undefined, CUSTOM_ENV_PLATINUM_ID_TOKEN: tok, PLATINUM_RUNNER_CACHES: 'ops:/ops' }))).toEqual({ success: want });
      api.stop();
    }
  });

  test('PLATINUM_PROTECTED_RUNNER=1 (a runner GitLab only gives protected refs) promotes', async () => {
    setup();
    expect(await passingJob(env({ PLATINUM_PROTECTED_RUNNER: '1', PLATINUM_RUNNER_CACHES: 'ops:/ops' }))).toEqual({ success: true });
  });

  test("a verified ref_protected=false is not overridden by PLATINUM_PROTECTED_RUNNER (a misregistered runner promotes nothing for that job)", async () => {
    const tok = idToken({ ...ACME_APP, ref_protected: 'false' });
    setup({ oidc: { token: tok, key: 'pt_minted' } });
    expect(await passingJob(env({ PLATINUM_API_KEY: undefined, CUSTOM_ENV_PLATINUM_ID_TOKEN: tok, PLATINUM_PROTECTED_RUNNER: '1', PLATINUM_RUNNER_CACHES: 'ops:/ops' }))).toEqual({ success: false });
  });

  test('PLATINUM_CACHE_PROMOTE=always is the explicit operator policy', async () => {
    setup();
    expect(await passingJob(env({ PLATINUM_CACHE_PROMOTE: 'always', PLATINUM_RUNNER_CACHES: 'ops:/ops' }))).toEqual({ success: true });
  });
});

describe('no static-key fallback after an OIDC refusal', () => {
  test('a refused token fails the job; the executor key is never used for it', async () => {
    setup({ oidc: { token: 'the-real-one', key: 'pt_minted' } });
    const e = env({ CUSTOM_ENV_PLATINUM_ID_TOKEN: idToken({ project_path: 'other/repo', project_id: '9' }) });
    await expect(prepareStage(ctx(e))).rejects.toBeInstanceOf(BuildFailure);
    expect(api.callsTo('POST', /^\/v1\/sandboxes$/)).toHaveLength(0);
    expect(api.calls.some((c) => c.headers.authorization === 'Bearer pt_test_key')).toBe(false);
    expect(readState(join(dir, 'state'), 'gitlab.example.com-7-42')).toBeNull();
  });

  test('an exchange that keeps failing (API down) is a system failure, still without the key', async () => {
    setup({ oidc: { token: 'x', key: 'pt_minted' }, exchangeStatus: 503 });
    const e = env({ CUSTOM_ENV_PLATINUM_ID_TOKEN: 'x' });
    await expect(prepareStage(ctx(e))).rejects.toBeInstanceOf(SystemFailure);
    expect(api.calls.some((c) => c.headers.authorization === 'Bearer pt_test_key')).toBe(false);
  });

  test("a job that authenticated with OIDC never runs a later stage with the executor's key", async () => {
    const tok = idToken(ACME_APP);
    setup({ oidc: { token: tok, key: 'pt_minted' } });
    const e = env({ CUSTOM_ENV_PLATINUM_ID_TOKEN: tok });
    await prepareStage(ctx(e));
    // The minted key vanished from the state file (or was never written): the stage fails rather than use the key.
    const st = readState(join(dir, 'state'), 'gitlab.example.com-7-42')!;
    writeFileSync(join(dir, 'state', 'gitlab.example.com-7-42.json'), JSON.stringify({ ...st, minted_key: null }));
    await expect(runStage(ctx(e), script('true'), 'step_script')).rejects.toBeInstanceOf(SystemFailure);
    expect(api.calls.some((c) => c.headers.authorization === 'Bearer pt_test_key')).toBe(false);
  });

  test('a job without a token uses the key the operator configured (omit the key to require OIDC)', async () => {
    setup();
    await prepareStage(ctx(env()));
    expect(api.callsTo('POST', /^\/v1\/sandboxes$/)[0]!.headers.authorization).toBe('Bearer pt_test_key');
  });
});
