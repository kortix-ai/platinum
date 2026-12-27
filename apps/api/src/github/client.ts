// GitHub REST plumbing shared by every feature that talks to a GitHub App:
// the API call, the App's RS256 JWT, the OAuth code exchange, the check
// that a user can access an installation, and the webhook signature. Each feature owns its own App
// credentials and passes them in; nothing here reads config.

import { createHmac, createPrivateKey, createSign, timingSafeEqual } from 'crypto';

const GH_API = 'https://api.github.com';

/** A non-2xx answer from GitHub. The message is the one callers already show. */
export class GitHubError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// Thin fetch wrapper for api.github.com with a 10s timeout, or `signal` when that ends sooner. `token` is a JWT
// (App auth) or an access token — both go in the Bearer header. `onResponse`
// sees every answer's headers, 2xx or not (a caller tracking its rate limit).
// A 2xx answer whose body breaks off, or is no JSON, reads as {}: a caller to
// which "none" and "not said" differ looks for the fields a whole one has.
export async function callGitHub(
  path: string, token: string, opts: { method?: string; body?: any; userAgent?: string; onResponse?: (h: Headers) => void; signal?: AbortSignal } = {},
): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(path.startsWith('http') ? path : GH_API + path, {
      method: opts.method ?? 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': opts.userAgent ?? 'Platinum',
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal ? AbortSignal.any([ctrl.signal, opts.signal]) : ctrl.signal,
    });
    try { opts.onResponse?.(res.headers); } catch { /* the caller's bookkeeping never fails the call */ }
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status}: ${data?.message ?? 'request failed'}`);
    return data;
  } finally { clearTimeout(timer); }
}

// A PEM as an operator pastes it: literal `\n` escapes (env files), or line
// breaks flattened to spaces (a single-line form field). Both become the
// multi-line PEM the crypto library reads; anything else is returned as given.
export function normalizePem(pem: string): string {
  const s = pem.replace(/\\n/g, '\n').trim();
  const m = /^(-----BEGIN [A-Z0-9 ]+-----)\s*([\s\S]*?)\s*(-----END [A-Z0-9 ]+-----)$/.exec(s);
  if (!m) return s;
  return `${m[1]}\n${m[2].replace(/\s+/g, '\n')}\n${m[3]}\n`;
}

/** Why a PEM private key cannot be used, or null when it can (an empty value is unset, not invalid). */
export function privateKeyProblem(pem: unknown): string | null {
  if (typeof pem !== 'string' || !pem.trim()) return null;
  try { createPrivateKey(normalizePem(pem)); return null; }
  catch (e) { return `not a readable PEM private key (${(e as Error).message}): paste the whole .pem file GitHub gave you`; }
}

// App JWT (RS256), iss = App id / client id, ≤10-min expiry (we use 9).
export function appJwt(iss: string, pem: string): string {
  const key = normalizePem(pem);
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const body = b64({ iss, iat: now - 60, exp: now + 540 });
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(key, 'base64url');
  return `${head}.${body}.${sig}`;
}

/**
 * OAuth code → user access token, used once to verify an installer and never
 * stored. Null when GitHub refuses the code; throws when it does not answer.
 */
export async function redeemOAuthCode(
  clientId: string, clientSecret: string, code: string, userAgent = 'Platinum',
): Promise<string | null> {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': userAgent },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
  });
  const d: any = await res.json().catch(() => ({}));
  if (d?.access_token) return d.access_token;
  // A refusal is a 200 with an `error`, or a 4xx.
  if (d?.error || (res.status >= 400 && res.status < 500 && res.status !== 429)) return null;
  throw new GitHubError(res.ok ? 502 : res.status, res.ok ? "GitHub's answer has no token" : `GitHub ${res.status}: request failed`);
}

/** redeemOAuthCode, with null also when GitHub does not answer. */
export const exchangeOAuthCode = (...a: Parameters<typeof redeemOAuthCode>): Promise<string | null> => redeemOAuthCode(...a).catch(() => null);

/**
 * Does the GitHub user behind `userToken` have access to `installationId`?
 * GitHub's own guidance: the `installation_id` on the setup callback is
 * spoofable and must be checked against GET /user/installations with the
 * installer's user token, or anyone could bind another account's install.
 * Throws when GitHub refuses the token or does not answer with a list.
 */
export async function findUserInstallation(userToken: string, installationId: number, userAgent?: string): Promise<boolean> {
  for (let page = 1; page <= 10; page++) {
    const list = (await callGitHub(`/user/installations?per_page=100&page=${page}`, userToken, { userAgent }))?.installations;
    if (!Array.isArray(list)) throw new GitHubError(502, "GitHub's answer has no list of installations");
    if (list.some((i) => Number(i?.id) === installationId)) return true;
    if (list.length < 100) return false;
  }
  return false;
}

/** findUserInstallation, with false also when GitHub does not answer. */
export const userHasInstallation = (...a: Parameters<typeof findUserInstallation>): Promise<boolean> => findUserInstallation(...a).catch(() => false);

/** X-Hub-Signature-256 is the HMAC-SHA256 of exactly these bytes under `secret`. Constant time. */
export function webhookSignatureValid(body: Uint8Array, header: string | null | undefined, secret: string): boolean {
  if (!secret || !header?.startsWith('sha256=')) return false;
  const want = Buffer.from('sha256=' + createHmac('sha256', secret).update(body).digest('hex'));
  const got = Buffer.from(header);
  return want.length === got.length && timingSafeEqual(want, got);
}
