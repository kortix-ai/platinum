// Credential storage. The API key (pt_live_…) is a bearer secret, so we keep it
// in the OS keychain via @napi-rs/keyring (keytar is unmaintained). Where the
// native module isn't available (headless/CI/WSL, or install skipped it) we fall
// back to a 0600 credentials file — the Supabase-CLI model. A PLATINUM_API_KEY
// env var always wins so CI never touches disk or the keychain.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { configDir, credentialsPath } from './config';

const require = createRequire(import.meta.url);
const SERVICE = 'platinum-cli';

function keyringEntry(account: string): { getPassword(): string; setPassword(v: string): void; deletePassword(): boolean } | null {
  try {
    const { Entry } = require('@napi-rs/keyring');
    return new Entry(SERVICE, account);
  } catch { return null; }
}

// credentials file: `profile = token` lines, 0600. Only used when the keychain
// is unavailable — most machines never see this file.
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
  const e = keyringEntry(profile);
  if (e) { try { const t = e.getPassword(); if (t) return t; } catch { /* not set */ } }
  return readCredFile()[profile];
}

// Returns where it landed so `pt login` can tell the user (keychain vs file).
export function setToken(profile: string, token: string): 'keychain' | 'file' {
  const e = keyringEntry(profile);
  if (e) { try { e.setPassword(token); return 'keychain'; } catch { /* fall through */ } }
  const map = readCredFile(); map[profile] = token; writeCredFile(map);
  return 'file';
}

export function deleteToken(profile: string): void {
  const e = keyringEntry(profile);
  if (e) { try { e.deletePassword(); } catch { /* not set */ } }
  const map = readCredFile();
  if (profile in map) { delete map[profile]; writeCredFile(map); }
}

export function tokenSource(): 'env' | 'store' {
  return (process.env.PLATINUM_API_KEY || process.env.PT_TOKEN) ? 'env' : 'store';
}
