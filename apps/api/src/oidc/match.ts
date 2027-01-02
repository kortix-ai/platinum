// Which trust, if any, admits a verified CI identity token — and what a trust
// may say in the first place.
//
// Globs: `*` matches any run of characters (including none, `/` and `:`), `?`
// exactly one. Everything else is literal and case-sensitive, and a pattern
// matches the WHOLE value. There is no escape: a literal `*` cannot be written.
//
// THE TENANT PIN. GitHub Actions, gitlab.com and Buildkite are each one issuer
// for every customer: a trust that says only `issuer = token.actions.
// githubusercontent.com, sub = *` admits every workflow on GitHub. So a trust on
// a shared issuer must pin its tenant, either in the subject's literal prefix or
// in an exact-value claim (TENANT_PINS). Any other issuer (a self-managed GitLab,
// say) is one tenant already, and needs only a subject or claim with some
// literal text.

import { boundApp } from '../appScope';

export const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
export const GITLAB_ISSUER = 'https://gitlab.com';
export const BUILDKITE_ISSUER = 'https://agent.buildkite.com';

export const PATTERN_MAX = 512;
export const CLAIMS_MAX = 16;
const CLAIM_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

type Pin = { subject: RegExp; claims: string[]; example: string };
// Subject prefixes are tested against the pattern's literal prefix (the text
// before its first wildcard), so `repo:acme/*` pins and `repo:acme*` does not:
// the latter would also admit `repo:acme-evil/...`.
const TENANT_PINS: Record<string, Pin> = {
  [GITHUB_ISSUER]: {
    subject: /^repo:[^/*?]+\//,
    claims: ['repository_owner', 'repository_owner_id', 'repository', 'repository_id', 'enterprise', 'enterprise_id'],
    example: 'repo:<owner>/<repo>:* or claims.repository_owner_id',
  },
  [GITLAB_ISSUER]: {
    subject: /^project_path:[^/*?]+\//,
    claims: ['namespace_path', 'namespace_id', 'project_path', 'project_id'],
    example: 'project_path:<group>/<project>:* or claims.namespace_id',
  },
  [BUILDKITE_ISSUER]: {
    subject: /^organization:[^:*?]+:/,
    claims: ['organization_slug', 'organization_id'],
    example: 'organization:<org-slug>:pipeline:<pipeline-slug>:* or claims.organization_slug',
  },
};

/** https, lowercase scheme and host, default port dropped, no trailing slash, no query/fragment/credentials. Throws when not an issuer URL. */
export function normalizeIssuer(raw: string): string {
  if (typeof raw !== 'string' || raw.length > 512) throw new Error('issuer must be an https URL');
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error('issuer must be an https URL'); }
  if (u.protocol !== 'https:') throw new Error('issuer must be an https URL');
  if (u.username || u.password || u.search || u.hash) throw new Error('issuer must not carry credentials, a query or a fragment');
  const path = u.pathname.replace(/\/+$/, '');
  return `https://${u.host.toLowerCase()}${path}`;
}

export function isGlobChar(c: string): boolean { return c === '*' || c === '?'; }
export function isLiteral(p: string): boolean { return !/[*?]/.test(p); }
/** The pattern's text before its first wildcard. */
export function literalPrefix(p: string): string { const i = p.search(/[*?]/); return i < 0 ? p : p.slice(0, i); }

const compiled = new Map<string, RegExp>();
export function globToRegExp(pattern: string): RegExp {
  let re = compiled.get(pattern);
  if (re) return re;
  let src = '^';
  for (const ch of pattern) {
    if (ch === '*') src += '[\\s\\S]*';
    else if (ch === '?') src += '[\\s\\S]';
    // Only the syntax characters: under the `u` flag, escaping anything else is a SyntaxError.
    else src += ch.replace(/[\\^$.|+()[\]{}]/g, '\\$&');
  }
  re = new RegExp(src + '$', 'u');
  if (compiled.size > 2000) compiled.clear();
  compiled.set(pattern, re);
  return re;
}
export function globMatch(pattern: string, value: string): boolean { return globToRegExp(pattern).test(value); }

/** A claim as text: strings as they are, numbers and booleans spelled out; anything else matches nothing. */
export function claimText(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return String(v);
  return null;
}

export function audienceMatches(aud: unknown, want: string): boolean {
  if (typeof aud === 'string') return aud === want;
  if (Array.isArray(aud)) return aud.some((a) => a === want);
  return false;
}

export type TrustShape = {
  issuer: string; audience: string; subjectPattern: string; claims: Record<string, string>;
};

/** Refuse a trust that is malformed or would admit other tenants' tokens. Returns the message, or null when fine. */
export function trustProblem(t: TrustShape): string | null {
  if (!t.audience || t.audience.length > 512) return 'audience must be 1-512 characters';
  if (!t.subjectPattern || t.subjectPattern.length > PATTERN_MAX) return `subject_pattern must be 1-${PATTERN_MAX} characters`;
  const names = Object.keys(t.claims);
  if (names.length > CLAIMS_MAX) return `at most ${CLAIMS_MAX} claims`;
  for (const k of names) {
    if (!CLAIM_NAME.test(k)) return `claim name "${k.slice(0, 64)}" is not 1-64 characters of A-Z a-z 0-9 _ . : -`;
    if (k === 'sub' || k === 'iss' || k === 'aud' || k === 'exp' || k === 'nbf' || k === 'iat') {
      return `claim "${k}" is set by issuer, audience and subject_pattern, not in claims`;
    }
    const v = t.claims[k];
    if (typeof v !== 'string' || !v || v.length > PATTERN_MAX) return `claims.${k} must be a glob of 1-${PATTERN_MAX} characters`;
  }
  const literalClaims = names.filter((k) => isLiteral(t.claims[k]));
  const pin = TENANT_PINS[t.issuer];
  if (pin) {
    const subjectPins = pin.subject.test(literalPrefix(t.subjectPattern));
    const claimPins = literalClaims.some((k) => pin.claims.includes(k));
    if (!subjectPins && !claimPins) {
      return `${t.issuer} issues tokens for every customer, so a trust must name yours: subject_pattern like ${pin.example} (exact value, no wildcards)`;
    }
    return null;
  }
  if (!literalPrefix(t.subjectPattern) && literalClaims.length === 0) {
    return 'subject_pattern must start with literal text, or one claim must have an exact value';
  }
  return null;
}

export type TrustRow = TrustShape & { id: string; orgId: string; createdAt: Date; scopes?: string[] };

/** Does this trust admit these (verified) claims? Issuer is matched by the caller's lookup. */
export function trustAdmits(t: TrustRow, claims: Record<string, unknown>): boolean {
  if (!audienceMatches(claims.aud, t.audience)) return false;
  if (typeof claims.sub !== 'string' || !globMatch(t.subjectPattern, claims.sub)) return false;
  for (const [k, pattern] of Object.entries(t.claims ?? {})) {
    const v = claimText(claims[k]);
    if (v === null || !globMatch(pattern, v)) return false;
  }
  return true;
}

/**
 * Does the token come from the tenant this trust names? True when the token
 * satisfies every literal part of the trust: its audience, the subject's literal
 * prefix, and every exact-value claim, and (on a shared issuer) those include
 * the tenant pin. The globbed parts may still fail. This is who may be told
 * about a refused token: an org whose trust names some other tenant, or that
 * only shares the issuer and audience, learns nothing of it. Every trust that
 * admits a token also pins it.
 */
export function trustPinsToken(t: TrustRow, claims: Record<string, unknown>): boolean {
  if (!audienceMatches(claims.aud, t.audience)) return false;
  if (typeof claims.sub !== 'string') return false;
  const prefix = literalPrefix(t.subjectPattern);
  if (!claims.sub.startsWith(prefix)) return false;
  const exact = Object.entries(t.claims ?? {}).filter(([, p]) => isLiteral(p));
  for (const [k, v] of exact) if (claimText(claims[k]) !== v) return false;
  const pin = TENANT_PINS[t.issuer];
  if (pin) return pin.subject.test(prefix) || exact.some(([k]) => pin.claims.includes(k));
  return prefix.length > 0 || exact.length > 0;
}

/** Literal characters in a trust: the more it pins, the more specific it is. */
export function specificity(t: TrustShape): number {
  const lit = (p: string) => p.replace(/[*?]/g, '').length;
  return lit(t.subjectPattern) + Object.values(t.claims ?? {}).reduce((n, p) => n + lit(p), 0);
}

export type Pick<T extends TrustRow> =
  | { ok: true; trust: T }
  | { ok: false; code: 'no_matching_trust' | 'ambiguous_org'; orgs?: string[] };

/**
 * The trust a token logs in with. Matching trusts of more than one organization
 * are ambiguous unless `orgId` names one. Within an organization the most
 * specific trust wins, then one whose key is bound to an app (and of those one
 * that only reads it), then the oldest, then the lowest id, so the answer never
 * depends on row order. Without the second rule an old `*` trust would win over
 * the one that was made later for one app. Other scopes are not compared.
 */
export function pickTrust<T extends TrustRow>(trusts: T[], claims: Record<string, unknown>, orgId?: string): Pick<T> {
  let hits = trusts.filter((t) => trustAdmits(t, claims));
  if (orgId) hits = hits.filter((t) => t.orgId === orgId);
  if (!hits.length) return { ok: false, code: 'no_matching_trust' };
  const orgs = [...new Set(hits.map((t) => t.orgId))];
  if (orgs.length > 1) return { ok: false, code: 'ambiguous_org', orgs };
  const width = (t: T) => { const app = boundApp(t.scopes); return !app ? 2 : app.may === 'write' ? 1 : 0; };
  hits.sort((a, b) => specificity(b) - specificity(a)
    || width(a) - width(b)
    || a.createdAt.getTime() - b.createdAt.getTime()
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ok: true, trust: hits[0] };
}
