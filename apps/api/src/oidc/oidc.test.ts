// OIDC token verification and trust matching, with no database and no network:
// keys are generated here, the issuers' discovery documents and JWKS are served
// from memory (testIssuer.ts), and tokens are shaped like the ones GitHub
// Actions, gitlab.com and Buildkite issue.

import { test, expect, beforeEach } from 'bun:test';
import { verifyOidcToken, __setOidcFetchForTests, OidcError, JWKS_REFRESH_MIN_MS } from './jwt';
import {
  normalizeIssuer, globMatch, trustProblem, trustAdmits, trustPinsToken, pickTrust, specificity,
  GITHUB_ISSUER, GITLAB_ISSUER, BUILDKITE_ISSUER, type TrustRow,
} from './match';
import { canonicalTrust, trustMaker, TrustInputError } from './service';
import { FakeIssuers, makeKey, sign, githubClaims, gitlabClaims, buildkiteClaims, now } from './testIssuer';

const SELF_GITLAB = 'https://gitlab.acme.example';
let fake: FakeIssuers;
const gh = await makeKey('gh-1', 'RS256');
const gh2 = await makeKey('gh-2', 'RS256');
const gl = await makeKey('gl-1', 'RS256');
const bk = await makeKey('bk-1', 'ES256');
const self = await makeKey('self-1', 'EdDSA');
const rogue = await makeKey('gh-1', 'RS256');   // same kid as GitHub's, different key

beforeEach(() => {
  fake = new FakeIssuers();
  fake.add(GITHUB_ISSUER, [gh]);
  fake.add(GITLAB_ISSUER, [gl]);
  fake.add(BUILDKITE_ISSUER, [bk]);
  fake.add(SELF_GITLAB, [self]);
  __setOidcFetchForTests(fake.fetch);
});

const trusted = () => true;
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return e instanceof OidcError ? e.code : `thrown:${(e as any)?.message}`; } };

// ── verification ────────────────────────────────────────────────────────────

test('GitHub (RS256), GitLab (RS256), Buildkite (ES256) and a self-managed issuer (EdDSA) tokens verify', async () => {
  for (const [key, claims] of [[gh, githubClaims()], [gl, gitlabClaims()], [bk, buildkiteClaims()], [self, gitlabClaims({ iss: SELF_GITLAB })]] as const) {
    const v = await verifyOidcToken(await sign(key, claims), trusted);
    expect(v.issuer).toBe(normalizeIssuer(claims.iss));
    expect(v.claims.sub).toBe(claims.sub);
  }
});

test('a token signed by another key under the same kid is refused', async () => {
  expect(await code(verifyOidcToken(await sign(rogue, githubClaims()), trusted))).toBe('bad_signature');
});

test('a tampered payload is refused', async () => {
  const t = await sign(gh, githubClaims());
  const [h, , s] = t.split('.');
  const p = Buffer.from(JSON.stringify(githubClaims({ sub: 'repo:acme/other:ref:refs/heads/main' }))).toString('base64url');
  expect(await code(verifyOidcToken(`${h}.${p}.${s}`, trusted))).toBe('bad_signature');
});

test('alg none and HMAC are refused before any key is fetched', async () => {
  const p = Buffer.from(JSON.stringify(githubClaims())).toString('base64url');
  for (const alg of ['none', 'HS256']) {
    const h = Buffer.from(JSON.stringify({ alg, kid: 'gh-1' })).toString('base64url');
    expect(await code(verifyOidcToken(`${h}.${p}.`, trusted))).toBe('unsupported_alg');
  }
  expect(fake.fetches).toEqual([]);
});

test('an alg the key was not published for is refused (RS256 key, PS256 header)', async () => {
  const t = await sign(gh, githubClaims(), { alg: 'PS256' });
  expect(await code(verifyOidcToken(t, trusted))).toBe('unknown_signing_key');
});

test('expired, not-yet-valid and future-issued tokens are refused; 60 s of skew is allowed', async () => {
  expect(await code(verifyOidcToken(await sign(gh, githubClaims({ exp: now() - 61 })), trusted))).toBe('token_expired');
  expect(await code(verifyOidcToken(await sign(gh, githubClaims({ exp: now() - 30 })), trusted))).toBe('ok');
  expect(await code(verifyOidcToken(await sign(gh, githubClaims({ nbf: now() + 120 })), trusted))).toBe('token_not_yet_valid');
  expect(await code(verifyOidcToken(await sign(gh, githubClaims({ iat: now() + 120 })), trusted))).toBe('token_not_yet_valid');
  expect(await code(verifyOidcToken(await sign(gh, githubClaims({ exp: undefined })), trusted))).toBe('malformed_token');
});

test('an issuer no trust names is refused WITHOUT fetching anything', async () => {
  const t = await sign(gh, githubClaims({ iss: 'https://evil.example' }));
  expect(await code(verifyOidcToken(t, () => false))).toBe('untrusted_issuer');
  expect(await code(verifyOidcToken(await sign(gh, githubClaims({ iss: 'http://token.actions.githubusercontent.com' })), trusted))).toBe('untrusted_issuer');
  expect(fake.fetches).toEqual([]);
});

test('malformed tokens', async () => {
  expect(await code(verifyOidcToken('a.b', trusted))).toBe('malformed_token');
  expect(await code(verifyOidcToken('x'.repeat(17_000), trusted))).toBe('malformed_token');
  expect(await code(verifyOidcToken('!!.e30.', trusted))).toBe('malformed_token');
});

test('JWKS is cached; an unknown kid refetches once (rotation), and not again within the refresh floor', async () => {
  await verifyOidcToken(await sign(gh, githubClaims()), trusted);
  await verifyOidcToken(await sign(gh, githubClaims()), trusted);
  expect(fake.fetches.length).toBe(2);   // discovery + jwks, once
  // GitHub rotates: gh-2 appears.
  fake.add(GITHUB_ISSUER, [gh, gh2]);
  const t0 = Date.now() + JWKS_REFRESH_MIN_MS + 1;
  expect(await code(verifyOidcToken(await sign(gh2, githubClaims()), trusted, t0))).toBe('ok');
  expect(fake.fetches.length).toBe(3);   // jwks again, discovery still cached
  // A garbage kid within the floor costs no fetch.
  const junk = await makeKey('nope', 'RS256');
  expect(await code(verifyOidcToken(await sign(junk, githubClaims()), trusted, t0 + 1000))).toBe('unknown_signing_key');
  expect(fake.fetches.length).toBe(3);
});

test('a discovery document naming another issuer is refused', async () => {
  __setOidcFetchForTests(async (url) => url.endsWith('openid-configuration')
    ? { issuer: 'https://evil.example', jwks_uri: 'https://evil.example/jwks' } : { keys: [gh.jwk] });
  expect(await code(verifyOidcToken(await sign(gh, githubClaims()), trusted))).toBe('issuer_mismatch');
});

test('an unreachable issuer is a 502, not a 401', async () => {
  fake.down.add(GITHUB_ISSUER);
  try { await verifyOidcToken(await sign(gh, githubClaims()), trusted); throw new Error('no'); }
  catch (e: any) { expect(e).toBeInstanceOf(OidcError); expect(e.status).toBe(502); expect(e.code).toBe('issuer_unreachable'); }
});

// ── issuers and globs ───────────────────────────────────────────────────────

test('normalizeIssuer', () => {
  expect(normalizeIssuer('https://GitLab.com/')).toBe('https://gitlab.com');
  expect(normalizeIssuer('https://gitlab.acme.example:8443/gitlab/')).toBe('https://gitlab.acme.example:8443/gitlab');
  expect(normalizeIssuer('https://gitlab.com:443')).toBe('https://gitlab.com');
  for (const bad of ['http://gitlab.com', 'https://u:p@gitlab.com', 'https://gitlab.com/?x=1', 'gitlab.com', 'https://gitlab.com/#f']) {
    expect(() => normalizeIssuer(bad)).toThrow();
  }
});

test('globMatch: * spans / and :, ? is one character, regex syntax is literal, whole-value', () => {
  expect(globMatch('repo:acme/*', 'repo:acme/app:ref:refs/heads/main')).toBe(true);
  expect(globMatch('repo:acme/*:ref:refs/heads/main', 'repo:acme/app:ref:refs/heads/main')).toBe(true);
  expect(globMatch('repo:acme/*:ref:refs/heads/main', 'repo:acme/app:ref:refs/heads/dev')).toBe(false);
  expect(globMatch('repo:acme/ap?:*', 'repo:acme/app:x')).toBe(true);
  expect(globMatch('repo:acme/app', 'repo:acme/app:x')).toBe(false);
  expect(globMatch('a.b', 'aXb')).toBe(false);
  expect(globMatch('(x)+[y]{1}|$^\\', '(x)+[y]{1}|$^\\')).toBe(true);
  expect(globMatch('Repo:*', 'repo:x')).toBe(false);
  expect(globMatch('*', '')).toBe(true);
});

// ── what a trust may say ────────────────────────────────────────────────────

const base = { audience: 'aud', claims: {} as Record<string, string> };
test('shared issuers need the tenant pinned', () => {
  expect(trustProblem({ ...base, issuer: GITHUB_ISSUER, subjectPattern: '*' })).toContain('every customer');
  expect(trustProblem({ ...base, issuer: GITHUB_ISSUER, subjectPattern: 'repo:acme*' })).toContain('every customer');
  expect(trustProblem({ ...base, issuer: GITHUB_ISSUER, subjectPattern: 'repo:*/app:*' })).toContain('every customer');
  expect(trustProblem({ ...base, issuer: GITHUB_ISSUER, subjectPattern: 'repo:acme/*' })).toBeNull();
  expect(trustProblem({ ...base, issuer: GITHUB_ISSUER, subjectPattern: '*', claims: { repository_owner_id: '1001' } })).toBeNull();
  expect(trustProblem({ ...base, issuer: GITHUB_ISSUER, subjectPattern: '*', claims: { repository_owner: 'acme*' } })).toContain('every customer');
  expect(trustProblem({ ...base, issuer: GITHUB_ISSUER, subjectPattern: '*', claims: { ref: 'refs/heads/main' } })).toContain('every customer');
  expect(trustProblem({ ...base, issuer: GITLAB_ISSUER, subjectPattern: 'project_path:acme/*' })).toBeNull();
  expect(trustProblem({ ...base, issuer: GITLAB_ISSUER, subjectPattern: 'project_path:*' })).toContain('every customer');
  expect(trustProblem({ ...base, issuer: GITLAB_ISSUER, subjectPattern: '*', claims: { namespace_id: '42' } })).toBeNull();
  expect(trustProblem({ ...base, issuer: BUILDKITE_ISSUER, subjectPattern: 'organization:acme:*' })).toBeNull();
  expect(trustProblem({ ...base, issuer: BUILDKITE_ISSUER, subjectPattern: 'organization:acme*' })).toContain('every customer');
  // A self-managed issuer is one tenant: any literal text will do, a bare * will not.
  expect(trustProblem({ ...base, issuer: SELF_GITLAB, subjectPattern: 'project_path:*' })).toBeNull();
  expect(trustProblem({ ...base, issuer: SELF_GITLAB, subjectPattern: '*' })).toContain('literal');
  expect(trustProblem({ ...base, issuer: SELF_GITLAB, subjectPattern: '*', claims: { project_id: '43' } })).toBeNull();
});

test('claims cannot restate iss/sub/aud/exp, and names are bounded', () => {
  expect(trustProblem({ ...base, issuer: SELF_GITLAB, subjectPattern: 'x', claims: { sub: 'x' } })).toContain('not in claims');
  expect(trustProblem({ ...base, issuer: SELF_GITLAB, subjectPattern: 'x', claims: { 'a b': 'x' } })).toContain('claim name');
});

test('canonicalTrust: normalizes issuer and scopes, refuses machine scopes and out-of-range ttl', () => {
  const t = canonicalTrust({ issuer: 'https://GITLAB.com/', audience: 'a', subject_pattern: 'project_path:acme/*', scopes: ['Sandboxes:*'] });
  expect(t.issuer).toBe(GITLAB_ISSUER);
  expect(t.scopes).toEqual(['sandboxes:*']);
  expect(t.ttlSeconds).toBe(3600);
  const err = (f: () => unknown) => { try { f(); return null; } catch (e) { return e instanceof TrustInputError ? e.code : 'other'; } };
  const ok = { issuer: GITLAB_ISSUER, audience: 'a', subject_pattern: 'project_path:acme/*' };
  expect(err(() => canonicalTrust({ ...ok, scopes: ['host:*'] }))).toBe('scope_forbidden');
  expect(err(() => canonicalTrust({ ...ok, scopes: ['nope'] }))).toBe('bad_scope');
  expect(err(() => canonicalTrust({ ...ok, scopes: [] }))).toBe('bad_scope');
  expect(err(() => canonicalTrust({ ...ok, scopes: ['*'], ttl_seconds: 59 }))).toBe('bad_ttl');
  expect(err(() => canonicalTrust({ ...ok, scopes: ['*'], ttl_seconds: 86_401 }))).toBe('bad_ttl');
  expect(err(() => canonicalTrust({ ...ok, issuer: 'http://gitlab.com', scopes: ['*'] }))).toBe('bad_issuer');
  expect(err(() => canonicalTrust({ ...ok, subject_pattern: '*', scopes: ['*'] }))).toBe('bad_trust');
});

// ── which trust admits a token ──────────────────────────────────────────────

let seq = 0;
const trust = (o: Partial<TrustRow>): TrustRow => ({
  id: `t${++seq}`, orgId: 'org_a', issuer: GITHUB_ISSUER, audience: 'https://github.com/acme',
  subjectPattern: 'repo:acme/*', claims: {}, createdAt: new Date(1_000 + seq), ...o,
});

test('trustAdmits: audience (string or array), subject glob, every claim glob', () => {
  const c = githubClaims();
  expect(trustAdmits(trust({}), c)).toBe(true);
  expect(trustAdmits(trust({ audience: 'other' }), c)).toBe(false);
  expect(trustAdmits(trust({}), { ...c, aud: ['x', 'https://github.com/acme'] })).toBe(true);
  expect(trustAdmits(trust({ subjectPattern: 'repo:acme/app:ref:refs/heads/main' }), c)).toBe(true);
  expect(trustAdmits(trust({ subjectPattern: 'repo:acme/app:ref:refs/heads/release' }), c)).toBe(false);
  expect(trustAdmits(trust({ claims: { repository_owner_id: '1001', ref: 'refs/heads/*' } }), c)).toBe(true);
  expect(trustAdmits(trust({ claims: { repository_owner_id: '1002' } }), c)).toBe(false);
  expect(trustAdmits(trust({ claims: { environment: 'prod' } }), c)).toBe(false);   // missing claim
  // Numbers are matched as text (Buildkite's build_number).
  expect(trustAdmits(trust({ issuer: BUILDKITE_ISSUER, audience: 'platinum', subjectPattern: 'organization:acme:*', claims: { build_number: '1?' } }), buildkiteClaims())).toBe(true);
  // An object-valued claim never matches, not even `*`.
  expect(trustAdmits(trust({ claims: { nested: '*' } }), { ...c, nested: { a: 1 } })).toBe(false);
});

test('pickTrust: most specific wins inside one org; two orgs are ambiguous unless org_id picks', () => {
  const broad = trust({ subjectPattern: 'repo:acme/*' });
  const narrow = trust({ subjectPattern: 'repo:acme/app:ref:refs/heads/main' });
  const p = pickTrust([broad, narrow], githubClaims());
  expect(p.ok && p.trust.id).toBe(narrow.id);
  expect(specificity(narrow)).toBeGreaterThan(specificity(broad));
  const other = trust({ orgId: 'org_b', subjectPattern: 'repo:acme/app:*' });
  const amb = pickTrust([broad, other], githubClaims());
  expect(amb.ok).toBe(false);
  expect(!amb.ok && amb.code).toBe('ambiguous_org');
  const chosen = pickTrust([broad, other], githubClaims(), 'org_b');
  expect(chosen.ok && chosen.trust.id).toBe(other.id);
  expect(pickTrust([broad], githubClaims(), 'org_b').ok).toBe(false);
  // Equal specificity: the oldest.
  const twinA = trust({ subjectPattern: 'repo:acme/*' });
  const twinB = trust({ subjectPattern: 'repo:acme/*' });
  const t = pickTrust([twinB, twinA], githubClaims());
  expect(t.ok && t.trust.id).toBe(twinA.id);
});

test('pickTrust: of equally specific trusts the one bound to an app wins, however old the others are, and never over a more specific one', () => {
  const won = (...of: TrustRow[]) => { const p = pickTrust(of, githubClaims()); return p.ok && p.trust.id; };
  const all = trust({ scopes: ['*'] }), deploys = trust({ scopes: ['apps:write'] }), app = trust({ scopes: ['app:app_1'] }), reads = trust({ scopes: ['app:app_1:read'] });
  expect([won(all, app), won(app, all), won(deploys, app), won(app, reads)]).toEqual([app.id, app.id, app.id, reads.id]);
  // Between others nothing changes: the oldest.
  expect(won(deploys, all)).toBe(all.id);
  const main = trust({ scopes: ['*'], subjectPattern: 'repo:acme/app:ref:refs/heads/main' });
  expect(won(app, main)).toBe(main.id);
});

test('trustPinsToken: who may hear of a refused token is an org whose trust names its tenant', () => {
  const c = githubClaims({ ref: 'refs/tags/v1' });
  // Same tenant, a globbed part fails: told.
  expect(trustPinsToken(trust({ claims: { ref: 'refs/heads/*' } }), c)).toBe(true);
  // Same issuer and audience, another tenant: not told, by subject or by exact claim.
  expect(trustPinsToken(trust({ subjectPattern: 'repo:other/*' }), c)).toBe(false);
  expect(trustPinsToken(trust({ subjectPattern: 'repo:*', claims: { repository_owner_id: '9999' } }), c)).toBe(false);
  // A literal prefix that only looks like the tenant: repo:acme-evil/* does not name acme.
  expect(trustPinsToken(trust({ subjectPattern: 'repo:acme-evil/*' }), c)).toBe(false);
  // Pinned by an exact owner id, subject open: told.
  expect(trustPinsToken(trust({ subjectPattern: 'repo:*', claims: { repository_owner_id: '1001', ref: 'refs/heads/*' } }), c)).toBe(true);
  // Every exact claim must hold, not only the tenant one.
  expect(trustPinsToken(trust({ claims: { environment: 'prod' } }), c)).toBe(false);
  // Another audience: not told.
  expect(trustPinsToken(trust({ audience: 'https://github.com/other' }), c)).toBe(false);
  // A self-managed issuer is one tenant, but the trust's literal text must still hold.
  const selfTrust = trust({ issuer: SELF_GITLAB, audience: 'https://api.platinum.test', subjectPattern: 'project_path:acme/*', claims: { ref: 'release-*' } });
  expect(trustPinsToken(selfTrust, gitlabClaims({ iss: SELF_GITLAB }))).toBe(true);
  expect(trustPinsToken(selfTrust, gitlabClaims({ iss: SELF_GITLAB, sub: 'project_path:other/x' }))).toBe(false);
  // Whatever a trust admits, it also pins.
  for (const t of [trust({}), trust({ subjectPattern: 'repo:acme/app:*', claims: { repository_owner_id: '1001' } })]) {
    expect(trustAdmits(t, githubClaims())).toBe(true);
    expect(trustPinsToken(t, githubClaims())).toBe(true);
  }
});

test('trustMaker: a trust made with an API key stands on that key, a session on the person', () => {
  expect(trustMaker({ apiKeyId: 'key_01', userId: 'usr_1' })).toBe('key_01');
  expect(trustMaker({ apiKeyId: null, userId: 'usr_1' })).toBe('usr_1');
  expect(trustMaker({ apiKeyId: 'oauth:client', userId: 'usr_1' })).toBe('usr_1');
  expect(trustMaker({ apiKeyId: null, userId: undefined })).toBeNull();
});

test('GitLab and Buildkite shaped tokens match their usual trusts', () => {
  expect(trustAdmits(trust({ issuer: GITLAB_ISSUER, audience: 'https://api.platinum.test', subjectPattern: 'project_path:acme/app:ref_type:branch:ref:main' }), gitlabClaims())).toBe(true);
  expect(trustAdmits(trust({ issuer: GITLAB_ISSUER, audience: 'https://api.platinum.test', subjectPattern: 'project_path:acme/*', claims: { ref_type: 'tag' } }), gitlabClaims())).toBe(false);
  expect(trustAdmits(trust({ issuer: BUILDKITE_ISSUER, audience: 'platinum', subjectPattern: 'organization:acme:pipeline:app:*' }), buildkiteClaims())).toBe(true);
  expect(trustAdmits(trust({ issuer: BUILDKITE_ISSUER, audience: 'platinum', subjectPattern: 'organization:acme:pipeline:deploy:*' }), buildkiteClaims())).toBe(false);
});
