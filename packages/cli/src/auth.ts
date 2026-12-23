// Credential storage. The API key (pt_live_…) is a bearer secret kept in a 0600
// credentials file under the config dir — the aws-cli / gh model. This is
// deliberately NOT the OS keychain: macOS ties a keychain "Always Allow" grant
// to the requesting binary's code signature, so a CLI launched via node/bun (no
// stable signature) re-prompts on every run, and the native module can crash the
// process outright. A file the user owns is predictable, promptless, and works
// the same on Linux/CI/WSL. A PLATINUM_API_KEY (or legacy PT_TOKEN) env var
// always wins, so CI never touches disk.
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { configDir, credentialsPath } from './config';

// credentials file: `profile = token` lines, 0600. One file, one key per profile.
function readCredFile(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const line of readFileSync(credentialsPath(), 'utf8').split('\n')) {
      const m = /^([\w.-]+)\s*=\s*(.+)$/.exec(line.trim());
      if (m) out[m[1]] = m[2];
    }
  } catch { /* no file yet */ }
  return out;
}
function writeCredFile(map: Record<string, string>): void {
  mkdirSync(configDir(), { recursive: true });
  const body = Object.entries(map).map(([k, v]) => `${k} = ${v}`).join('\n') + '\n';
  writeFileSync(credentialsPath(), body, { mode: 0o600 });
  try { chmodSync(credentialsPath(), 0o600); } catch { /* windows */ }
}

export function getToken(profile: string): string | undefined {
  if (process.env.PLATINUM_API_KEY) return process.env.PLATINUM_API_KEY;
  if (process.env.PT_TOKEN) return process.env.PT_TOKEN;   // legacy env, still honoured
  return readCredFile()[profile];
}

/** Whether the credentials file has a key for this profile, whatever the environment says. */
export function hasStoredToken(profile: string): boolean {
  return Object.hasOwn(readCredFile(), profile);
}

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
  return (process.env.PLATINUM_API_KEY || process.env.PT_TOKEN) ? 'env' : 'store';
}
