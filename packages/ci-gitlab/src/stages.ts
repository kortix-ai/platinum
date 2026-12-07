// The four custom-executor stages.
//
//   config   prints the executor's JSON config (builds/cache dirs, driver).
//   prepare  authenticates (the job's OIDC token, or else the executor's key;
//            never the key after a token was refused), works out the job's
//            caches from what is verified about it, creates the job's runner
//            VM, waits for it to run, and readies it (dirs, gitlab-runner
//            helper, dockerd).
//   run      uploads one GitLab-generated script and runs it as a managed
//            process, streaming its output; called once per sub-stage
//            (get_sources, step_script, after_script, upload_artifacts_*, ...).
//   cleanup  finishes the VM: caches are promoted when the job succeeded and
//            the promote policy allows it (by default: only a ref verified as
//            protected), discarded otherwise; the VM is deleted either way.
//
// Exit codes follow gitlab-runner's contract: BUILD_FAILURE_EXIT_CODE when the
// job's own script failed, SYSTEM_FAILURE_EXIT_CODE when the executor could
// not do its part (the API, the VM).

import { readFileSync } from 'node:fs';
import { ApiError, PlatinumApi, TransportError, pinnableOrigin, type FetchFn } from './api.ts';
import { ConfigError, jobIdentity, loadSettings, resolveCaches, shapeFor, type CacheSpec, type Env, type JobIdentity, type Settings } from './settings.ts';
import { newState, readState, removeState, updateState, writeState, type JobState } from './state.ts';

export const DRIVER_VERSION = '0.1.0';

export type Ctx = {
  env: Env;
  fetch?: FetchFn;
  stdout: (b: Uint8Array | string) => void;
  stderr: (b: Uint8Array | string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Aborted when gitlab-runner cancels the job (SIGTERM/SIGINT to this process). */
  signal?: AbortSignal;
  readHostFile?: (p: string) => Uint8Array;
};

/** The job's script failed: gitlab-runner reports a job failure. */
export class BuildFailure extends Error {
  constructor(message: string, readonly exitCode: number | null = null) { super(message); }
}
/** The executor failed (API, VM, transport): gitlab-runner reports a system failure. */
export class SystemFailure extends Error {}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const TERMINAL_STATES = new Set(['failed-start', 'deleted', 'lost', 'stopped', 'archived']);
const STREAM_MAX_FAILURES = 12;
const GUEST_DIR = '/tmp/platinum-gitlab';

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function log(ctx: Ctx, msg: string): void {
  ctx.stderr(`\x1b[36;1m[platinum]\x1b[0m ${msg}\n`);
}

function isRetryable(e: unknown): boolean {
  return e instanceof TransportError || (e instanceof ApiError && RETRYABLE_STATUS.has(e.status));
}

/** Runs `fn` until it succeeds, a non-retryable error, the deadline, or `maxAttempts`. */
async function withRetry<T>(ctx: Ctx, what: string, deadline: number, fn: () => Promise<T>, maxAttempts = Infinity): Promise<T> {
  const sleep = ctx.sleep ?? defaultSleep;
  let attempt = 0;
  for (;;) {
    try { return await fn(); }
    catch (e) {
      if (ctx.signal?.aborted) throw e;
      if (!isRetryable(e)) throw e;
      const hinted = e instanceof ApiError ? e.retryAfterMs : null;
      const wait = Math.min(hinted ?? Math.min(1000 * 2 ** attempt, 15_000), 30_000);
      if (Date.now() + wait >= deadline || attempt + 1 >= maxAttempts) throw e;
      attempt++;
      if (attempt === 1 || attempt % 5 === 0) log(ctx, `${what}: ${(e as Error).message}; retrying`);
      await sleep(wait);
    }
  }
}

// ── config ─────────────────────────────────────────────────────────────

export function configStage(ctx: Ctx): number {
  // A job variable this executor refuses (a size above the ceiling, a bad
  // cache spec) is the job's mistake: it is reported by prepare as a job
  // failure, not here, where any non-zero exit is a system failure.
  let s: Pick<Settings, 'buildsDir' | 'cacheDir' | 'size'>;
  try { s = loadSettings(ctx.env); }
  catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    s = { buildsDir: ctx.env.PLATINUM_BUILDS_DIR?.trim() || '/builds', cacheDir: ctx.env.PLATINUM_CACHE_DIR?.trim() || '/cache', size: '2vcpu' };
  }
  const out = {
    builds_dir: s.buildsDir,
    cache_dir: s.cacheDir,
    // One fresh VM per job: nothing in the builds dir is ever another job's.
    builds_dir_is_shared: false,
    hostname: `platinum-${s.size}`,
    driver: { name: 'platinum', version: DRIVER_VERSION },
    shell: 'bash',
  };
  ctx.stdout(JSON.stringify(out) + '\n');
  return 0;
}

// ── auth ───────────────────────────────────────────────────────────────

function baseApi(ctx: Ctx, s: Settings): PlatinumApi {
  return new PlatinumApi(s.apiUrl, null, ctx.fetch);
}

/**
 * The API handle a later stage uses: the sandbox's own origin, and the
 * credential prepare authenticated the job with. A job that came in with its
 * OIDC token never gets the executor's key, even when its minted key is gone.
 */
function apiFor(ctx: Ctx, s: Settings, st: JobState): PlatinumApi {
  const token = st.auth === 'oidc' ? st.minted_key : s.apiKey;
  if (!token) {
    throw new SystemFailure(st.auth === 'oidc'
      ? "the job's OIDC-minted key is gone; a job that authenticated with OIDC is never run with PLATINUM_API_KEY"
      : 'no credentials for this job: PLATINUM_API_KEY is not set');
  }
  const api = baseApi(ctx, s).withToken(token);
  return st.api_url ? api.withBase(st.api_url) : api;
}

/**
 * apiFor, but a minted key about to expire (a job longer than the trust's
 * ttl_seconds) is first exchanged again with the job's token, which GitLab
 * keeps valid for the whole job. A refused re-exchange keeps the old key:
 * the call then fails on its own terms, with a clear 401.
 */
async function jobApi(ctx: Ctx, s: Settings, st: JobState): Promise<PlatinumApi> {
  const exp = st.minted_key_expires_at ? Date.parse(st.minted_key_expires_at) : NaN;
  if (st.auth === 'oidc' && st.minted_key && s.idToken && Number.isFinite(exp) && exp - Date.now() < 120_000) {
    try {
      const r = await baseApi(ctx, s).oidcExchange(s.idToken);
      if (r?.api_key) {
        st.minted_key = r.api_key;
        st.minted_key_expires_at = r.expires_at ?? null;
        updateState(s.stateDir, s.jobKey, { minted_key: st.minted_key, minted_key_expires_at: st.minted_key_expires_at });
      }
    } catch (e) { log(ctx, `warning: renewing the job's key failed: ${(e as Error).message}`); }
  }
  return apiFor(ctx, s, st);
}

const EXCHANGE_ATTEMPTS = 5;

/**
 * A job that brings an OIDC token is authenticated by that token alone: a
 * refused exchange fails the job, and a failing one fails it as a system
 * failure, never falling back to PLATINUM_API_KEY. Falling back would let any
 * project on this runner get past a trust's subject_pattern by sending a token
 * the trust refuses. A job without a token uses the key, when there is one:
 * to require OIDC of every job, configure no key.
 */
async function authenticate(ctx: Ctx, s: Settings, deadline: number): Promise<{ token: string; identity: JobIdentity; expiresAt: string | null }> {
  if (s.idToken) {
    let r: Awaited<ReturnType<PlatinumApi['oidcExchange']>>;
    try {
      r = await withRetry(ctx, 'OIDC exchange', Math.min(deadline, Date.now() + 60_000),
        () => baseApi(ctx, s).oidcExchange(s.idToken!), EXCHANGE_ATTEMPTS);
    } catch (e) {
      const why = (e as Error).message;
      if (e instanceof ApiError && !RETRYABLE_STATUS.has(e.status) && e.status >= 400 && e.status < 500) {
        throw new BuildFailure(`the API refused this job's OIDC token (${s.idTokenSource}): ${why}. ` +
          `A job that brings a token runs only with it, never with PLATINUM_API_KEY: check the trust's issuer, audience and subject_pattern`);
      }
      throw new SystemFailure(`the OIDC exchange failed: ${why} (a job that brings a token never falls back to PLATINUM_API_KEY)`);
    }
    if (!r?.api_key) throw new SystemFailure('the OIDC exchange returned no api_key');
    log(ctx, `authenticated with the job's OIDC token (${s.idTokenSource}) as org ${r.org_id}; key expires ${r.expires_at}`);
    return { token: r.api_key, identity: jobIdentity(s, s.idToken), expiresAt: r.expires_at ?? null };
  }
  if (!s.apiKey) throw new SystemFailure('no credentials: the job has no OIDC token and PLATINUM_API_KEY is not set');
  return { token: s.apiKey, identity: jobIdentity(s, null), expiresAt: null };
}

function describeIdentity(id: JobIdentity): string {
  const who = id.auth === 'oidc' ? `project ${id.projectSlug ?? '?'} (id ${id.projectId ?? '?'}, from its OIDC token)` : "the executor's key (project not verified)";
  const ref = id.protectedBy === 'token' ? "protected (the token's ref_protected claim)"
    : id.protectedBy === 'runner' ? 'protected (PLATINUM_PROTECTED_RUNNER)'
    : 'not verified as protected';
  return `job identity: ${who}; ref ${ref}`;
}

// ── prepare ────────────────────────────────────────────────────────────

export function createBody(s: Settings, caches: CacheSpec[]): Record<string, unknown> {
  const name = `gitlab-job-${s.jobId}`.slice(0, 63);
  const placement = {
    ...(s.region ? { region: s.region } : {}),
    ...(s.pool ? { pool: s.pool, pool_fallback: 'any' } : {}),
  };
  if (s.template) {
    return {
      name, template: s.template, ...shapeFor(s.size),
      ttl_seconds: s.ttlSeconds, auto_stop_minutes: 0,
      ...placement,
    };
  }
  return {
    name,
    runner: {
      size: s.size,
      image: s.image,
      ttl_seconds: s.ttlSeconds,
      ...(caches.length ? { caches } : {}),
    },
    ...placement,
  };
}

export function prepareScript(s: Settings): string {
  const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  return `#!/bin/bash
# Readies a runner VM for GitLab's scripts. Only the directories are required;
# the helper and Docker are best effort (a warning, never a failed job).
set -u
mkdir -p ${q(s.buildsDir)} ${q(s.cacheDir)} || exit 1
HELPER_URL=${q(s.helperUrl ?? '')}
if [ -n "$HELPER_URL" ] && ! command -v gitlab-runner >/dev/null 2>&1; then
  dst=/usr/local/bin/gitlab-runner
  if { command -v curl >/dev/null 2>&1 && curl -fsSL --retry 3 --connect-timeout 10 -o "$dst.tmp" "$HELPER_URL"; } \\
     || { command -v wget >/dev/null 2>&1 && wget -q -O "$dst.tmp" "$HELPER_URL"; }; then
    chmod 0755 "$dst.tmp" && mv -f "$dst.tmp" "$dst" && echo "platinum: gitlab-runner helper installed ($("$dst" --version 2>/dev/null | head -n1))"
  else
    rm -f "$dst.tmp"
    echo "platinum: warning: could not download the gitlab-runner helper from $HELPER_URL; artifacts and caches will not upload" >&2
  fi
fi
command -v git >/dev/null 2>&1 || echo "platinum: warning: git is not installed in this image; get_sources will fail" >&2
if [ ${s.startDocker ? 1 : 0} = 1 ] && command -v dockerd >/dev/null 2>&1; then
  for _ in $(seq 300); do docker info >/dev/null 2>&1 && break; sleep 0.2; done
  if docker info >/dev/null 2>&1; then echo "platinum: docker is ready"; else echo "platinum: warning: dockerd is not answering; jobs that use docker may fail" >&2; fi
fi
exit 0
`;
}

const DOCKERD_CMD = [
  'sh', '-c',
  // A managed process of its own, so it outlives the prepare script. Nothing
  // to do when the image has no Docker or a daemon already answers.
  'command -v dockerd >/dev/null 2>&1 || exit 0; docker info >/dev/null 2>&1 && exit 0; exec dockerd >/var/log/dockerd.log 2>&1',
];

export async function prepareStage(ctx: Ctx): Promise<number> {
  const s = loadSettings(ctx.env);
  const deadline = Date.now() + s.bootTimeoutMs;
  const sleep = ctx.sleep ?? defaultSleep;

  // A second prepare for the same job (gitlab-runner retried it): the first
  // attempt's VM is not reused, since its state is unknown; it is deleted.
  const existing = readState(s.stateDir, s.jobKey);
  if (existing?.sandbox_id) {
    log(ctx, `deleting runner VM ${existing.sandbox_id} from an earlier prepare of this job`);
    try { await apiFor(ctx, s, existing).deleteSandbox(existing.sandbox_id); } catch { /* its TTL deletes it */ }
  }

  const auth = await authenticate(ctx, s, deadline);
  const id = auth.identity;
  log(ctx, describeIdentity(id));
  const caches = s.template ? [] : resolveCaches(s, id);
  if (!caches.length && !id.refProtected && s.unprotectedCaches === 'none' && s.operatorCaches) {
    log(ctx, 'no caches: the ref is not verified as protected and PLATINUM_CACHE_UNPROTECTED=none');
  }
  const st: JobState = {
    ...newState(s.jobKey, id.auth),
    minted_key: id.auth === 'oidc' ? auth.token : null,
    minted_key_expires_at: auth.expiresAt,
    ref_protected: id.refProtected,
    caches: caches.map(({ tag, path }) => ({ tag, path })),
  };
  writeState(s.stateDir, st);

  const api = baseApi(ctx, s).withToken(auth.token);
  log(ctx, `creating a ${s.size} ${s.image} runner VM for job ${s.jobId}` +
    (caches.length ? ` with caches ${caches.map((c) => `${c.tag}:${c.path}`).join(', ')}` : '') + ` (ttl ${s.ttlSeconds}s)`);
  const t0 = Date.now();
  let created;
  try {
    // The idempotency key makes a retried create (a reset connection, a 503
    // while the org is at its runner cap) return the same VM, never a second.
    const idem = `gitlab-${s.jobKey}-${Date.parse(st.created_at)}`.slice(0, 255);
    created = await withRetry(ctx, 'create', deadline, () => api.createRunner(createBody(s, caches), idem));
  } catch (e) {
    if (e instanceof ApiError && (e.status === 400 || e.status === 422)) throw new BuildFailure(`the API refused this job's runner: ${e.message}`);
    throw new SystemFailure(`could not create a runner VM: ${(e as Error).message}`);
  }
  const origin = created.api_url ? pinnableOrigin(s.apiUrl, created.api_url) : null;
  const vmApi = origin && origin !== new URL(s.apiUrl).origin ? api.withBase(origin) : api;
  updateState(s.stateDir, s.jobKey, { sandbox_id: created.id, api_url: vmApi === api ? null : vmApi.baseUrl });
  // Cancelled while the create was in flight: cleanup may already have run
  // and found no VM, so this stage deletes the one it just got.
  if (ctx.signal?.aborted) {
    try { await vmApi.deleteSandbox(created.id); } catch { /* its TTL deletes it */ }
    throw new SystemFailure('job cancelled during prepare');
  }

  let state = created.state;
  while (state !== 'running') {
    if (TERMINAL_STATES.has(state) || state.startsWith('failed')) {
      throw new SystemFailure(`runner VM ${created.id} did not start (state ${state})`);
    }
    if (Date.now() >= deadline) throw new SystemFailure(`runner VM ${created.id} still ${state} after ${Math.round(s.bootTimeoutMs / 1000)}s`);
    await sleep(1000);
    try {
      const g = await vmApi.getSandbox(created.id);
      state = g.state;
      if (state.startsWith('failed')) {
        throw new SystemFailure(`runner VM ${created.id} failed to start: ${g.errorMessage ?? g.error_message ?? state}`);
      }
    } catch (e) {
      if (e instanceof SystemFailure || !isRetryable(e)) throw e instanceof SystemFailure ? e : new SystemFailure((e as Error).message);
    }
  }
  const mounts = created.runner?.caches ?? [];
  log(ctx, `runner VM ${created.id} is running (${((Date.now() - t0) / 1000).toFixed(1)}s` +
    (created.runner?.expires_at ?? created.expires_at ? `, expires ${created.runner?.expires_at ?? created.expires_at}` : '') + ')');
  for (const m of mounts) log(ctx, `cache ${m.tag} mounted at ${m.path}${m.fork_volume_id ? ` (fork ${m.fork_volume_id})` : ''}`);

  if (s.startDocker) {
    try { await vmApi.startProcess(created.id, { cmd: DOCKERD_CMD }); }
    catch (e) { log(ctx, `warning: could not start dockerd: ${(e as Error).message}`); }
  }
  const code = await runInVm(ctx, vmApi, created.id, new TextEncoder().encode(prepareScript(s)), 'prepare');
  if (code !== 0) throw new SystemFailure(`readying the runner VM failed (exit ${code})`);
  return 0;
}

// ── run ────────────────────────────────────────────────────────────────

/** Uploads `script`, runs it under bash with the image's baseline environment, streams its output. */
export async function runInVm(ctx: Ctx, api: PlatinumApi, id: string, script: Uint8Array, stage: string): Promise<number> {
  const deadline = Date.now() + 120_000;
  const rand = Math.random().toString(36).slice(2, 10);
  const path = `${GUEST_DIR}/${stage.replace(/[^A-Za-z0-9_.-]/g, '_')}-${rand}.sh`;
  try {
    await withRetry(ctx, 'upload script', deadline, () => api.writeFile(id, path, script, '0700'));
  } catch (e) { throw new SystemFailure(`could not upload the ${stage} script: ${(e as Error).message}`); }

  // The image's baseline environment (toolchain PATHs and the like, the same
  // file the GitHub runner reads), then GitLab's script. The script holds the
  // job's variables (CI_JOB_TOKEN among them), so it is removed once run.
  const wrapper = 'set -a; [ -r /opt/ci/runner-base.env ] && . /opt/ci/runner-base.env; set +a; ' +
    'bash "$1"; rc=$?; rm -f "$1"; exit $rc';
  const handle = await startOnce(ctx, api, id, { cmd: ['bash', '-c', wrapper, `platinum-${stage}`, path] }, path, `gitlab-${stage}-${rand}`, stage, deadline);
  return await follow(ctx, api, id, handle);
}

/** How many times a start whose first answer has no record yet (409 in progress) is asked again. */
const START_IN_PROGRESS_TRIES = 5;

/**
 * Starts the stage's process exactly once. The start carries a key fixed for
 * this stage invocation, so the API answers a retry with the process it
 * already started. After a start whose answer was lost (a transport error, a
 * 5xx: the process may run):
 * - the guest's process list is read first: a process whose argv holds this
 *   invocation's script path (unique to it) is the one that started, and is followed;
 * - else the start is asked again with the same key, and its answer is taken
 *   only when the API confirms it honoured the key. An answer that does not
 *   (an API that predates start keys) is killed and the stage is a system
 *   failure: never a blind second start.
 */
async function startOnce(ctx: Ctx, api: PlatinumApi, id: string, body: { cmd: string[] }, scriptPath: string, key: string, stage: string, deadline: number): Promise<string> {
  const fail = (why: string) => new SystemFailure(`could not start the ${stage} script: ${why}`);
  let ambiguous = false;
  let inProgress = 0;
  const sleep = ctx.sleep ?? defaultSleep;
  // By its script path, unique to this invocation: the API may run the argv
  // under a prefix of its own (`env -u ...` for unset sandbox env keys).
  const same = (cmd?: string[]) => !!cmd && cmd.includes(scriptPath);
  for (let attempt = 0; ; attempt++) {
    try {
      if (ambiguous) {
        const listed = await api.listProcesses(id).catch(() => null);
        const found = listed?.procs.find((p) => same(p.cmd));
        if (found) { log(ctx, `start: the ${stage} script had started (${found.handle}); following it`); return found.handle; }
      }
      const r = await api.startProcess(id, body, key);
      if (ambiguous && r.idempotency_key !== key) {
        await api.killProcess(id, r.handle).catch(() => {});
        throw fail('an earlier start may already be running and the API did not confirm it honours start keys, so the stage was not run again');
      }
      return r.handle;
    } catch (e) {
      if (e instanceof SystemFailure) throw e;
      if (ctx.signal?.aborted) throw e;
      // The first start may be running with no answer recorded yet: ask again a
      // few times, then give up rather than guess.
      if (e instanceof ApiError && e.status === 409 && e.code === 'idempotency_in_progress') {
        if (++inProgress >= START_IN_PROGRESS_TRIES) throw fail('an earlier start with this key has no recorded outcome; not started again');
      } else if (!isRetryable(e)) {
        throw fail((e as Error).message);
      } else if (e instanceof TransportError || (e instanceof ApiError && e.status >= 500)) {
        ambiguous = true;    // the process may have started: only the key may retry it
      }
      const hinted = e instanceof ApiError ? e.retryAfterMs : null;
      const wait = Math.min(hinted ?? Math.min(1000 * 2 ** attempt, 15_000), 30_000);
      if (Date.now() + wait >= deadline) throw fail((e as Error).message);
      if (attempt === 0 || attempt % 5 === 0) log(ctx, `start: ${(e as Error).message}; retrying with the same start key`);
      await sleep(wait);
    }
  }
}

/** Streams a process to the end, resuming from the last offsets after any cut. */
async function follow(ctx: Ctx, api: PlatinumApi, id: string, handle: string): Promise<number> {
  const sleep = ctx.sleep ?? defaultSleep;
  const offsets = { stdout: 0, stderr: 0 };
  let failures = 0;
  let cancelled = false;
  const onAbort = () => { cancelled = true; };
  ctx.signal?.addEventListener('abort', onAbort, { once: true });
  const streamAbort = new AbortController();
  ctx.signal?.addEventListener('abort', () => streamAbort.abort(), { once: true });
  try {
    for (;;) {
      if (cancelled) return await cancel(ctx, api, id, handle);
      let lastError: string | null = null;
      let reopen = false;
      try {
        for await (const ev of api.streamProcess(id, handle, offsets, streamAbort.signal)) {
          if (ev.event === 'stdout' || ev.event === 'stderr') {
            const p = JSON.parse(ev.data) as { data: string; offset: number; dropped?: number };
            if (p.dropped) log(ctx, `warning: ${p.dropped} bytes of ${ev.event} were dropped by the guest's buffer`);
            const bytes = Uint8Array.from(Buffer.from(p.data, 'base64'));
            (ev.event === 'stdout' ? ctx.stdout : ctx.stderr)(bytes);
            offsets[ev.event] = p.offset;
            failures = 0;
          } else if (ev.event === 'exit') {
            const p = JSON.parse(ev.data) as { exit_code: number | null; signal?: string | number; timed_out?: boolean };
            if (p.exit_code === null || p.exit_code === undefined) {
              log(ctx, `the script was killed${p.signal !== undefined ? ` by signal ${p.signal}` : ''}${p.timed_out ? ' (timed out)' : ''}`);
              return 137;
            }
            return p.exit_code;
          } else if (ev.event === 'end') {
            failures = 0;   // the stream's own 30-minute cap: reopen from the offsets
            reopen = true;
            break;
          } else if (ev.event === 'error') {
            const p = (() => { try { return JSON.parse(ev.data); } catch { return { error: ev.data }; } })();
            lastError = String(p.error ?? 'stream error');
            break;
          }
        }
        if (reopen) continue;
        lastError ??= 'the stream closed before the process exited';
      } catch (e) {
        if (cancelled) continue;
        if (e instanceof ApiError && (e.status === 404 || e.status === 410)) {
          throw new SystemFailure(`the runner VM or its process is gone: ${e.message}`);
        }
        if (e instanceof ApiError && !RETRYABLE_STATUS.has(e.status)) throw new SystemFailure(e.message);
        lastError = (e as Error).message;
      }
      if (++failures > STREAM_MAX_FAILURES) throw new SystemFailure(`lost the output stream: ${lastError}`);
      if (failures === 1 || failures % 4 === 0) log(ctx, `output stream interrupted (${lastError}); resuming`);
      await sleep(Math.min(500 * 2 ** (failures - 1), 10_000));
    }
  } finally {
    ctx.signal?.removeEventListener('abort', onAbort);
  }
}

/** The job was cancelled: TERM the script's process group, then KILL what is left. */
async function cancel(ctx: Ctx, api: PlatinumApi, id: string, handle: string): Promise<number> {
  log(ctx, 'job cancelled: stopping the script');
  try { await api.signalProcess(id, handle, 'TERM'); } catch { /* it may have exited */ }
  try {
    const r = await api.waitProcess(id, handle, 10_000);
    if (!r.running) return r.exit_code ?? 143;
  } catch { /* fall through to the kill */ }
  try { await api.killProcess(id, handle); } catch { /* the VM is deleted in cleanup either way */ }
  return 143;
}

export function isStepStage(stage: string): boolean {
  return stage === 'build_script' || stage.startsWith('step_');
}

export async function runStage(ctx: Ctx, scriptPath: string, stage: string): Promise<number> {
  const s = loadSettings(ctx.env);
  const st = readState(s.stateDir, s.jobKey);
  if (!st?.sandbox_id) throw new SystemFailure(`no runner VM for job ${s.jobId}: prepare did not complete`);
  // GitLab runs these only when the job has already failed.
  if (stage.endsWith('_on_failure')) updateState(s.stateDir, s.jobKey, { failed: true });

  const read = ctx.readHostFile ?? ((p: string) => new Uint8Array(readFileSync(p)));
  let script: Uint8Array;
  try { script = read(scriptPath); }
  catch (e) { throw new SystemFailure(`cannot read GitLab's ${stage} script at ${scriptPath}: ${(e as Error).message}`); }

  let code: number;
  try { code = await runInVm(ctx, await jobApi(ctx, s, st), st.sandbox_id, script, stage); }
  catch (e) {
    if (stage !== 'after_script') updateState(s.stateDir, s.jobKey, { failed: true });
    throw e;
  }
  const patch: Partial<JobState> = {};
  if (isStepStage(stage)) patch.step_ran = true;
  // after_script's failure never fails a GitLab job; every other stage's does.
  if ((code !== 0 || ctx.signal?.aborted) && stage !== 'after_script') patch.failed = true;
  if (Object.keys(patch).length) updateState(s.stateDir, s.jobKey, patch);
  if (code !== 0) throw new BuildFailure(`${stage} exited with ${code}`, code);
  return 0;
}

// ── cleanup ────────────────────────────────────────────────────────────

/**
 * Whether this job's cache copies become the next version. `protected` (the
 * default) needs a ref verified as protected (JobIdentity), never the job's
 * own CI_COMMIT_REF_PROTECTED; `always` is the operator's explicit say.
 */
export function shouldPromote(s: Settings, st: JobState): boolean {
  if (st.failed || !st.step_ran) return false;
  if (s.promote === 'never') return false;
  if (s.promote === 'protected') return st.ref_protected;
  return true;
}

function discardReason(s: Settings, st: JobState): string {
  if (st.failed) return 'job failed';
  if (!st.step_ran) return 'the job script never ran';
  if (s.promote === 'protected') return 'the ref is not verified as protected; PLATINUM_CACHE_PROMOTE=protected';
  return `PLATINUM_CACHE_PROMOTE=${s.promote}`;
}

export async function cleanupStage(ctx: Ctx): Promise<number> {
  const s = loadSettings(ctx.env);
  const st = readState(s.stateDir, s.jobKey);
  if (!st) return 0;
  try {
    if (!st.sandbox_id) return 0;
    const api = await jobApi(ctx, s, st);
    const deadline = Date.now() + 300_000;
    const success = shouldPromote(s, st);
    // A runner VM is always ended with finish, success or not: it settles the
    // caches (promoted or discarded) and deletes the VM. A plain sandbox
    // (template mode) is not a runner, so it is deleted directly.
    if (!s.template) {
      try {
        // 502 delete_failed: the caches' verdict is recorded and only the
        // delete failed; finishing again would not help, deleting might.
        const r = await withRetry(ctx, 'finish', deadline, () => api.finishRunner(st.sandbox_id!, success).catch((e) => {
          if (e instanceof ApiError && e.code === 'delete_failed') return { deleted: false };
          throw e;
        })) as { deleted?: boolean } | null;
        const verdict = !st.caches.length ? ''
          : success ? `; caches ${st.caches.map((c) => c.tag).join(', ')} promoted`
          : `; cache changes discarded (${discardReason(s, st)})`;
        log(ctx, `runner VM ${st.sandbox_id} finished (success: ${success})${verdict}`);
        if (r?.deleted !== false) return 0;
        log(ctx, `warning: finish did not delete runner VM ${st.sandbox_id}; deleting it`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return 0;   // already gone (TTL)
        log(ctx, `warning: finish failed (${(e as Error).message}); deleting the VM${st.caches.length ? ' without promoting its caches' : ''}`);
      }
    }
    try {
      await withRetry(ctx, 'delete', deadline, () => api.deleteSandbox(st.sandbox_id!));
      log(ctx, `runner VM ${st.sandbox_id} deleted`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return 0;
      // The VM's TTL deletes it regardless; say so rather than failing the job.
      log(ctx, `warning: could not delete runner VM ${st.sandbox_id} (${(e as Error).message}); its TTL will`);
    }
    return 0;
  } finally {
    removeState(s.stateDir, s.jobKey);
  }
}

export { ConfigError };
