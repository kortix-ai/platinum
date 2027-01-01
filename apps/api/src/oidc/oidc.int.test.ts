// OIDC trusts and the token exchange against real Postgres: create/list/delete
// trusts through the routes, exchange GitHub-, GitLab- and Buildkite-shaped
// tokens (keys generated here, issuers served from memory), authenticate with
// the minted key through the real authenticator, and check the audit rows, the
// per-org cap, ambiguity between orgs, and revocation on trust delete.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { oidcRoute } from './routes';
import { __setOidcFetchForTests } from './jwt';
import { GITHUB_ISSUER, GITLAB_ISSUER, BUILDKITE_ISSUER } from './match';
import { isOidcMintedKey, trustManagerRefusal } from './service';
import { authenticateRequest } from '../auth';
import { authRoute } from '../api/auth';
import { flushAudit } from '../audit';
import { FakeIssuers, makeKey, sign, githubClaims, gitlabClaims, buildkiteClaims } from './testIssuer';

const pg = intPg();
let orgA = '', orgB = '';
// The owner/admin who makes the trusts: a trust mints keys only while its maker is one (trustCreatorRefusal).
const MAKER = `usr_oidc_${process.pid}_${Date.now().toString(36)}`;
const fake = new FakeIssuers();
const gh = await makeKey('gh-1', 'RS256');
const gl = await makeKey('gl-1', 'RS256');
const bk = await makeKey('bk-1', 'ES256');
fake.add(GITHUB_ISSUER, [gh]);
fake.add(GITLAB_ISSUER, [gl]);
fake.add(BUILDKITE_ISSUER, [bk]);

type Who = { orgId: string; orgRole?: 'owner' | 'admin' | 'member'; apiKeyId?: string | null; scopes?: string[]; userId?: string };
function app(who: Who | null) {
  const a = new Hono<any>();
  a.use('*', async (c, next) => {
    if (who) c.set('auth', { role: 'org', apiKeyId: null, sessionId: who.apiKeyId ? undefined : 'sess_test', userId: MAKER, ...who });
    await next();
  });
  a.route('/v1/auth/oidc', oidcRoute);
  a.route('/v1/auth', authRoute);
  return a;
}
async function call(who: Who | null, method: string, path: string, body?: unknown) {
  const res = await app(who).request(path, {
    method, headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.7' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const admin = (orgId: string): Who => ({ orgId, orgRole: 'admin' });
const exchange = (token: string, org_id?: string) => call(null, 'POST', '/v1/auth/oidc/exchange', { token, ...(org_id ? { org_id } : {}) });

beforeAll(async () => {
  if (!DB_READY) return;
  __setOidcFetchForTests(fake.fetch);
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${MAKER}, 'maker', ${`${MAKER}@oidc.test`}, true, now(), now())`;
  for (const o of [orgA, orgB]) {
    await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
             VALUES (${`mem_${o}`}, ${o}, ${MAKER}, 'admin', now())`;
  }
});

afterAll(async () => {
  __setOidcFetchForTests(null);
  if (!DB_READY) return;
  await flushAudit();
  for (const o of [orgA, orgB]) {
    if (!o) continue;
    await pg`DELETE FROM api_keys WHERE org_id = ${o}`;
    await pg`DELETE FROM oidc_trusts WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM bauth_user WHERE id = ${MAKER}`;
  await pg.end();
});

let ghTrust = '';
dbTest('create, list and get a GitHub trust; a member and an unpinned pattern are refused', async () => {
  const bad = await call(admin(orgA), 'POST', '/v1/auth/oidc/trusts', {
    issuer: GITHUB_ISSUER, audience: 'https://github.com/acme', subject_pattern: '*', scopes: ['sandboxes:*'],
  });
  expect(bad.status).toBe(400);
  expect(bad.body.code).toBe('bad_trust');

  const member = await call({ orgId: orgA, orgRole: 'member' }, 'POST', '/v1/auth/oidc/trusts', {
    issuer: GITHUB_ISSUER, audience: 'https://github.com/acme', subject_pattern: 'repo:acme/*', scopes: ['sandboxes:*'],
  });
  expect(member.status).toBe(403);

  const scoped = await call({ orgId: orgA, orgRole: 'admin', apiKeyId: 'key_scoped', scopes: ['sandboxes:*'] }, 'POST', '/v1/auth/oidc/trusts', {
    issuer: GITHUB_ISSUER, audience: 'https://github.com/acme', subject_pattern: 'repo:acme/*', scopes: ['sandboxes:*'],
  });
  expect(scoped.status).toBe(403);
  expect(scoped.body.code).toBe('insufficient_scope');

  const ok = await call(admin(orgA), 'POST', '/v1/auth/oidc/trusts', {
    name: 'acme CI', issuer: 'https://token.actions.githubusercontent.com/', audience: 'https://github.com/acme',
    subject_pattern: 'repo:acme/*', claims: { ref: 'refs/heads/*' }, scopes: ['sandboxes:*'], ttl_seconds: 900,
  });
  expect(ok.status).toBe(201);
  expect(ok.body.issuer).toBe(GITHUB_ISSUER);
  expect(ok.body.ttl_seconds).toBe(900);
  ghTrust = ok.body.id;

  const list = await call(admin(orgA), 'GET', '/v1/auth/oidc/trusts');
  expect(list.body.trusts.map((t: any) => t.id)).toEqual([ghTrust]);
  expect((await call(admin(orgB), 'GET', `/v1/auth/oidc/trusts/${ghTrust}`)).status).toBe(404);
  await flushAudit();
  const [a] = await pg`SELECT action FROM audit_events WHERE org_id = ${orgA} AND resource_id = ${ghTrust}`;
  expect(a.action).toBe('oidc.trust_created');
});

let ghKeyId = '', ghKey = '';
dbTest('a GitHub token exchanges for a short-lived scoped key that authenticates', async () => {
  const r = await exchange(await sign(gh, githubClaims()));
  expect(r.status).toBe(200);
  expect(r.body.org_id).toBe(orgA);
  expect(r.body.scopes).toEqual(['sandboxes:*']);
  expect(r.body.trust_id).toBe(ghTrust);
  expect(r.body.api_key).toMatch(/^pt_live_[0-9a-z]{13}_[0-9a-z]{52}$/);
  const ttl = new Date(r.body.expires_at).getTime() - Date.now();
  expect(ttl).toBeGreaterThan(880_000);
  expect(ttl).toBeLessThanOrEqual(900_000);
  ghKeyId = r.body.key_id; ghKey = r.body.api_key;

  const [row] = await pg`SELECT oidc_trust_id, user_id, scopes, expires_at FROM api_keys WHERE id = ${ghKeyId}`;
  expect(row.oidc_trust_id).toBe(ghTrust);
  expect(row.user_id).toBeNull();

  const auth = await authenticateRequest(`Bearer ${ghKey}`, undefined);
  expect(auth?.orgId).toBe(orgA);
  expect(auth?.apiKeyId).toBe(ghKeyId);
  expect(auth?.scopes).toEqual(['sandboxes:*']);
  expect(await isOidcMintedKey(ghKeyId)).toBe(true);

  const [ev] = await pg`SELECT status, api_key_id, ip, metadata FROM audit_events
                         WHERE org_id = ${orgA} AND action = 'oidc.exchange' AND status = 'ok'`;
  expect(ev.api_key_id).toBe(ghKeyId);
  expect(ev.ip).toBe('203.0.113.7');
  expect(ev.metadata.sub).toBe('repo:acme/app:ref:refs/heads/main');
  expect(ev.metadata.claims.repository).toBe('acme/app');
  expect(ev.metadata.key_prefix).toBe(ghKey.slice(0, ghKey.lastIndexOf("_")));
  expect(JSON.stringify(ev.metadata)).not.toContain(ghKey);
});

dbTest('a token no trust admits is refused, and the org that expected it sees a denied row', async () => {
  const r = await exchange(await sign(gh, githubClaims({ ref: 'refs/tags/v1' })));
  expect(r.status).toBe(403);
  expect(r.body.code).toBe('no_matching_trust');
  const other = await exchange(await sign(gh, githubClaims({ sub: 'repo:evil/app:ref:refs/heads/main', aud: 'https://github.com/evil' })));
  expect(other.status).toBe(403);
  await flushAudit();
  const rows = await pg`SELECT metadata FROM audit_events WHERE org_id = ${orgA} AND action = 'oidc.exchange' AND status = 'denied'`;
  // Only the token with the org's audience lands in its log.
  expect(rows.length).toBe(1);
  expect(rows[0].metadata.reason).toBe('no_matching_trust');
});

dbTest('a denied token lands only in the log of an org whose trust pins its tenant, never one that only shares issuer and audience', async () => {
  // orgB trusts GitHub for the same audience, pinned to OTHER tenants: by subject
  // prefix, and by an exact owner id. An acme token must not reach orgB's log.
  const bySub = await call(admin(orgB), 'POST', '/v1/auth/oidc/trusts', {
    issuer: GITHUB_ISSUER, audience: 'https://github.com/acme', subject_pattern: 'repo:other/*', scopes: ['sandboxes:*'],
  });
  const byClaim = await call(admin(orgB), 'POST', '/v1/auth/oidc/trusts', {
    issuer: GITHUB_ISSUER, audience: 'https://github.com/acme', subject_pattern: 'repo:*', claims: { repository_owner_id: '9999' }, scopes: ['sandboxes:*'],
  });
  expect(bySub.status).toBe(201);
  expect(byClaim.status).toBe(201);
  try {
    await flushAudit();
    const [before] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${orgA} AND action = 'oidc.exchange' AND status = 'denied'`;
    const r = await exchange(await sign(gh, githubClaims({ ref: 'refs/tags/v2', sha: 'deadbeef', actor: 'acme-dev' })));
    expect(r.status).toBe(403);
    // Naming orgB does not route the denial there either.
    expect((await exchange(await sign(gh, githubClaims({ ref: 'refs/tags/v3' })), orgB)).status).toBe(403);
    await flushAudit();
    const leaked = await pg`SELECT metadata FROM audit_events WHERE org_id = ${orgB} AND action = 'oidc.exchange' AND status = 'denied'`;
    expect(leaked.length).toBe(0);
    // orgA pins acme (repo:acme/*), so it still sees the denial of its own tenant's token.
    const [after] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${orgA} AND action = 'oidc.exchange' AND status = 'denied'`;
    expect(after.n).toBe(before.n + 1);
  } finally {
    for (const t of [bySub.body?.id, byClaim.body?.id]) if (t) await call(admin(orgB), 'DELETE', `/v1/auth/oidc/trusts/${t}`);
  }
});

dbTest('a trust made with an API key records that key, and stops minting once the key is revoked', async () => {
  const keyId = `key_oidcmaker${process.pid}${Date.now().toString(36)}`;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
           VALUES (${keyId}, ${orgA}, ${MAKER}, ${`pt_live_${keyId.slice(4, 17)}`}, 'x', '["*"]'::jsonb, 'maker key')`;
  const aud = 'https://github.com/acme-by-key';
  const made = await call({ orgId: orgA, orgRole: 'admin', apiKeyId: keyId, scopes: ['*'], userId: MAKER }, 'POST', '/v1/auth/oidc/trusts', {
    issuer: GITHUB_ISSUER, audience: aud, subject_pattern: 'repo:acme/*', scopes: ['sandboxes:*'],
  });
  expect(made.status).toBe(201);
  try {
    expect(made.body.created_by).toBe(keyId);
    expect((await exchange(await sign(gh, githubClaims({ aud })))).status).toBe(200);
    // The maker is still an admin of orgA; only the key that made the trust is revoked.
    await pg`UPDATE api_keys SET revoked_at = now() WHERE id = ${keyId}`;
    const r = await exchange(await sign(gh, githubClaims({ aud })));
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('trust_creator_gone');
  } finally {
    await call(admin(orgA), 'DELETE', `/v1/auth/oidc/trusts/${made.body.id}`);
  }
  // A dashboard session still records the person.
  const bySession = await call(admin(orgA), 'POST', '/v1/auth/oidc/trusts', {
    issuer: GITHUB_ISSUER, audience: aud, subject_pattern: 'repo:acme/*', scopes: ['sandboxes:*'],
  });
  expect(bySession.body.created_by).toBe(MAKER);
  await call(admin(orgA), 'DELETE', `/v1/auth/oidc/trusts/${bySession.body.id}`);
});

dbTest('a bad signature, an expired token and an untrusted issuer are refused', async () => {
  const rogue = await makeKey('gh-1', 'RS256');
  expect((await exchange(await sign(rogue, githubClaims()))).body.code).toBe('bad_signature');
  expect((await exchange(await sign(gh, githubClaims({ exp: Math.floor(Date.now() / 1000) - 120 })))).body.code).toBe('token_expired');
  const before = fake.fetches.length;
  const r = await exchange(await sign(gh, githubClaims({ iss: 'https://ci.unknown.example' })));
  expect(r.status).toBe(401);
  expect(r.body.code).toBe('untrusted_issuer');
  expect(fake.fetches.length).toBe(before);
  expect((await exchange('not-a-jwt')).status).toBe(400);
});

dbTest('an OIDC-minted key cannot manage trusts or mint API keys', async () => {
  const no = await trustManagerRefusal({ orgId: orgA, apiKeyId: ghKeyId, role: 'org', orgRole: 'admin', scopes: ['*'] } as any);
  expect(no?.code).toBe('oidc_key_forbidden');
  const mint = await call({ orgId: orgA, apiKeyId: ghKeyId, scopes: ['*'] }, 'POST', '/v1/auth/api-keys', { name: 'escape' });
  expect(mint.status).toBe(403);
  expect(mint.body.code).toBe('oidc_key_forbidden');
});

dbTest('GitLab and Buildkite tokens; two orgs trusting one token is ambiguous until org_id picks', async () => {
  const gla = await call(admin(orgA), 'POST', '/v1/auth/oidc/trusts', {
    issuer: GITLAB_ISSUER, audience: 'https://api.platinum.test', subject_pattern: 'project_path:acme/*', scopes: ['*'],
  });
  expect(gla.status).toBe(201);
  const r1 = await exchange(await sign(gl, gitlabClaims()));
  expect(r1.status).toBe(200);
  expect(r1.body.org_id).toBe(orgA);
  expect(r1.body.scopes).toEqual(['*']);
  expect(new Date(r1.body.expires_at).getTime() - Date.now()).toBeGreaterThan(3_500_000);   // default 1 h

  const glb = await call(admin(orgB), 'POST', '/v1/auth/oidc/trusts', {
    issuer: GITLAB_ISSUER, audience: 'https://api.platinum.test', subject_pattern: '*', claims: { namespace_id: '42' }, scopes: ['sandboxes:*'],
  });
  expect(glb.status).toBe(201);
  const amb = await exchange(await sign(gl, gitlabClaims()));
  expect(amb.status).toBe(409);
  expect(amb.body.code).toBe('ambiguous_org');
  // Both orgs' trusts admit the token, so both see the refusal.
  await flushAudit();
  for (const o of [orgA, orgB]) {
    const rows = await pg`SELECT 1 FROM audit_events WHERE org_id = ${o} AND action = 'oidc.exchange'
                            AND status = 'denied' AND metadata->>'reason' = 'ambiguous_org'`;
    expect(rows.length).toBe(1);
  }
  const picked = await exchange(await sign(gl, gitlabClaims()), orgB);
  expect(picked.status).toBe(200);
  expect(picked.body.org_id).toBe(orgB);

  const bkt = await call(admin(orgB), 'POST', '/v1/auth/oidc/trusts', {
    issuer: BUILDKITE_ISSUER, audience: 'platinum', subject_pattern: 'organization:acme:pipeline:app:*', scopes: ['sandboxes:*'], ttl_seconds: 600,
  });
  expect(bkt.status).toBe(201);
  const r3 = await exchange(await sign(bk, buildkiteClaims()));
  expect(r3.status).toBe(200);
  expect(r3.body.org_id).toBe(orgB);
  const auth = await authenticateRequest(`Bearer ${r3.body.api_key}`, undefined);
  expect(auth?.orgId).toBe(orgB);
});

dbTest('the per-org cap on live OIDC keys', async () => {
  const prev = process.env.PT_OIDC_KEYS_PER_ORG_MAX;
  const [n] = await pg`SELECT count(*)::int AS n FROM api_keys WHERE org_id = ${orgB} AND oidc_trust_id IS NOT NULL AND revoked_at IS NULL`;
  process.env.PT_OIDC_KEYS_PER_ORG_MAX = String(n.n + 1);
  try {
    expect((await exchange(await sign(bk, buildkiteClaims()))).status).toBe(200);
    const over = await exchange(await sign(bk, buildkiteClaims()));
    expect(over.status).toBe(429);
    expect(over.body.code).toBe('oidc_key_limit');
  } finally {
    if (prev === undefined) delete process.env.PT_OIDC_KEYS_PER_ORG_MAX; else process.env.PT_OIDC_KEYS_PER_ORG_MAX = prev;
  }
  // OIDC keys do not count against the ordinary key cap.
  const [ordinary] = await pg`SELECT count(*)::int AS n FROM api_keys WHERE org_id = ${orgB} AND oidc_trust_id IS NULL`;
  expect(ordinary.n).toBe(0);
});

dbTest('a trust whose maker is no longer an owner or admin mints nothing', async () => {
  await pg`UPDATE bauth_member SET role = 'member' WHERE organization_id = ${orgB} AND user_id = ${MAKER}`;
  try {
    const r = await exchange(await sign(bk, buildkiteClaims()));
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('trust_creator_gone');
    await pg`DELETE FROM bauth_member WHERE organization_id = ${orgB} AND user_id = ${MAKER}`;
    expect((await exchange(await sign(bk, buildkiteClaims()))).body.code).toBe('trust_creator_gone');
  } finally {
    await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
             VALUES (${`mem_${orgB}`}, ${orgB}, ${MAKER}, 'admin', now()) ON CONFLICT (id) DO UPDATE SET role = 'admin'`;
  }
  await flushAudit();
  const [ev] = await pg`SELECT metadata FROM audit_events WHERE org_id = ${orgB} AND action = 'oidc.exchange'
                          AND status = 'denied' AND metadata->>'reason' = 'trust_creator_gone' LIMIT 1`;
  expect(ev).toBeDefined();
  expect((await exchange(await sign(bk, buildkiteClaims()))).status).not.toBe(403);
});

dbTest('deleting a trust revokes the keys it minted; the next exchange is refused', async () => {
  const del = await call(admin(orgA), 'DELETE', `/v1/auth/oidc/trusts/${ghTrust}`);
  expect(del.status).toBe(200);
  expect(del.body.keys_revoked).toBe(1);
  const [row] = await pg`SELECT revoked_at FROM api_keys WHERE id = ${ghKeyId}`;
  expect(row.revoked_at).not.toBeNull();
  expect(await authenticateRequest(`Bearer ${ghKey}`, undefined)).toBeNull();
  const r = await exchange(await sign(gh, githubClaims()));
  expect(r.status).toBe(401);   // no live GitHub trust anywhere now
  expect((await call(admin(orgA), 'DELETE', `/v1/auth/oidc/trusts/${ghTrust}`)).status).toBe(404);
});

dbTest('deleting a busy trust revokes its live keys in bounded statements, past the driver parameter limit', async () => {
  // More live keys than one statement may carry parameters (postgres.js: 65534),
  // plus expired ones from finished jobs, and a key minted from a live one.
  const LIVE = 66_000, EXPIRED = 3_000;
  const made = await call(admin(orgA), 'POST', '/v1/auth/oidc/trusts', {
    issuer: GITHUB_ISSUER, audience: 'https://github.com/acme-busy', subject_pattern: 'repo:acme/*', scopes: ['sandboxes:*'],
  });
  expect(made.status).toBe(201);
  const trustId: string = made.body.id;
  const tag = `bulk${process.pid}x${Date.now().toString(36)}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, expires_at, oidc_trust_id)
           SELECT 'key_' || ${tag} || '_' || g, ${orgA}, 'pt_live_' || ${tag} || '_' || g, 'x', '["sandboxes:*"]'::jsonb, 'oidc: bulk',
                  CASE WHEN g <= ${LIVE} THEN now() + interval '1 hour' ELSE now() - interval '1 hour' END, ${trustId}
             FROM generate_series(1, ${LIVE + EXPIRED}) g`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, expires_at, sandbox_id, parent_key_id)
           VALUES (${`key_${tag}_child`}, ${orgA}, ${`pt_live_${tag}_child`}, 'x', '["sandbox:sbx_x"]'::jsonb, 'child',
                   now() + interval '30 minutes', 'sbx_x', ${`key_${tag}_1`})`;
  try {
    const del = await call(admin(orgA), 'DELETE', `/v1/auth/oidc/trusts/${trustId}`);
    expect(del.status).toBe(200);
    expect(del.body.keys_revoked).toBe(LIVE + 1);
    const [t] = await pg`SELECT deleted_at FROM oidc_trusts WHERE id = ${trustId}`;
    expect(t.deleted_at).not.toBeNull();
    const [n] = await pg`SELECT count(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked,
                                count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > now())::int AS live
                           FROM api_keys WHERE id LIKE ${`key_${tag}_%`}`;
    expect(n.revoked).toBe(LIVE + 1);
    expect(n.live).toBe(0);
    const [inv] = await pg`SELECT count(DISTINCT cache_key)::int AS n FROM auth_invalidations WHERE cache_key LIKE ${`apikey:pt_live_${tag}_%`}`;
    expect(inv.n).toBe(LIVE + 1);
  } finally {
    await pg`DELETE FROM auth_invalidations WHERE cache_key LIKE ${`apikey:pt_live_${tag}_%`}`;
    await pg`DELETE FROM api_keys WHERE id LIKE ${`key_${tag}_%`}`;
  }
}, 120_000);

dbTest('deleting a trust revokes the whole delegated chain of its live keys, and nothing outside it', async () => {
  const mk = async (org: string, aud: string) => {
    const r = await call(admin(org), 'POST', '/v1/auth/oidc/trusts', {
      issuer: GITHUB_ISSUER, audience: aud, subject_pattern: 'repo:acme/*', scopes: ['sandboxes:*'],
    });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const t1 = await mk(orgA, 'https://github.com/acme-chain-1');
  const t2 = await mk(orgA, 'https://github.com/acme-chain-2');
  const tag = `chain${process.pid}x${Date.now().toString(36)}`;
  const k = (n: string) => `key_${tag}_${n}`;
  const key = (id: string, org: string, o: { trust?: string; parent?: string; expires?: string; revoked?: boolean }) => pg`
    INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, expires_at, oidc_trust_id, parent_key_id, sandbox_id, revoked_at)
    VALUES (${id}, ${org}, ${`pt_live_${id.slice(4)}`}, 'x', '["sandboxes:*"]'::jsonb, 'chain',
            now() + ${o.expires ?? '1 hour'}::interval, ${o.trust ?? null}, ${o.parent ?? null},
            ${o.parent ? 'sbx_chain' : null}, ${o.revoked ? new Date('2026-01-01T00:00:00Z') : null})`;
  // t1: a live key with a child and a grandchild (the chain), and one revoked earlier.
  await key(k('a'), orgA, { trust: t1 });
  await key(k('a1'), orgA, { parent: k('a'), expires: '30 minutes' });
  await key(k('a2'), orgA, { parent: k('a1'), expires: '20 minutes' });
  await key(k('r'), orgA, { trust: t1, revoked: true });
  // Outside it: another trust's key and its child, an ordinary key with a child, and orgB's keys.
  await key(k('b'), orgA, { trust: t2 });
  await key(k('b1'), orgA, { parent: k('b'), expires: '30 minutes' });
  await key(k('o'), orgA, {});
  await key(k('o1'), orgA, { parent: k('o'), expires: '30 minutes' });
  await key(k('x'), orgB, {});
  await key(k('x1'), orgB, { parent: k('x'), expires: '30 minutes' });
  try {
    const del = await call(admin(orgA), 'DELETE', `/v1/auth/oidc/trusts/${t1}`);
    expect(del.status).toBe(200);
    expect(del.body.keys_revoked).toBe(3);
    const rows = await pg`SELECT id, revoked_at FROM api_keys WHERE id LIKE ${`key_${tag}_%`} ORDER BY id`;
    const revoked = Object.fromEntries(rows.map((r: any) => [r.id.slice(`key_${tag}_`.length), r.revoked_at]));
    for (const n of ['a', 'a1', 'a2']) expect(revoked[n]).not.toBeNull();
    for (const n of ['b', 'b1', 'o', 'o1', 'x', 'x1']) expect(revoked[n]).toBeNull();
    // A key revoked earlier keeps its own revocation time and is not counted again.
    expect(new Date(revoked.r).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    const inv = await pg`SELECT DISTINCT cache_key FROM auth_invalidations WHERE cache_key LIKE ${`apikey:pt_live_${tag}_%`} ORDER BY cache_key`;
    expect(inv.map((r: any) => r.cache_key)).toEqual(['a', 'a1', 'a2'].map((n) => `apikey:pt_live_${tag}_${n}`));
  } finally {
    await call(admin(orgA), 'DELETE', `/v1/auth/oidc/trusts/${t2}`);
    await pg`DELETE FROM auth_invalidations WHERE cache_key LIKE ${`apikey:pt_live_${tag}_%`}`;
    await pg`DELETE FROM api_keys WHERE id LIKE ${`key_${tag}_%`}`;
  }
});
