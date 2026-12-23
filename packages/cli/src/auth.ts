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
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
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
/** Writes the file with this profile's line replaced, or gone when there is no token. Every other line stays as it is. */
function writeKey(profile: string, token?: string): void {
  const lines = readLines().filter((l) => l.trim() && readLine(l)?.[0] !== profile);
  if (token !== undefined) lines.push(`${profile} = ${token}`);
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(credentialsPath(), lines.join('\n') + '\n', { mode: 0o600 });
  try { chmodSync(credentialsPath(), 0o600); } catch { /* windows */ }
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
  writeKey(profile, token);
  return credentialsPath();
}

export function deleteToken(profile: string): void {
  if (storedToken(profile)) writeKey(profile);
}

export function tokenSource(): 'env' | 'store' {
  return envToken() ? 'env' : 'store';
}
