// PTXP (the Platinum Experience) is private: it exists only for an org with
// flags.ptxp_enabled / its limits.org_overrides[org].ptxp (apps/api config.ts
// ptxpEnabled). This is the web's one check, for every PTXP page and route
// (/ptxp, /ptxp/app, /ptxp/install.sh, /ptxp/migrate.md, /ptxp/releases/…),
// run by proxy.ts before any of them renders:
//
//   - a browser is checked by its session cookie;
//   - a CLI, the installer or a box fetching a release by its API key,
//     `Authorization: Bearer pt_live_…`;
//   - either way the control plane answers GET /v1/auth/me, and only
//     `features.ptxpEnabled === true` is a yes.
//
// Anything else — anonymous, a key of another org, a rejected key, the API
// unreachable — is a no, and the caller answers exactly what an unknown path
// answers (404), so the pages' existence is not revealed.
import { API_ORIGIN } from './site';

/** Paths that are PTXP's alone. */
export const PTXP_PATHS = /^\/(?:ptxp|experience)(?:\/|$)/;

/** A cookie this request could be signed in with (apps/api server.ts auth middleware). */
const SESSION_COOKIE = /(?:^|;\s*)(?:__Secure-)?(?:pt\.session_token|pt_session)=/;

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The credentials worth asking the control plane about; null when there are none. */
export function credentials(headers: Headers): { cookie?: string; authorization?: string } | null {
  const cookie = headers.get('cookie') ?? '';
  const authorization = headers.get('authorization') ?? '';
  const out: { cookie?: string; authorization?: string } = {};
  if (SESSION_COOKIE.test(cookie)) out.cookie = cookie;
  if (/^Bearer\s+\S+/i.test(authorization)) out.authorization = authorization;
  return out.cookie || out.authorization ? out : null;
}

/**
 * Whether the caller's org has PTXP. Never throws; a no costs no request when
 * there is no credential at all (every anonymous visitor and crawler).
 */
export async function ptxpAccess(headers: Headers, opts: { fetch?: Fetch; api?: string; timeoutMs?: number } = {}): Promise<boolean> {
  const cred = credentials(headers);
  if (!cred) return false;
  const f = opts.fetch ?? fetch;
  try {
    const r = await f(`${(opts.api ?? API_ORIGIN).replace(/\/$/, '')}/v1/auth/me`, {
      headers: { accept: 'application/json', ...cred },
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
    if (!r.ok) return false;
    const me = (await r.json()) as { features?: { ptxpEnabled?: unknown } } | null;
    return me?.features?.ptxpEnabled === true;
  } catch {
    return false;
  }
}

/** Headers for a PTXP response someone was allowed to see: per caller, never indexed. */
export const PTXP_PRIVATE_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['cache-control', 'private, no-store'],
  ['x-robots-tag', 'noindex, nofollow'],
  ['vary', 'Cookie, Authorization'],
];

/** What an agent link opens, and nothing else. */
export const LINK_PATHS = /^\/ptxp\/(?:move\.md|install\.sh|releases\/.+)$/;
export const LINK_PREFIX = 'ptxpl_';

/** The agent link a request carries: `?k=` or `Authorization: Bearer ptxpl_…`. */
export function linkToken(url: URL, headers: Headers): string | null {
  const k = url.searchParams.get('k');
  if (k && k.startsWith(LINK_PREFIX) && k.length <= 512) return k;
  const m = /^Bearer\s+(ptxpl_\S{1,506})$/i.exec(headers.get('authorization') ?? '');
  return m ? m[1] : null;
}

/** Whether the control plane accepts this agent link. Never throws; fails closed. */
export async function linkAccess(token: string, opts: { fetch?: Fetch; api?: string; timeoutMs?: number } = {}): Promise<boolean> {
  const f = opts.fetch ?? fetch;
  try {
    const r = await f(`${(opts.api ?? API_ORIGIN).replace(/\/$/, '')}/v1/ptxp/agent-link/check`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
    if (!r.ok) return false;
    const v = (await r.json()) as { ok?: unknown } | null;
    return v?.ok === true;
  } catch {
    return false;
  }
}
