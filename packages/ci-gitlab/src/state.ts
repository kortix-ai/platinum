// What one job's four stage invocations share. gitlab-runner starts the
// executor afresh for config, prepare, every run sub-stage and cleanup, so the
// sandbox id (and an OIDC-minted key) live in a small file on the runner host,
// keyed by server + runner + job id. Mode 0600 in a 0700 directory: the minted
// key is short-lived and scoped, but it is still a credential.

import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export type JobState = {
  version: 2;
  job_key: string;
  sandbox_id: string | null;
  /** The API origin that owns the sandbox (its region), when it differs from the configured one. */
  api_url: string | null;
  /**
   * How prepare authenticated the job. An 'oidc' job uses only its minted key,
   * never the executor's PLATINUM_API_KEY, in every later stage.
   */
  auth: 'oidc' | 'key';
  /** A key minted by the OIDC exchange in prepare (auth 'oidc'). */
  minted_key: string | null;
  minted_key_expires_at: string | null;
  created_at: string;
  /** Some stage before after_script failed, or GitLab ran an *_on_failure stage. */
  failed: boolean;
  /** The job's own script ran (step_script / build_script): without it there is nothing worth promoting. */
  step_ran: boolean;
  /** The ref is protected per the accepted token's claim or PLATINUM_PROTECTED_RUNNER (never a job variable). */
  ref_protected: boolean;
  caches: Array<{ tag: string; path: string }>;
};

export function statePath(dir: string, jobKey: string): string {
  return `${dir.replace(/\/+$/, '')}/${jobKey}.json`;
}

export function newState(jobKey: string, auth: JobState['auth'] = 'key'): JobState {
  return {
    version: 2, job_key: jobKey, sandbox_id: null, api_url: null,
    auth, minted_key: null, minted_key_expires_at: null,
    created_at: new Date().toISOString(), failed: false, step_ran: false, ref_protected: false, caches: [],
  };
}

function assertPrivateDir(dir: string): void {
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`state dir ${dir} must be a real directory (not a symlink)`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`state dir ${dir} is owned by uid ${st.uid}, expected ${uid}`);
  }
  if ((st.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700);
    const after = lstatSync(dir);
    if ((after.mode & 0o077) !== 0) throw new Error(`state dir ${dir} has unsafe mode ${(after.mode & 0o777).toString(8)}`);
  }
}

export function readState(dir: string, jobKey: string): JobState | null {
  let text: string;
  try {
    assertPrivateDir(dir);
    text = readFileSync(statePath(dir, jobKey), 'utf8');
  }
  catch (e: any) { if (e?.code === 'ENOENT') return null; throw e; }
  const s = JSON.parse(text) as JobState;
  if (s?.version !== 2 || s.job_key !== jobKey) throw new Error(`state file ${statePath(dir, jobKey)} is not this job's`);
  return s;
}

/** Atomic: a stage killed mid-write leaves the previous state, never half a file. */
export function writeState(dir: string, s: JobState): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertPrivateDir(dir);
  const p = statePath(dir, s.job_key);
  const tmp = `${p}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, p);
}

export function updateState(dir: string, jobKey: string, patch: Partial<JobState>): JobState | null {
  const s = readState(dir, jobKey);
  if (!s) return null;
  const next = { ...s, ...patch };
  writeState(dir, next);
  return next;
}

export function removeState(dir: string, jobKey: string): void {
  rmSync(statePath(dir, jobKey), { force: true });
}
