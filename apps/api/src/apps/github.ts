// EXPERIMENTAL apps — GitHub integration (ISOLATED). Everything that talks to
// GitHub or mints tokens lives here so the rest of the apps module stays
// provider-agnostic. Supports two connection kinds:
//   'pat'                     — a stored (encrypted) personal access token
//   'github_app_installation' — an installation whose 1-hour tokens are minted
//                               just-in-time from the App private key
// Removable with the apps feature (delete this file + the /connections routes).

import { decryptJson } from '../secrets';
import { cfgString, K } from '../config';
import { configuredPublicApiUrl } from '../publicUrl';
import { GitHubError, appJwt, callGitHub as callGitHubAs, exchangeOAuthCode as exchangeCodeAs, userHasInstallation as userHasInstallationAs } from '../github/client';
import type { gitConnections } from './schema';

type Conn = typeof gitConnections.$inferSelect;
const UA = 'Platinum-Apps';

/** All that an install takes: the slug opens it, the OAuth client says who finished it, the id and key read what it gave. */
const INSTALL_KEYS = [K.GITHUB_APP_ID, K.GITHUB_APP_SLUG, K.GITHUB_APP_PRIVATE_KEY, K.GITHUB_APP_CLIENT_ID, K.GITHUB_APP_CLIENT_SECRET];
/** Whether an install can be finished here. With any of it unset, one would be made on GitHub and then refused by the callback. */
export function githubAppConfigured(): boolean {
  return INSTALL_KEYS.every((k) => !!cfgString(k));
}
/** What GitHub signs the App's own webhook with; empty = none is received (api/apps.ts handleGithubAppWebhook). */
export const githubWebhookSecret = (): string => cfgString(K.GITHUB_WEBHOOK_SECRET);
export function githubAppSlug(): string { return cfgString(K.GITHUB_APP_SLUG); }

const callGitHub = (path: string, token: string, opts: { method?: string; body?: any; onResponse?: (h: Headers) => void; signal?: AbortSignal } = {}): Promise<any> =>
  callGitHubAs(path, token, { ...opts, userAgent: UA });

function githubAppJwt(): string {
  const iss = cfgString(K.GITHUB_APP_ID);
  const pem = cfgString(K.GITHUB_APP_PRIVATE_KEY);
  if (!iss || !pem) throw new Error('GitHub App not configured (github.app_id / github.app_private_key)');
  return appJwt(iss, pem);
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

// ── one repository, for one purpose ─────────────────────────────────────────

/** A repository the App was given: its number at GitHub, which a rename does not change, and the installation it came with. */
export type AppRepo = { repositoryId: number; installationId: number };
/** What a token may do to its one repository, by what it is for. */
const PURPOSES = { clone: { contents: 'read' }, status: { statuses: 'write' }, comment: { pull_requests: 'write' } } as const;
export type RepoPurpose = keyof typeof PURPOSES;

/** GitHub wants no more of an installation before `until`. No other GitHubError passes by waiting: not a missing permission. */
export class GitHubWait extends GitHubError {
  constructor(readonly until: number) { super(429, 'GitHub wants no more requests for this connection yet'); }
}

/** What GitHub asks of a client: a second between two writes, and a minute, then longer, after a refusal that gives no time. */
const WRITE_EVERY_MS = 1_000, WAIT_MS = 60_000;
/** Installations and tokens remembered at most. */
const MAX_KEPT = 1_000;

/** Kept per installation, as GitHub counts: when its next write may go, until when it is to wait, and how often in a row it was told so. */
type Pace = { writeAt: number; waitUntil: number; told: number };
const paces = new Map<number, Pace>();
function paceOf(installationId: number): Pace {
  let p = paces.get(installationId);
  if (!p) {
    const now = Date.now();
    if (paces.size >= MAX_KEPT) for (const [id, q] of paces) if (q.writeAt <= now && q.waitUntil <= now) paces.delete(id);
    paces.set(installationId, p = { writeAt: 0, waitUntil: 0, told: 0 });
  }
  return p;
}

/** Whether GitHub refused because of how much it was asked. A 403 is also how it refuses what the App may not do. */
const tooMuch = (e: unknown, h?: Headers): boolean => e instanceof GitHubError && (e.status === 429
  || (e.status === 403 && (!!h?.get('retry-after') || h?.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(e.message))));
function waitMs(told: number, h?: Headers): number {
  const after = Number(h?.get('retry-after')), reset = Number(h?.get('x-ratelimit-reset'));
  if (after > 0) return after * 1000;
  if (h?.get('x-ratelimit-remaining') === '0' && reset > 0) return Math.max(WRITE_EVERY_MS, reset * 1000 - Date.now());
  return WAIT_MS * 2 ** Math.min(told - 1, 6);
}

/** One request for an installation, unless GitHub wants it to wait. */
async function ask(installationId: number, path: string, token: string, opts: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<any> {
  const p = paceOf(installationId);
  if (p.waitUntil > Date.now()) throw new GitHubWait(p.waitUntil);
  let h: Headers | undefined;
  try {
    const r = await callGitHub(path, token, { ...opts, onResponse: (x) => { h = x; } });
    p.told = 0;
    return r;
  } catch (e) {
    if (!tooMuch(e, h)) throw e;
    // Requests sent together are refused together: told once.
    if (p.waitUntil <= Date.now()) p.told++;
    p.waitUntil = Math.max(p.waitUntil, Date.now() + waitMs(p.told, h));
    throw new GitHubWait(p.waitUntil);
  }
}

type RepoToken = { until: number; token: Promise<string> };
const repoTokens = new Map<string, RepoToken>();
const tokenKey = (r: AppRepo, purpose: RepoPurpose) => `${r.repositoryId}:${r.installationId}:${purpose}`;

/** A token for `purpose` in this repository, and for nothing else anywhere. Reused until 5 minutes before its hour is over. */
export async function repoToken(repo: AppRepo, purpose: RepoPurpose): Promise<string> {
  const key = tokenKey(repo, purpose), hit = repoTokens.get(key);
  if (hit && hit.until > Date.now()) return hit.token;
  const made = ask(repo.installationId, `/app/installations/${repo.installationId}/access_tokens`, githubAppJwt(), {
    method: 'POST', body: { repository_ids: [repo.repositoryId], permissions: PURPOSES[purpose] },
  });
  // Whoever asks while GitHub makes it gets the same one.
  const mine: RepoToken = { until: Date.now() + WAIT_MS, token: made.then((r) => {
    if (typeof r?.token !== 'string') throw new GitHubError(502, "GitHub's answer has no token");
    mine.until = new Date(r.expires_at).getTime() - 5 * 60_000;
    return r.token;
  }) };
  mine.token.catch(() => { if (repoTokens.get(key) === mine) repoTokens.delete(key); });
  repoTokens.delete(key);
  repoTokens.set(key, mine);
  if (repoTokens.size > MAX_KEPT) repoTokens.delete(repoTokens.keys().next().value!);
  return mine.token;
}

/**
 * Ask GitHub about a repository, or write to it, for one purpose. `path` is what follows the repository's own address.
 * All that is asked for one installation keeps one pace: a write waits here until a second after the one before it, and
 * once GitHub says it was too much, nothing is sent until the time it gave, and each call throws GitHubWait.
 */
export async function callRepo(repo: AppRepo, purpose: RepoPurpose, path: string, opts: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<any> {
  const token = await repoToken(repo, purpose);
  if ((opts.method ?? 'GET') !== 'GET') {
    const p = paceOf(repo.installationId), now = Date.now(), at = Math.max(now, p.writeAt);
    p.writeAt = at + WRITE_EVERY_MS;
    if (at > now) await Bun.sleep(at - now);
  }
  try { return await ask(repo.installationId, `/repositories/${repo.repositoryId}/${path}`, token, opts); }
  catch (e) {
    // Revoked since: the App was suspended or taken away. The next call asks for another.
    if (e instanceof GitHubError && e.status === 401) repoTokens.delete(tokenKey(repo, purpose));
    throw e;
  }
}

// installation_id → the GitHub account (login) it belongs to.
export async function installationAccount(installationId: number): Promise<{ login: string; type: string } | null> {
  try {
    const r = await callGitHub(`/app/installations/${installationId}`, githubAppJwt());
    return { login: r?.account?.login ?? '', type: r?.account?.type ?? '' };
  } catch { return null; }
}

/** Where GitHub sends the App's pushes (server.ts). */
export const APP_WEBHOOK_PATH = '/v1/apps/github/webhook';
/** Its whole address on this control plane, or null when that has not been told its own (PT_PUBLIC_API_URL). */
function appWebhookUrl(): string | null {
  try { return new URL(APP_WEBHOOK_PATH, configuredPublicApiUrl()).href; } catch { return null; }
}
/** How long an answer of sentByApp is reused, and how long GitHub has to give one: a page waits for it. */
const ARRIVE_MS = 60_000, ARRIVE_WAIT_MS = 3_000, MAX_ARRIVE_KEPT = 1_000;
const arrive = new Map<string, { until: number; answer: Promise<boolean> }>();
function reused(key: string, ask: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
  const hit = arrive.get(key);
  if (hit && hit.until > Date.now()) return hit.answer;
  if (arrive.size >= MAX_ARRIVE_KEPT) arrive.clear();
  const answer = ask(AbortSignal.timeout(ARRIVE_WAIT_MS)).catch(() => false);
  arrive.set(key, { until: Date.now() + ARRIVE_MS, answer });
  return answer;
}

/**
 * Whether the GitHub App is set up to send the pushes to `repo` (owner/name) here through this connection. Asked of
 * GitHub, not taken from our settings: the App must listen for pushes, send them as JSON to this control plane's own
 * address, and have been given this repository, which one that anybody can read need not be. False also when GitHub does
 * not say. True is not that they arrive: GitHub tells neither whether the App's webhook is active nor what its secret is.
 */
export async function sentByApp(conn: Pick<Conn, 'kind' | 'installationId'>, repo: string): Promise<boolean> {
  const ours = appWebhookUrl();
  if (conn.kind !== 'github_app_installation' || !githubWebhookSecret() || !ours) return false;
  const app = cfgString(K.GITHUB_APP_ID);
  const [sends, given] = await Promise.all([
    reused(`app:${app}`, async (signal) => {
      const [me, hook] = await Promise.all([callGitHub('/app', githubAppJwt(), { signal }), callGitHub('/app/hook/config', githubAppJwt(), { signal })]);
      return !!me?.events?.includes('push') && hook?.content_type === 'json' && new URL(hook.url).href === ours;
    }),
    reused(`repo:${app}:${conn.installationId}:${repo.toLowerCase()}`, async (signal) => {
      const i = await callGitHub(`/repos/${repo}/installation`, githubAppJwt(), { signal });
      return i?.id === conn.installationId && !i.suspended_at;
    }),
  ]);
  return sends && given;
}

// OAuth code → user access token (used to VERIFY the installer owns the install;
// GitHub warns the installation_id query param is spoofable).
export async function exchangeOAuthCode(code: string): Promise<string | null> {
  const clientId = cfgString(K.GITHUB_APP_CLIENT_ID);
  const clientSecret = cfgString(K.GITHUB_APP_CLIENT_SECRET);
  if (!clientId || !clientSecret) return null;
  return exchangeCodeAs(clientId, clientSecret, code, UA);
}

export const userHasInstallation = (userToken: string, installationId: number): Promise<boolean> =>
  userHasInstallationAs(userToken, installationId, UA);

// Resolve a connection → a usable git clone token. An App's is not stored with the connection; the build it is given to
// carries it in its host command until it ends (worker.ts closeBuild).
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

const REPOS_PER_PAGE = 100;
/** The pages one search request reads; the caller asks for the ones after them. */
const SEARCH_PAGES = 10;
/** How long a page is reused: a search reads every page, and each letter typed is a search. */
const PAGE_MS = 60_000;
/** At most 50,000 repositories over all connections. */
const MAX_PAGES_KEPT = 500;

/** `last`: the number of the listing's last page, or of a later page when GitHub does not say how many there are. */
type RepoPage = { repos: RepoRef[]; last: number };
const kept = new Map<string, { until: number; page: Promise<RepoPage> }>();

async function readRepoPage(conn: Conn, page: number): Promise<RepoPage> {
  const token = await connectionToken(conn);
  const app = conn.kind === 'github_app_installation';
  const path = app ? '/installation/repositories?' : '/user/repos?sort=updated&visibility=all&';
  let link = '';
  const r = await callGitHub(`${path}per_page=${REPOS_PER_PAGE}&page=${page}`, token, { onResponse: (h) => { link = h.get('link') ?? ''; } });
  const some: any[] = (app ? r?.repositories : Array.isArray(r) ? r : null) ?? [];
  const last = Number(/[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(link)?.[1]) || (/rel="next"/.test(link) ? page + 1 : page);
  return { repos: some.map(mapRepo), last };
}

function repoPage(conn: Conn, n: number): Promise<RepoPage> {
  const key = `${conn.id}:${n}`, now = Date.now(), hit = kept.get(key);
  if (hit && hit.until > now) return hit.page;
  const page = readRepoPage(conn, n);
  kept.delete(key);
  kept.set(key, { until: now + PAGE_MS, page });
  page.catch(() => { if (kept.get(key)?.page === page) kept.delete(key); });
  // Oldest first, so the first one worth keeping ends it.
  for (const [k, v] of kept) { if (kept.size <= MAX_PAGES_KEPT && v.until > now) break; kept.delete(k); }
  return page;
}

/**
 * The repositories a connection can reach, for the repo picker: one page of them, or with `q` those whose name holds it.
 * `next` is the cursor of the rest, null at the end. A search reads the connection's own listing: GitHub's search also
 * answers with public repositories the connection was never given.
 */
export async function connectionRepos(conn: Conn, { q = '', cursor = 1 }: { q?: string; cursor?: number } = {}): Promise<{ repos: RepoRef[]; next: number | null }> {
  if (!q && cursor === 1) for (const k of kept.keys()) if (k.startsWith(`${conn.id}:`)) kept.delete(k);   // a listing starts from what is there now
  const first = await repoPage(conn, cursor);
  const to = q ? Math.min(first.last, cursor + SEARCH_PAGES - 1) : cursor;
  const rest = await Promise.all(Array.from({ length: Math.max(0, to - cursor) }, (_, i) => repoPage(conn, cursor + 1 + i)));
  const name = q.toLowerCase();
  return {
    repos: [first, ...rest].flatMap((p) => p.repos).filter((r) => r.full_name.toLowerCase().includes(name)),
    next: to < first.last ? to + 1 : null,
  };
}

// Verify a PAT works + return the account login (for display + a fast fail on
// a bad token at connect time).
export async function patAccount(pat: string): Promise<{ login: string }> {
  const u = await callGitHub('/user', pat);
  return { login: u?.login ?? '' };
}
