// A live link limited to origins: POST /v1/browsers/:id/live-url {allowed_origins, allow_subdomains}.
//
// The origins a caller names become rules (guest/origin-guard.cjs), carried in the link's signed
// token (live.ts LiveClaims `a`), so neither the link's holder nor anyone else can change them:
//   https://www.example.com          that origin only: scheme, host and port
//   https://*.example.com            with allow_subdomains: the origin's registrable domain (its
//                                    eTLD+1, by the Public Suffix List with its private section,
//                                    so a site on github.io or vercel.app is one site, not all of
//                                    them) and every host under it, same scheme and port.
// Each rule is enforced in two places: by the control plane on the link's own commands and on which
// tabs it shows (liveScope.ts policyFor), and in the guest on every top-level navigation while the
// link is connected (guest/origin-guard.cjs, the CDP proxy's part 8).

import { getDomain } from 'tldts';
import { BrowserError } from './service';
import { filter } from './liveScope';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const guard = require('./guest/origin-guard.cjs') as {
  parseRule(s: string): { scheme: string; host: string; port: string; sub: boolean; text: string } | null;
  parseRules(list: unknown): { scheme: string; host: string; port: string; sub: boolean; text: string }[] | null;
  allows(rules: unknown[], url: string): boolean;
  shows(rules: unknown[], url: string | undefined): boolean;
  opens(rules: unknown[], url: string | undefined): boolean;
  MAX_RULES: number;
  PARAM: string;
};
export const originGuard = guard;

/** At most this many origins on one link (the guest's own cap). */
export const ALLOWED_ORIGINS_MAX = guard.MAX_RULES;

export type OriginLimit = {
  /** As the caller named them, each one written as its origin. */
  allowed_origins: string[];
  allow_subdomains: boolean;
  /** What is enforced (the rules above). */
  origin_rules: string[];
};

const bad = (msg: string) => new BrowserError(400, 'bad_request', `allowed_origins: ${msg}`);

/**
 * The caller's allowed_origins, checked and written as rules. Each must be an http(s) origin on the
 * public web (no path, query, fragment or credentials; not a loopback, private or link-local
 * address, a localhost name, or Chromium's DevTools port), as a drive link's own destinations must
 * be. With allow_subdomains, a host that is itself a public suffix is refused, and an IP address
 * keeps its exact origin.
 */
export function originLimit(origins: readonly string[], allowSubdomains = false): OriginLimit {
  if (!origins.length) throw bad('name at least one origin');
  if (origins.length > ALLOWED_ORIGINS_MAX) throw bad(`at most ${ALLOWED_ORIGINS_MAX} origins`);
  const named: string[] = [], rules: string[] = [];
  for (const raw of origins) {
    let u: URL;
    try { u = new URL(raw); } catch { throw bad(`${JSON.stringify(raw)} is not a URL`); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw bad(`${JSON.stringify(raw)} is not an http(s) origin`);
    if (u.username || u.password) throw bad(`${JSON.stringify(raw)} carries credentials`);
    if (u.pathname !== '/' || u.search || u.hash || /[?#]/.test(raw)) throw bad(`${JSON.stringify(raw)} is not an origin (no path, query or fragment)`);
    if (!filter.publicHttp(u) || u.hostname.endsWith('.')) throw bad(`${JSON.stringify(raw)} is not on the public web`);
    const origin = `${u.protocol}//${u.host}`;
    if (!named.includes(origin)) named.push(origin);
    let rule = origin;
    const ip = u.hostname.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname);
    if (allowSubdomains && !ip) {
      const site = getDomain(u.hostname, { allowPrivateDomains: true });
      if (!site) throw bad(`${u.hostname} is a public suffix: allow_subdomains needs a site under it`);
      rule = `${u.protocol}//*.${site}${u.port ? `:${u.port}` : ''}`;
    }
    if (!guard.parseRule(rule)) throw bad(`${JSON.stringify(raw)} cannot be enforced as an origin`);
    if (!rules.includes(rule)) rules.push(rule);
  }
  return { allowed_origins: named, allow_subdomains: allowSubdomains, origin_rules: rules };
}
