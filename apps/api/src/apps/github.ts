// EXPERIMENTAL apps — GitHub integration (ISOLATED). Everything that talks to
// GitHub or mints tokens lives here so the rest of the apps module stays
// provider-agnostic. Supports two connection kinds:
//   'pat'                     — a stored (encrypted) personal access token
//   'github_app_installation' — an installation whose 1-hour tokens are minted
//                               just-in-time from the App private key
// Removable with the apps feature (delete this file + the /connections routes).

import { createSign } from 'crypto';
import { decryptJson } from '../secrets';
import { cfgString, K } from '../config';
import type { gitConnections } from './schema';

type Conn = typeof gitConnections.$inferSelect;
const GH_API = 'https://api.github.com';

export function githubAppConfigured(): boolean {
  return !!cfgString(K.GITHUB_APP_ID) && !!cfgString(K.GITHUB_APP_PRIVATE_KEY);
}
export function githubAppSlug(): string { return cfgString(K.GITHUB_APP_SLUG); }

// Thin fetch wrapper for api.github.com with a 10s timeout. `token` is a JWT
// (App auth) or an access token — both go in the Bearer header.
export async function callGitHub(path: string, token: string, opts: { method?: string; body?: any } = {}): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(path.startsWith('http') ? path : GH_API + path, {
      method: opts.method ?? 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'Platinum-Apps',
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal,
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitHub ${res.status}: ${data?.message ?? 'request failed'}`);
    return data;
  } finally { clearTimeout(timer); }
}

// App JWT (RS256), iss = App id / client id, ≤10-min expiry (we use 9).
function githubAppJwt(): string {
  const iss = cfgString(K.GITHUB_APP_ID);
  const pem = cfgString(K.GITHUB_APP_PRIVATE_KEY).replace(/\\n/g, '\n');
  if (!iss || !pem) throw new Error('GitHub App not configured (github.app_id / github.app_private_key)');
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const body = b64({ iss, iat: now - 60, exp: now + 540 });
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(pem, 'base64url');
  return `${head}.${body}.${sig}`;
}

// Mint a 1-hour installation token, scoped read-only. Cached in-memory until
// ~1 min before expiry so we don't mint per clone.
const tokenCache = new Map<number, { token: string; exp: number }>();
export async function mintInstallationToken(installationId: number): Promise<string> {
  const hit = tokenCache.get(installationId);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const r = await callGitHub(`/app/installations/${installationId}/access_tokens`, githubAppJwt(), {
    method: 'POST', body: { permissions: { contents: 'read', metadata: 'read' } },
  });
  tokenCache.set(installationId, { token: r.token, exp: new Date(r.expires_at).getTime() });
  return r.token;
}

// installation_id → the GitHub account (login) it belongs to.
export async function installationAccount(installationId: number): Promise<{ login: string; type: string } | null> {
  try {
    const r = await callGitHub(`/app/installations/${installationId}`, githubAppJwt());
    return { login: r?.account?.login ?? '', type: r?.account?.type ?? '' };
  } catch { return null; }
}

// OAuth code → user access token (used to VERIFY the installer owns the install;
// GitHub warns the installation_id query param is spoofable).
export async function exchangeOAuthCode(code: string): Promise<string | null> {
  const clientId = cfgString(K.GITHUB_APP_CLIENT_ID) || cfgString(K.GITHUB_APP_ID);
  const clientSecret = cfgString(K.GITHUB_APP_CLIENT_SECRET);
  if (!clientId || !clientSecret) return null;
  try {
    const res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'Platinum-Apps' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
    });
    const d: any = await res.json().catch(() => ({}));
    return d?.access_token ?? null;
  } catch { return null; }
}

/**
 * Does the GitHub user behind `userToken` have access to `installationId`?
 * GitHub's own guidance: the `installation_id` on the setup callback is
 * spoofable and must be checked against GET /user/installations with the
 * installer's user token, or anyone could bind another account's install.
 */
export async function userHasInstallation(userToken: string, installationId: number): Promise<boolean> {
  for (let page = 1; page <= 10; page++) {
    let r: any;
    try { r = await callGitHub(`/user/installations?per_page=100&page=${page}`, userToken); }
    catch { return false; }
    const list: any[] = Array.isArray(r?.installations) ? r.installations : [];
    if (list.some((i) => Number(i?.id) === installationId)) return true;
    if (list.length < 100) return false;
  }
  return false;
}

// Resolve a connection → a usable git clone token (never persisted for App kind).
export async function connectionToken(conn: Conn): Promise<string> {
  if (conn.kind === 'pat') {
    if (!conn.tokenEnc) throw new Error('PAT connection has no stored token');
    return decryptJson<{ pat: string }>(conn.tokenEnc).pat;
  }
  if (conn.kind === 'github_app_installation') {
    if (!conn.installationId) throw new Error('App connection has no installation id');
    return mintInstallationToken(conn.installationId);
  }
  throw new Error(`unknown connection kind: ${conn.kind}`);
}

export type RepoRef = { full_name: string; private: boolean; default_branch: string; clone_url: string };
function mapRepo(x: any): RepoRef {
  return { full_name: x.full_name, private: !!x.private, default_branch: x.default_branch, clone_url: x.clone_url };
}

// List the repositories a connection can reach (for the repo picker).
export async function connectionRepos(conn: Conn): Promise<RepoRef[]> {
  const token = await connectionToken(conn);
  if (conn.kind === 'github_app_installation') {
    const r = await callGitHub('/installation/repositories?per_page=100', token);
    return (r?.repositories ?? []).map(mapRepo);
  }
  const r = await callGitHub('/user/repos?per_page=100&sort=updated&visibility=all', token);
  return (Array.isArray(r) ? r : []).map(mapRepo);
}

// Verify a PAT works + return the account login (for display + a fast fail on
// a bad token at connect time).
export async function patAccount(pat: string): Promise<{ login: string }> {
  const u = await callGitHub('/user', pat);
  return { login: u?.login ?? '' };
}
