// Credential storage. The API key (pt_live_…) is a bearer secret kept in a 0600
// credentials file under the config dir — the aws-cli / gh model. This is
// deliberately NOT the OS keychain: macOS ties a keychain "Always Allow" grant
// to the requesting binary's code signature, so a CLI launched via node/bun (no
// stable signature) re-prompts on every run, and the native module can crash the
// process outright. A file the user owns is predictable, promptless, and works
// the same on Linux/CI/WSL. A PLATINUM_API_KEY (or legacy PT_TOKEN) env var
// wins over the stored key, so CI never touches disk. The one exception: a
// profile named with --profile that has a different key of its own is refused,
// not overruled (refuseOtherKey in context.ts).
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { configDir, credentialsPath } from './config';
import { CliError } from './context';

// credentials file: `profile = token` lines, 0600. One file, one key per profile. A name is all that is before the first `=`.
/** The profile and the key of a line; nothing for an empty one, a comment, or one without a key. */
function readLine(line: string): [profile: string, token: string] | undefined {
  const l = line.trim(), eq = l.indexOf('='), name = l.slice(0, eq).trim(), token = l.slice(eq + 1).trim();
  return eq > 0 && !l.startsWith('#') && name && token ? [name, token] : undefined;
}
// Only a missing file means no keys. One that cannot be read may hold a key, so it is an error, never "no key".
function readLines(): string[] {
  try { return readFileSync(credentialsPath(), 'utf8').split('\n'); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    throw new CliError(`the stored keys could not be read: ${credentialsPath()} (${code ?? 'unknown error'})`,
      'make the file readable, or move it away yourself; every profile then has to sign in again');
  }
}
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Runs `fn` while no other `pt` changes the file. The lock is held for a read and a write, so one still there after
 *  seconds is of a `pt` that was killed. It is named, not taken: two that both took it would be two without one. */
function locked<T>(fn: () => T): T {
  const lock = `${credentialsPath()}.lock`, until = Date.now() + 5_000;
  mkdirSync(configDir(), { recursive: true });
  for (;;) {
    try { closeSync(openSync(lock, 'wx', 0o600)); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (Date.now() > until) throw new CliError(`the stored keys are in use by another pt: ${lock}`, 'if no other pt is running, delete that file');
      sleep(20);
    }
  }
  try { return fn(); } finally { rmSync(lock, { force: true }); }
}
/** Writes the file with this profile's line replaced, or gone when there is no token. Every other line stays as it is.
 *  The new file takes the old one's place whole: a `pt` that is stopped here, or reads meanwhile, has one or the other. */
function writeKey(profile: string, token?: string): void {
  const lines = readLines().filter((l) => l.trim() && readLine(l)?.[0] !== profile);
  if (token !== undefined) lines.push(`${profile} = ${token}`);
  let file = credentialsPath();
  try { file = realpathSync(file); } catch { /* not there yet */ }   // a link stays a link
  const part = `${file}.${process.pid}.part`;
  try {
    writeFileSync(part, lines.join('\n') + '\n', { mode: 0o600 });
    try { chmodSync(part, 0o600); } catch { /* windows */ }
    renameSync(part, file);
  } catch (e) { rmSync(part, { force: true }); throw e; }
}
/** Fails when a key for this profile could not be stored: the stored keys cannot be read, or the name would not be read back.
 *  For a command that makes or asks for a key, before it does. */
export function checkStoredKeys(profile: string): void {
  if (/[\r\n]/.test(profile) || readLine(`${profile} = key`)?.[0] !== profile) {
    throw new CliError('a key cannot be stored under this profile name', 'a name cannot be empty, contain = or a line break, start with #, or start or end with a space');
  }
  readLines();
}

/** The key the environment holds, and the variable it is in. PT_TOKEN is the legacy one, still honoured. */
export function envToken(): { name: string; token: string } | undefined {
  for (const name of ['PLATINUM_API_KEY', 'PT_TOKEN']) if (process.env[name]) return { name, token: process.env[name]! };
}

/** The key saved for a profile, whatever the environment holds. */
export const storedToken = (profile: string): string | undefined =>
  readLines().map(readLine).filter((l) => l?.[0] === profile).pop()?.[1];

export const getToken = (profile: string): string | undefined => envToken()?.token ?? storedToken(profile);

// Returns the path it landed in so `pt login` can tell the user exactly where
// the key lives (discoverable, greppable, deletable — no hidden OS store).
export function setToken(profile: string, token: string): string {
  checkStoredKeys(profile);
  locked(() => writeKey(profile, token));
  return credentialsPath();
}

/** setToken for a profile that must have no key yet, and `settings` with it. Looked at under the lock: of two at once, one is refused. */
export function setNewToken(profile: string, token: string, settings: () => void): string {
  checkStoredKeys(profile);
  locked(() => {
    if (storedToken(profile)) throw new CliError(`profile "${profile}" has a key by now`);
    writeKey(profile, token);
    settings();
  });
  return credentialsPath();
}

export function deleteToken(profile: string): void {
  if (storedToken(profile)) locked(() => writeKey(profile));
}

export function tokenSource(): 'env' | 'store' {
  return envToken() ? 'env' : 'store';
}
