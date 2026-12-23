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

// credentials file: `profile = token` lines, 0600. One file, one key per profile.
// Only a missing file means no keys. One that cannot be read may hold a key, so it is an error, never "no key".
function readCredFile(): Record<string, string> {
  const out: Record<string, string> = {};
  let text: string;
  try { text = readFileSync(credentialsPath(), 'utf8'); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return out;
    throw new CliError(`the stored keys could not be read: ${credentialsPath()} (${code ?? 'unknown error'})`,
      'make the file readable, or move it away yourself; every profile then has to sign in again');
  }
  for (const line of text.split('\n')) {
    const m = /^([\w.-]+)\s*=\s*(.+)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}
/** Fails when the stored keys cannot be read. For a command that makes or asks for a key, before it does: the key could not be
 *  stored beside the others. */
export const checkStoredKeys = (): void => { readCredFile(); };
function writeCredFile(map: Record<string, string>): void {
  mkdirSync(configDir(), { recursive: true });
  const body = Object.entries(map).map(([k, v]) => `${k} = ${v}`).join('\n') + '\n';
  writeFileSync(credentialsPath(), body, { mode: 0o600 });
  try { chmodSync(credentialsPath(), 0o600); } catch { /* windows */ }
}

/** The key the environment holds, and the variable it is in. PT_TOKEN is the legacy one, still honoured. */
export function envToken(): { name: string; token: string } | undefined {
  for (const name of ['PLATINUM_API_KEY', 'PT_TOKEN']) if (process.env[name]) return { name, token: process.env[name]! };
}

/** The key saved for a profile, whatever the environment holds. */
export const storedToken = (profile: string): string | undefined => {
  const map = readCredFile();
  return Object.hasOwn(map, profile) ? map[profile] : undefined;
};

export const getToken = (profile: string): string | undefined => envToken()?.token ?? storedToken(profile);

// Returns the path it landed in so `pt login` can tell the user exactly where
// the key lives (discoverable, greppable, deletable — no hidden OS store).
export function setToken(profile: string, token: string): string {
  const map = readCredFile(); map[profile] = token; writeCredFile(map);
  return credentialsPath();
}

export function deleteToken(profile: string): void {
  const map = readCredFile();
  if (profile in map) { delete map[profile]; writeCredFile(map); }
}

export function tokenSource(): 'env' | 'store' {
  return envToken() ? 'env' : 'store';
}
