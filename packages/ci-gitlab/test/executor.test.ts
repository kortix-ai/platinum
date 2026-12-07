import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockApi, type MockOptions } from './mockApi.ts';
import { BuildFailure, SystemFailure, cleanupStage, configStage, prepareStage, runStage, type Ctx } from '../src/stages.ts';
import { readState, statePath } from '../src/state.ts';
import { main } from '../src/main.ts';

let api: MockApi;
let dir: string;
let out: string;
let err: string;

function setup(opts: MockOptions = {}) {
  api = new MockApi(opts);
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-gitlab-exec-'));
  out = ''; err = '';
});
afterEach(() => {
  api?.stop();
  rmSync(dir, { recursive: true, force: true });
  rmSync(api.vmRoot, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}): Record<string, string> {
  return {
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
    CUSTOM_ENV_CI_PROJECT_PATH_SLUG: 'group-app',
    CUSTOM_ENV_CI_JOB_NAME: 'test',
    ...extra,
  };
}

function ctx(e: Record<string, string>, signal?: AbortSignal): Ctx {
  const dec = new TextDecoder();
  return {
    env: e,
    stdout: (b) => { out += typeof b === 'string' ? b : dec.decode(b); },
    stderr: (b) => { err += typeof b === 'string' ? b : dec.decode(b); },
    sleep: async () => {},
    signal,
  };
}

/** A GitLab-generated stage script, as gitlab-runner writes it to the host. */
function script(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/usr/bin/env bash\nset -eo pipefail\n${body}\n`);
  return p;
}

const jobKey = 'gitlab.example.com-7-42';

describe('lifecycle', () => {
  test('config prints the executor config', () => {
    setup();
    expect(configStage(ctx(env()))).toBe(0);
    const c = JSON.parse(out);
    expect(c).toMatchObject({ builds_dir_is_shared: false, driver: { name: 'platinum' }, shell: 'bash' });
    expect(c.builds_dir).toBe(join(api.vmRoot, 'builds'));
  });

  test('a passing job: create with the runner shorthand, run each stage, promote caches on finish', async () => {
    setup();
    // The operator's list, and a runner GitLab only gives protected refs, so a passing job promotes.
    const e = env({ PLATINUM_PROTECTED_RUNNER: '1', CUSTOM_ENV_PLATINUM_RUNNER_SIZE: '4vcpu', PLATINUM_RUNNER_CACHES: 'group-app-deps:/ci-cache/deps:10', CUSTOM_ENV_CI_JOB_TIMEOUT: '600' });
    expect(await prepareStage(ctx(e))).toBe(0);

    const create = api.callsTo('POST', /^\/v1\/sandboxes$/);
    expect(create).toHaveLength(1);
    expect(create[0]!.body).toEqual({
      name: 'gitlab-job-42',
      runner: { size: '4vcpu', image: 'ubuntu-2404', ttl_seconds: 1500, caches: [{ tag: 'group-app-deps', path: '/ci-cache/deps', size_gb: 10 }] },
    });
    expect(create[0]!.headers['idempotency-key']).toStartWith(`gitlab-${jobKey}-`);
    expect(create[0]!.headers.authorization).toBe('Bearer pt_test_key');
    expect(existsSync(join(api.vmRoot, 'builds'))).toBe(true);   // the prepare script ran
    expect(err).toContain('cache group-app-deps mounted at /ci-cache/deps');

    const st = readState(join(dir, 'state'), jobKey)!;
    expect(st.sandbox_id).toBe('sbx_1');
    expect(statSync(statePath(join(dir, 'state'), jobKey)).mode & 0o777).toBe(0o600);

    out = '';
    expect(await runStage(ctx(e), script('get_sources', 'echo fetching; echo warn >&2'), 'get_sources')).toBe(0);
    expect(await runStage(ctx(e), script('step_script', 'for i in 1 2 3; do echo "line $i"; done'), 'step_script')).toBe(0);
    expect(out).toBe('fetching\nline 1\nline 2\nline 3\n');
    expect(err).toContain('warn\n');
    // Each script is uploaded under the guest dir, then removed by the wrapper.
    const uploads = api.callsTo('PUT', /\/files$/).map((c) => c.query.path);
    expect(uploads.every((p) => p!.startsWith('/tmp/platinum-gitlab/'))).toBe(true);

    expect(await cleanupStage(ctx(e))).toBe(0);
    const fin = api.callsTo('POST', /\/runner\/finish$/);
    expect(fin).toHaveLength(1);
    expect(fin[0]!.body).toEqual({ success: true });
    expect(api.callsTo('DELETE', /^\/v1\/sandboxes\/sbx_1$/)).toHaveLength(0);
    expect(readState(join(dir, 'state'), jobKey)).toBeNull();
  });

  test('a failing step: build failure with the exit code, after_script still runs, caches discarded', async () => {
    setup();
    const e = env({ PLATINUM_PROTECTED_RUNNER: '1', PLATINUM_RUNNER_CACHES: 'c:/c' });
    await prepareStage(ctx(e));
    let caught: unknown;
    try { await runStage(ctx(e), script('s', 'echo before; exit 3'), 'step_script'); } catch (x) { caught = x; }
    expect(caught).toBeInstanceOf(BuildFailure);
    expect((caught as BuildFailure).exitCode).toBe(3);
    expect(await runStage(ctx(e), script('a', 'echo cleanup-ran'), 'after_script')).toBe(0);
    expect(out).toContain('cleanup-ran');
    await cleanupStage(ctx(e));
    expect(api.callsTo('POST', /\/runner\/finish$/)[0]!.body).toEqual({ success: false });
  });

  test('a failing after_script does not fail the job; an *_on_failure stage does', async () => {
    setup();
    const e = env({ PLATINUM_RUNNER_CACHES: 'c:/c' });
    await prepareStage(ctx(e));
    await runStage(ctx(e), script('s', 'true'), 'step_script');
    await expect(runStage(ctx(e), script('a', 'exit 1'), 'after_script')).rejects.toBeInstanceOf(BuildFailure);
    expect(readState(join(dir, 'state'), jobKey)!.failed).toBe(false);
    await runStage(ctx(e), script('u', 'true'), 'upload_artifacts_on_failure');
    expect(readState(join(dir, 'state'), jobKey)!.failed).toBe(true);
  });

  test('PLATINUM_CACHE_PROMOTE=protected discards caches unless the runner is a protected one', async () => {
    setup();
    for (const [prot, want] of [['0', false], ['1', true]] as const) {
      const e = env({ PLATINUM_CACHE_PROMOTE: 'protected', PLATINUM_PROTECTED_RUNNER: prot, PLATINUM_RUNNER_CACHES: 'c:/c' });
      await prepareStage(ctx(e));
      await runStage(ctx(e), script('s', 'true'), 'step_script');
      await cleanupStage(ctx(e));
      expect(api.callsTo('POST', /\/runner\/finish$/).at(-1)!.body).toEqual({ success: want });
    }
  });

  test('a job that never reached its script does not promote', async () => {
    setup();
    const e = env({ PLATINUM_PROTECTED_RUNNER: '1', PLATINUM_RUNNER_CACHES: 'c:/c' });
    await prepareStage(ctx(e));
    await runStage(ctx(e), script('g', 'true'), 'get_sources');
    await cleanupStage(ctx(e));
    expect(api.callsTo('POST', /\/runner\/finish$/)[0]!.body).toEqual({ success: false });
  });

  test('without caches, cleanup still ends the VM with finish', async () => {
    setup();
    const e = env({ PLATINUM_PROTECTED_RUNNER: '1' });
    await prepareStage(ctx(e));
    await runStage(ctx(e), script('s', 'true'), 'step_script');
    await cleanupStage(ctx(e));
    expect(api.callsTo('POST', /\/runner\/finish$/).map((c) => c.body)).toEqual([{ success: true }]);
    expect(api.sandboxes.get('sbx_1')!.deleted).toBe(true);
    expect(api.callsTo('DELETE', /^\/v1\/sandboxes\/sbx_1$/)).toHaveLength(0);
  });

  test('a finish that could not delete the VM is followed by a delete', async () => {
    setup({ finishStatus: 502 });
    const e = env();
    await prepareStage(ctx(e));
    await cleanupStage(ctx(e));
    expect(api.callsTo('POST', /\/runner\/finish$/)).toHaveLength(1);   // not retried
    expect(api.callsTo('DELETE', /^\/v1\/sandboxes\/sbx_1$/)).toHaveLength(1);
    expect(api.sandboxes.get('sbx_1')!.deleted).toBe(true);
  });

  test('a refused finish falls back to delete; a VM already gone is fine', async () => {
    setup({ finishStatus: 409 });
    const e = env({ PLATINUM_RUNNER_CACHES: 'c:/c' });
    await prepareStage(ctx(e));
    await cleanupStage(ctx(e));
    expect(api.callsTo('DELETE', /^\/v1\/sandboxes\/sbx_1$/)).toHaveLength(1);
    expect(err).toContain('deleting the VM without promoting');
    // cleanup again with no state: nothing to do
    expect(await cleanupStage(ctx(e))).toBe(0);
  });

  test('cleanup with no prepare is a no-op', async () => {
    setup();
    expect(await cleanupStage(ctx(env()))).toBe(0);
    expect(api.calls).toHaveLength(0);
  });
});

describe('prepare', () => {
  test('retries a busy API with the same idempotency key', async () => {
    setup({ createFailures: [429, 503, 502] });
    await prepareStage(ctx(env()));
    const creates = api.callsTo('POST', /^\/v1\/sandboxes$/);
    expect(creates).toHaveLength(4);
    expect(new Set(creates.map((c) => c.headers['idempotency-key'])).size).toBe(1);
    expect(api.sandboxes.size).toBe(1);
  });

  test('waits for a provisioning VM', async () => {
    setup({ createState: 'provisioning', getsUntilRunning: 3 });
    expect(await prepareStage(ctx(env()))).toBe(0);
    expect(api.callsTo('GET', /^\/v1\/sandboxes\/sbx_1$/)).toHaveLength(3);
  });

  test('a VM that fails to start is a system failure, and cleanup still deletes it', async () => {
    setup({ createState: 'provisioning', finalState: 'failed-start' });
    await expect(prepareStage(ctx(env()))).rejects.toBeInstanceOf(SystemFailure);
    await cleanupStage(ctx(env()));
    expect(api.callsTo('POST', /\/runner\/finish$/).map((c) => c.body)).toEqual([{ success: false }]);
    expect(api.sandboxes.get('sbx_1')!.deleted).toBe(true);
  });

  test('OIDC: the job token is exchanged and the minted key is used for the job', async () => {
    setup({ oidc: { token: 'jwt-abc', key: 'pt_minted' } });
    const { PLATINUM_API_KEY: _, ...noKey } = env();
    const e = { ...noKey, CUSTOM_ENV_PLATINUM_ID_TOKEN: 'jwt-abc' };
    await prepareStage(ctx(e));
    expect(api.callsTo('POST', /oidc\/exchange$/)[0]!.body).toEqual({ token: 'jwt-abc' });
    expect(api.callsTo('POST', /^\/v1\/sandboxes$/)[0]!.headers.authorization).toBe('Bearer pt_minted');
    await runStage(ctx(e), script('s', 'echo hi'), 'step_script');
    expect(api.callsTo('POST', /\/processes$/).at(-1)!.headers.authorization).toBe('Bearer pt_minted');
    await cleanupStage(ctx(e));
    expect(api.callsTo('POST', /\/runner\/finish$/)[0]!.headers.authorization).toBe('Bearer pt_minted');
  });

  test('OIDC: a minted key about to expire is renewed with the job token', async () => {
    setup({ oidc: { token: 'jwt-abc', key: 'pt_minted', ttlMs: 60_000 } });
    const { PLATINUM_API_KEY: _, ...noKey } = env();
    const e = { ...noKey, CUSTOM_ENV_PLATINUM_ID_TOKEN: 'jwt-abc' };
    await prepareStage(ctx(e));
    expect(api.exchanges).toBe(1);
    await runStage(ctx(e), script('s', 'true'), 'step_script');
    expect(api.exchanges).toBe(2);
    await cleanupStage(ctx(e));
  });

  test('OIDC: a refused exchange fails the job, with or without a key (no fallback)', async () => {
    setup({ oidc: { token: 'other', key: 'pt_minted' } });
    await expect(prepareStage(ctx(env({ CUSTOM_ENV_PLATINUM_ID_TOKEN: 'jwt-abc' })))).rejects.toThrow(/refused this job's OIDC token/);
    expect(api.callsTo('POST', /^\/v1\/sandboxes$/)).toHaveLength(0);
    const { PLATINUM_API_KEY: _, ...noKey } = env();
    await expect(prepareStage(ctx({ ...noKey, CUSTOM_ENV_CI_JOB_JWT_V2: 'jwt-abc' }))).rejects.toThrow(/refused this job's OIDC token/);
    // With a key, the CI_JOB_JWT_V2 older GitLab puts in every job is not used: the key is.
    await prepareStage(ctx(env({ CUSTOM_ENV_CI_JOB_JWT_V2: 'jwt-abc' })));
    expect(api.callsTo('POST', /^\/v1\/sandboxes$/)[0]!.headers.authorization).toBe('Bearer pt_test_key');
  });

  test('template mode: a plain sandbox shaped like the runner size, no caches', async () => {
    setup();
    await prepareStage(ctx(env({ PLATINUM_TEMPLATE: 'tpl_custom', PLATINUM_POOL: 'iolab', CUSTOM_ENV_PLATINUM_RUNNER_SIZE: '4vcpu' })));
    expect(api.callsTo('POST', /^\/v1\/sandboxes$/)[0]!.body).toEqual({
      name: 'gitlab-job-42', template: 'tpl_custom', cpu: 4, ram_mb: 16384, disk_gb: 45,
      ttl_seconds: 3600, auto_stop_minutes: 0, pool: 'iolab', pool_fallback: 'any',
    });
    await cleanupStage(ctx(env({ PLATINUM_TEMPLATE: 'tpl_custom' })));
    expect(api.callsTo('POST', /\/runner\/finish$/)).toHaveLength(0);
    expect(api.callsTo('DELETE', /^\/v1\/sandboxes\/sbx_1$/)).toHaveLength(1);
    await expect(prepareStage(ctx(env({ PLATINUM_TEMPLATE: 't', PLATINUM_RUNNER_CACHES: 'a:/a' })))).rejects.toThrow(/no named caches/);
    await expect(prepareStage(ctx(env({ PLATINUM_TEMPLATE: 't', CUSTOM_ENV_PLATINUM_RUNNER_CACHES: 'a:/a' })))).rejects.toThrow(/no named caches/);
  });

  test('follows the sandbox origin only when it is safe', async () => {
    setup({ apiUrlInResponse: 'https://evil.example' });
    await prepareStage(ctx(env()));
    expect(readState(join(dir, 'state'), jobKey)!.api_url).toBeNull();
  });

  test('a second prepare deletes the first attempt\'s VM and makes a new one', async () => {
    setup();
    await prepareStage(ctx(env()));
    await prepareStage(ctx(env()));
    expect(api.sandboxes.get('sbx_1')!.deleted).toBe(true);
    expect(readState(join(dir, 'state'), jobKey)!.sandbox_id).not.toBe('sbx_1');
  });
});

describe('run', () => {
  // A stage's start whose answer is lost may already be running: it is never
  // started a second time on a guess (a CI stage that runs twice).
  test('a start refused before it ran is retried with the same key; one process', async () => {
    setup();
    const e = env();
    await prepareStage(ctx(e));
    api.opts.startFailures = [503];
    const before = api.starts;
    expect(await runStage(ctx(e), script('s', 'echo once'), 'step_script')).toBe(0);
    const starts = api.callsTo('POST', /\/processes$/).slice(-2);
    expect(new Set(starts.map((c) => c.headers['idempotency-key'])).size).toBe(1);
    expect(starts[0]!.headers['idempotency-key']).toMatch(/^gitlab-step_script-/);
    expect(api.starts - before).toBe(1);
  });

  test('a start whose answer was lost is found running and followed, not started again', async () => {
    setup();
    const e = env();
    await prepareStage(ctx(e));
    api.opts.startFailures = ['lost'];
    const before = api.starts;
    out = '';
    expect(await runStage(ctx(e), script('s', 'echo once'), 'step_script')).toBe(0);
    expect(api.starts - before).toBe(1);
    expect(out).toContain('once');
  });

  test('found by its script path even under the API\'s argv prefix (env -u for unset keys)', async () => {
    setup({ argvPrefix: ['env', '-u', 'OLD_KEY'] });
    const e = env();
    await prepareStage(ctx(e));
    api.opts.startFailures = ['unknown'];   // started, and a keyed retry would only get 409
    const before = api.starts;
    expect(await runStage(ctx(e), script('s', 'echo once'), 'step_script')).toBe(0);
    expect(api.starts - before).toBe(1);
  });

  test('a lost start the API cannot place: retried with the key, answered the original handle', async () => {
    setup();
    const e = env();
    await prepareStage(ctx(e));
    api.opts.startFailures = ['lost'];
    api.procsHiddenFromList = true;     // the list does not show it (e.g. it cannot be read)
    const before = api.starts;
    expect(await runStage(ctx(e), script('s', 'echo once'), 'step_script')).toBe(0);
    expect(api.starts - before).toBe(1);
  });

  test('a lost start with no recorded outcome is a system failure, never a second run', async () => {
    setup();
    const e = env();
    await prepareStage(ctx(e));
    api.opts.startFailures = ['unknown'];
    api.procsHiddenFromList = true;
    const before = api.starts;
    await expect(runStage(ctx(e), script('s', 'echo once'), 'step_script')).rejects.toBeInstanceOf(SystemFailure);
    expect(api.starts - before).toBe(1);
  });

  test('an API that ignores start keys: an ambiguous start is a system failure, and what the retry started is killed', async () => {
    setup({ ignoreProcessKeys: true });
    const e = env();
    await prepareStage(ctx(e));
    api.opts.startFailures = ['lost'];
    api.procsHiddenFromList = true;
    await expect(runStage(ctx(e), script('s', 'echo once'), 'step_script')).rejects.toBeInstanceOf(SystemFailure);
    expect(api.callsTo('DELETE', /\/processes\/[^/]+$/)).toHaveLength(1);
  });

  test('output survives a torn stream: resumed from the offsets, nothing lost or repeated', async () => {
    setup({ cutStreamAfterBytes: 7 });
    const e = env();
    await prepareStage(ctx(e));
    out = '';
    await runStage(ctx(e), script('s', 'printf "%s\\n" alpha bravo charlie delta echo-foxtrot'), 'step_script');
    expect(out).toBe('alpha\nbravo\ncharlie\ndelta\necho-foxtrot\n');
  });

  test("the stream's duration cap is reopened, not treated as an exit", async () => {
    setup({ endBeforeExit: true });
    const e = env();
    await prepareStage(ctx(e));
    out = '';
    await runStage(ctx(e), script('s', 'echo done'), 'step_script');
    expect(out).toBe('done\n');
  });

  test('binary-safe output (base64 on the wire)', async () => {
    setup();
    const e = env();
    await prepareStage(ctx(e));
    out = '';
    await runStage(ctx(e), script('s', 'printf "h\\xc3\\xa9llo \\xe2\\x9c\\x93\\n"'), 'step_script');
    expect(out).toBe('héllo ✓\n');
  });

  test('a cancelled job TERMs the script in the VM', async () => {
    setup();
    const e = env();
    await prepareStage(ctx(e));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const t0 = Date.now();
    await expect(runStage(ctx(e, ac.signal), script('s', 'sleep 30'), 'step_script')).rejects.toBeInstanceOf(BuildFailure);
    expect(Date.now() - t0).toBeLessThan(10_000);
    const proc = [...api.procs.values()].at(-1)!;
    expect(proc.signals).toContain('TERM');
    expect(readState(join(dir, 'state'), jobKey)!.failed).toBe(true);
  });

  test('run without prepare is a system failure', async () => {
    setup();
    await expect(runStage(ctx(env()), script('s', 'true'), 'step_script')).rejects.toBeInstanceOf(SystemFailure);
  });
});

describe('main (exit codes as gitlab-runner reads them)', () => {
  const io = () => ({ stdout: (b: Uint8Array | string) => { out += String(b); }, stderr: (b: Uint8Array | string) => { err += typeof b === 'string' ? b : new TextDecoder().decode(b); } });

  test('build failure code + BUILD_EXIT_CODE_FILE, system failure code, --config file', async () => {
    setup();
    const codeFile = join(dir, 'exit-code');
    const cfg = join(dir, 'executor.env');
    const { PLATINUM_API_URL, PLATINUM_API_KEY, ...rest } = env();
    writeFileSync(cfg, `PLATINUM_API_URL=${PLATINUM_API_URL}\nPLATINUM_API_KEY="${PLATINUM_API_KEY}"\n`);
    const e = { ...rest, BUILD_FAILURE_EXIT_CODE: '11', SYSTEM_FAILURE_EXIT_CODE: '12', BUILD_EXIT_CODE_FILE: codeFile };
    expect(await main(['--config', cfg, 'prepare'], e, io())).toBe(0);
    expect(await main(['--config', cfg, 'run', script('s', 'exit 4'), 'step_script'], e, io())).toBe(11);
    expect(readFileSync(codeFile, 'utf8')).toBe('4');
    expect(await main(['--config', cfg, 'cleanup'], e, io())).toBe(0);
    expect(await main(['--config', cfg, 'run', script('s', 'true'), 'step_script'], e, io())).toBe(12);   // no VM any more
    expect(await main(['bogus'], e, io())).toBe(12);
  });

  test("a job asking above the ceiling: config still answers, prepare fails the job (not the system)", async () => {
    setup();
    const e = env({ PLATINUM_MAX_SIZE: '4vcpu', CUSTOM_ENV_PLATINUM_RUNNER_SIZE: '32vcpu', BUILD_FAILURE_EXIT_CODE: '11', SYSTEM_FAILURE_EXIT_CODE: '12' });
    expect(await main(['config'], e, io())).toBe(0);
    expect(JSON.parse(out).driver.name).toBe('platinum');
    expect(await main(['prepare'], e, io())).toBe(11);
    expect(err).toContain('ceiling');
    expect(api.calls).toHaveLength(0);
  });
});
