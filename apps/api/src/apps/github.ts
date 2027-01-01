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
export const UA = 'Platinum-Apps';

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
const PURPOSES = { clone: { contents: 'read' }, status: { statuses: 'write' }, pull: { pull_requests: 'read' }, comment: { pull_requests: 'write' } } as const;
export type RepoPurpose = keyof typeof PURPOSES;

/** Nothing more can go to GitHub for an installation before `until`: it said so, or too many writes are in line already. */
export class GitHubWait extends GitHubError {
  constructor(readonly until: number) { super(429, 'no more can be sent to GitHub for this connection yet'); }
}

/** What GitHub asks of a client: a second between two writes, and a minute, then longer, after a refusal that gives no time. */
const WRITE_EVERY_MS = 1_000, WAIT_MS = 60_000;
/** Writes in line for one installation at most, the one being sent included: the last is sent about as many seconds later. */
const MAX_WRITES = 30;
/** What the App may not do is asked again after this long: its owner can have approved it since. */
const DENIED_MS = 10 * 60_000;
/** Tokens remembered at most, and installations that nothing holds back. */
const MAX_KEPT = 1_000;

/**
 * What THIS PROCESS knows of an installation: when its next write may go, how many are in line and where that ends, until
 * when nothing may be sent and how often in a row GitHub said so, and what it said the App may not do, by purpose. GitHub
 * counts per installation, whoever asks, and no process knows what another sends. So only one may write: the leader
 * (leader.ts).
 */
type Pace = { writeAt: number; writes: number; line: Promise<void>; waitUntil: number; told: number; denied: Partial<Record<RepoPurpose, { until: number; why: GitHubError }>> };
const paces = new Map<number, Pace>();
const idle = (p: Pace, now: number): boolean => !p.writes && p.writeAt <= now && p.waitUntil <= now && !Object.values(p.denied).some((d) => d.until > now);
function paceOf(installationId: number): Pace {
  let p = paces.get(installationId);
  if (!p) {
    const now = Date.now();
    if (paces.size >= MAX_KEPT) for (const [id, q] of paces) if (idle(q, now)) paces.delete(id);
    paces.set(installationId, p = { writeAt: 0, writes: 0, line: Promise.resolve(), waitUntil: 0, told: 0, denied: {} });
  }
  return p;
}
/** Throws what GitHub said last, while that holds: to wait, for the whole installation, or that the App may not, for this purpose only. */
function heldBack(p: Pace, purpose: RepoPurpose): void {
  const now = Date.now(), no = p.denied[purpose];
  if (p.waitUntil > now) throw new GitHubWait(p.waitUntil);
  if (no && no.until > now) throw no.why;
}

/** Whether GitHub refused because of how much it was asked. A 403 is also how it refuses what the App may not do. */
const tooMuch = (e: unknown, h?: Headers): boolean => e instanceof GitHubError && (e.status === 429
  || (e.status === 403 && (!!h?.get('retry-after') || h?.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(e.message))));
/** Whether it refused because the App was not given the permission. One repository the installation has not got is refused in other words. */
export const mayNot = (e: unknown): e is GitHubError => e instanceof GitHubError && (e.status === 403 || e.status === 422)
  && /not accessible by integration|permissions requested are not granted/i.test(e.message);
function waitMs(told: number, h?: Headers): number {
  const after = Number(h?.get('retry-after')), reset = Number(h?.get('x-ratelimit-reset'));
  if (after > 0) return after * 1000;
  if (h?.get('x-ratelimit-remaining') === '0' && reset > 0) return Math.max(WRITE_EVERY_MS, reset * 1000 - Date.now());
  return WAIT_MS * 2 ** Math.min(told - 1, 6);
}

/** One request for an installation, unless something GitHub said holds it back. */
async function ask(installationId: number, purpose: RepoPurpose, path: string, token: string, opts: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<any> {
  const p = paceOf(installationId);
  heldBack(p, purpose);
  let h: Headers | undefined;
  try {
    const r = await callGitHub(path, token, { ...opts, onResponse: (x) => { h = x; } });
    p.told = 0;
    return r;
  } catch (e) {
    if (!tooMuch(e, h)) {
      if (mayNot(e)) p.denied[purpose] = { until: Date.now() + DENIED_MS, why: e };
      throw e;
    }
    // Requests sent together are refused together: told once.
    if (p.waitUntil <= Date.now()) p.told++;
    p.waitUntil = Math.max(p.waitUntil, Date.now() + waitMs(p.told, h));
    throw new GitHubWait(p.waitUntil);
  }
}

/** `p`, or why `signal` ended when that comes first. */
function unless<T>(signal: AbortSignal | undefined, p: Promise<T>): Promise<T> {
  if (!signal) return p;
  return new Promise((ok, no) => {
    const stop = () => no(signal.reason);
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
    void p.then(ok, no).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * Send a write when its turn comes: one at a time, a second after the one before it was sent. It does not get in line
 * while GitHub holds it back, nor behind MAX_WRITES others. Once `signal` ends it leaves, and those behind it move up.
 */
async function inTurn<T>(p: Pace, purpose: RepoPurpose, send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  heldBack(p, purpose);
  if (p.writes >= MAX_WRITES) throw new GitHubWait(Date.now() + MAX_WRITES * WRITE_EVERY_MS);
  const before = p.line;
  let leave!: () => void;
  p.line = new Promise((done) => { leave = done; });
  p.writes++;
  try {
    await unless(signal, before);
    // What the one before it was told holds for all that waited behind it.
    heldBack(p, purpose);
    await unless(signal, Bun.sleep(Math.max(0, p.writeAt - Date.now())));
    return await send();
  } finally {
    p.writes--;
    void before.then(leave);
  }
}

type RepoToken = { until: number; token: Promise<string> };
const repoTokens = new Map<string, RepoToken>();
const tokenKey = (r: AppRepo, purpose: RepoPurpose) => `${r.repositoryId}:${r.installationId}:${purpose}`;

/** A token for `purpose` in this repository, and for nothing else anywhere. Reused until 5 minutes before its hour is over. */
export async function repoToken(repo: AppRepo, purpose: RepoPurpose): Promise<string> {
  const key = tokenKey(repo, purpose), hit = repoTokens.get(key);
  if (hit && hit.until > Date.now()) return hit.token;
  const made = ask(repo.installationId, purpose, `/app/installations/${repo.installationId}/access_tokens`, githubAppJwt(), {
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
 * Only the leader may write (Pace). A write waits here for its turn, or until `signal` ends. Once GitHub says it was too
 * much, every call for the installation throws GitHubWait until the time it gave; once it says that the App may not do
 * this, every call for this purpose throws that for ten minutes. Neither asks it again before.
 */
export async function callRepo(repo: AppRepo, purpose: RepoPurpose, path: string, opts: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<any> {
  const p = paceOf(repo.installationId), write = (opts.method ?? 'GET') !== 'GET';
  const send = async () => {
    // Looked up when it is sent: while a write waited its token can have run out, or been revoked.
    const token = await unless(opts.signal, repoToken(repo, purpose));
    if (write) p.writeAt = Date.now() + WRITE_EVERY_MS;
    try { return await ask(repo.installationId, purpose, `/repositories/${repo.repositoryId}/${path}`, token, opts); }
    catch (e) {
      // The App was suspended or taken away, or may do less than when it was made. The next call asks for another.
      if (mayNot(e) || (e instanceof GitHubError && e.status === 401)) repoTokens.delete(tokenKey(repo, purpose));
      throw e;
    }
  };
  return write ? inTurn(p, purpose, send, opts.signal) : send();
}

// installation_id → the GitHub account (login) it belongs to.
export async function installationAccount(installationId: number): Promise<{ login: string; type: string } | null> {
  try {
    const r = await callGitHub(`/app/installations/${installationId}`, githubAppJwt());
    return { login: r?.account?.login ?? '', type: r?.account?.type ?? '' };
  } catch { return null; }
}

/** Where GitHub sends the App's events (server.ts). */
export const APP_WEBHOOK_PATH = '/v1/apps/github/webhook';
const hrefOf = (url: string, base?: string): string | null => { try { return new URL(url, base).href; } catch { return null; } };

/** How long GitHub's answer is reused, and how long it has to give one: a page waits for it. */
const ANSWER_MS = 60_000, ANSWER_WAIT_MS = 3_000, MAX_ANSWERS_KEPT = 1_000;
const answers = new Map<string, { until: number; answer: Promise<any> }>();
/**
 * What GitHub answers the App itself at `path`: null when there is no such thing, undefined when it did not say. An answer
 * that breaks off reads as {} (github/client.ts), so one without the `fields` a whole one has did not say either.
 */
function toldApp(path: string, ...fields: string[]): Promise<any> {
  const key = `${cfgString(K.GITHUB_APP_ID)} ${path}`, hit = answers.get(key);
  if (hit && hit.until > Date.now()) return hit.answer;
  if (answers.size >= MAX_ANSWERS_KEPT) answers.clear();
  const answer = (async () => {
    const a = await callGitHub(path, githubAppJwt(), { signal: AbortSignal.timeout(ANSWER_WAIT_MS) });
    return fields.every((f) => f in a) ? a : undefined;
  })().catch((e) => e instanceof GitHubError && e.status === 404 ? null : undefined);
  answers.set(key, { until: Date.now() + ANSWER_MS, answer });
  return answer;
}

/** owner/name of a github.com address, as GitHub compares them. */
export const gitHubName = (repo: string): string | null => /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/*$/i.exec(repo)?.[1]?.toLowerCase() ?? null;

/** 'unknown': GitHub did not say, just now. */
export type Allowed = 'yes' | 'no' | 'unknown';
export type RepoAccess = {
  /** The GitHub App is set up to send the repository's pushes here. */
  pushes: Allowed;
  /** It may write on a commit whether its deploy worked. */
  commit_statuses: Allowed;
  /** It is set up to send the repository's pull requests here, and may comment on them. */
  pull_requests: Allowed;
  /** Where an owner of the GitHub account can accept a permission that the App asks for and lacks for one of these. */
  approve_url: string | null;
};
const NOTHING: RepoAccess = { pushes: 'no', commit_statuses: 'no', pull_requests: 'no', approve_url: null };

/** What `read` finds in an answer of toldApp; undefined when there was none. */
const known = (answer: any, read: (a: any) => boolean): boolean | undefined => answer === undefined ? undefined : answer !== null && read(answer);
/** All of `parts` are needed: one that is false decides, whatever is not known of the others. */
const allowed = (...parts: (boolean | undefined)[]): Allowed => parts.includes(false) ? 'no' : parts.includes(undefined) ? 'unknown' : 'yes';

/**
 * What a connection allows for `repo` (owner/name). Asked of GitHub, not taken from our settings: the App must have been
 * given this repository, which one that anybody can read need not be. For events it must also listen for them and send
 * them as JSON to this control plane's own address. 'yes' is not that they arrive: GitHub tells neither whether the App's
 * webhook is active nor what its secret is. A permission the App asks for is its own only once the account accepts it.
 */
export async function repoAccess(conn: Pick<Conn, 'kind' | 'installationId'> | undefined, repo: string): Promise<RepoAccess> {
  if (conn?.kind !== 'github_app_installation' || !cfgString(K.GITHUB_APP_ID) || !cfgString(K.GITHUB_APP_PRIVATE_KEY)) return NOTHING;
  const [app, hook, install] = await Promise.all([toldApp('/app', 'events', 'permissions'), toldApp('/app/hook/config', 'url', 'content_type'),
    toldApp(`/repos/${repo.toLowerCase()}/installation`, 'id', 'suspended_at', 'permissions')]);
  const given = known(install, (i) => i.id === conn.installationId && !i.suspended_at);
  if (given === false) return NOTHING;
  const ours = githubWebhookSecret() ? hrefOf(APP_WEBHOOK_PATH, configuredPublicApiUrl()) : null;
  const here = !!ours && known(hook, (h) => h.content_type === 'json' && hrefOf(h.url) === ours);
  const hears = (event: string) => known(app, (a) => Array.isArray(a.events) && a.events.includes(event));
  const may = (permission: string) => known(install, (i) => i.permissions?.[permission] === 'write');
  const waits = (permission: string) => app?.permissions?.[permission] === 'write' && may(permission) === false;
  return {
    pushes: allowed(here, hears('push'), given),
    commit_statuses: allowed(may('statuses')),
    pull_requests: allowed(here, hears('pull_request'), may('pull_requests')),
    approve_url: waits('statuses') || waits('pull_requests') ? install.html_url ?? null : null,
  };
}

/** The number that GitHub gave `repo` (owner/name), read with a connection's own access. */
export async function repositoryNumber(conn: Conn, repo: string): Promise<number> {
  const r = await callGitHub(`/repos/${repo}`, await connectionToken(conn));
  if (!Number.isSafeInteger(r?.id)) throw new GitHubError(502, "GitHub's answer has no number for the repository");
  return r.id;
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
  const some = app ? r?.repositories : r;
  // An answer that breaks off reads as {} (github/client.ts), and is not an account without repositories.
  if (!Array.isArray(some)) throw new GitHubError(502, "GitHub's answer has no list of repositories");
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
