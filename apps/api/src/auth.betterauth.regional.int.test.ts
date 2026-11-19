import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { url } from './db/client';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg } from './test/factories';

// BETTER AUTH WRITES WORK ON A REGIONAL CONTROL PLANE.
//
// Every table Better Auth writes for a sign-in, a sign-up or an org/member
// change — bauth_session, bauth_user, bauth_account, bauth_organization,
// bauth_member, bauth_invitation — and the org_tombstones row our own
// beforeDeleteOrganization hook writes are GLOBAL (db/ownership.ts). On a
// regional database those are replication copies with INSERT/UPDATE/DELETE
// revoked from the application role (scripts/regional-grants.ts). The drizzle
// adapter was handed `db`, so on the us-east control plane every one of those
// writes died with 42501.
//
// Not hypothetical. us-east.api.platinum.dev serves /api/auth/* itself (Caddy
// proxies it to the local Bun; /api/auth/jwks there answers with a key the EU
// apex does not have), and the us-east CP's role has has_table_privilege(…,
// 'UPDATE') = false on bauth_session (read-only check, 2026-10-23). The session
// path does not even need a client to call /api/auth: authenticate() resolves a
// session through auth.api.getSession, which REFRESHES the row (an UPDATE) once
// it is a day old. The us-east CP journal has it on 2026-10-10 08:40:58: an
// admin dashboard poll forwarded there hit "permission denied for table
// bauth_session" inside Better Auth and was answered 401 anon.
//
// Same rig as api/auth.regional.int.test.ts: the code runs in a child process
// whose DATABASE_URL is a role carrying the real REVOKEs from
// scripts/regional-grants.ts, with PT_DATABASE_URL_GLOBAL naming the owner URL,
// so GLOBAL_DB_IS_SEPARATE is true and dbGlobal is a different connection.
// Both point at one database, so every result is readable at once without
// replication.

let pg: ReturnType<typeof postgres> | null = null;
const P = `${process.pid}_${Date.now().toString(36)}`;
const role = `pt_regional_bauth_${process.pid}`;
const rolePassword = 'regional-bauth-test';
const password = 'correct horse battery staple';
const ids = {
  owner: `usr_rb_owner_${P}`, member: `usr_rb_member_${P}`,
  org: `org_rb_${P}`, doomed: `org_rb_doomed_${P}`,
  ownerSession: `ses_rb_owner_${P}`, staleSession: `ses_rb_stale_${P}`,
};
const tokens = { owner: `tok_rb_owner_${P}`, stale: `tok_rb_stale_${P}` };
const emails = {
  owner: `owner-${P}@regional-bauth.test`,
  member: `member-${P}@regional-bauth.test`,
  signup: `signup-${P}@regional-bauth.test`,
};
const createdSlug = `rb-created-${P}`.toLowerCase().replace(/_/g, '-');

function regionalUrl(): string {
  const u = new URL(url);
  u.username = role;
  u.password = rolePassword;
  return u.toString();
}

type Op = {
  name: string;
  path: string;
  method?: string;
  body?: unknown;
  bearer?: string;
  /** Use the cookie the named earlier op set. */
  cookieFrom?: string;
};
type OpResult = { name: string; status: number; body: any; cookie: string };

// One child, every op in order, against a real Bun.serve: Better Auth's own
// handler on /api/auth/*, and /whoami running the control plane's
// authenticateRequest() — the path every /v1 request takes.
async function runAsRegional(ops: Op[]): Promise<{ separate: boolean; results: OpResult[] }> {
  const authIndex = new URL('./auth/index.ts', import.meta.url).href;
  const authTs = new URL('./auth.ts', import.meta.url).href;
  const global = new URL('./db/global.ts', import.meta.url).href;
  const child = Bun.spawn([process.execPath, '--eval', `
    // Listening from the start (see test/lateServer.ts): a port released and bound
    // again after the imports can be taken by another test file meanwhile.
    let handler = null;
    const early = Bun.serve({ port: 0, fetch: (req) => handler ? handler(req) : new Response('starting', { status: 503 }) });
    const port = early.port;
    const base = 'http://127.0.0.1:' + port;
    process.env.PT_AUTH_BASE_URL = base;
    process.env.PT_PUBLIC_API_URL = base;
    process.env.PT_AUTH_TRUSTED_ORIGINS = base;
    const { auth } = await import(${JSON.stringify(authIndex)});
    const { authenticateRequest } = await import(${JSON.stringify(authTs)});
    const { GLOBAL_DB_IS_SEPARATE } = await import(${JSON.stringify(global)});
    handler = async (req) => {
      if (new URL(req.url).pathname === '/whoami') {
        try {
          const a = await authenticateRequest(req.headers.get('authorization') ?? undefined, req.headers.get('cookie') ?? undefined, req);
          return a ? Response.json(a) : Response.json({ error: 'unauthorized' }, { status: 401 });
        } catch (e) {
          return Response.json({ error: String(e?.message ?? e) }, { status: 503 });
        }
      }
      return auth.handler(req);
    };
    const server = early;
    const cookieOf = (h) => (h.getSetCookie?.() ?? []).map((v) => v.split(';', 1)[0]).join('; ');
    const results = [];
    for (const op of JSON.parse(process.env.BAUTH_OPS)) {
      const headers = { origin: base, 'content-type': 'application/json' };
      if (op.bearer) headers.authorization = 'Bearer ' + op.bearer;
      if (op.cookieFrom) headers.cookie = results.find((r) => r.name === op.cookieFrom)?.cookie ?? '';
      const res = await fetch(base + op.path, {
        method: op.method ?? 'POST', redirect: 'manual', headers,
        ...(op.body === undefined ? {} : { body: JSON.stringify(op.body) }),
      });
      results.push({ name: op.name, status: res.status, body: await res.json().catch(() => null), cookie: cookieOf(res.headers) });
    }
    server.stop(true);
    console.log('RESULT ' + JSON.stringify({ separate: GLOBAL_DB_IS_SEPARATE, results }));
    process.exit(0);
  `], {
    env: {
      ...process.env,
      DATABASE_URL: regionalUrl(),
      PT_DATABASE_URL_GLOBAL: url,
      PT_REGION: 'us-east',
      PT_HOME_REGION: 'eu-west',
      PT_BAUTH_SECRET: 'regional_bauth_integration_secret_that_is_long_enough_123',
      PT_SIGNUP_MODE: 'open',
      BAUTH_OPS: JSON.stringify(ops),
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  if (code !== 0 || !line) throw new Error(`regional child exited ${code}: ${stderr.slice(-2000)}`);
  return JSON.parse(line.slice('RESULT '.length));
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // @ts-ignore — Bun-only API; the same parameters auth/index.ts hashes with.
  const hash = await Bun.password.hash(password, { algorithm: 'argon2id', timeCost: 2, memoryCost: 19 * 1024 });
  for (const [id, email] of [[ids.owner, emails.owner], [ids.member, emails.member]]) {
    await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
             VALUES (${id}, 'regional', ${email}, true, now(), now())`;
    await pg`INSERT INTO bauth_account (id, account_id, provider_id, user_id, password, created_at, updated_at)
             VALUES (${`acc_${id}`}, ${id}, 'credential', ${id}, ${hash}, now(), now())`;
  }
  for (const org of [ids.org, ids.doomed]) {
    await pg`INSERT INTO bauth_organization (id, name, slug, created_at) VALUES (${org}, 'regional', ${org}, now())`;
    await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
             VALUES (${`mem_${org}_owner`}, ${org}, ${ids.owner}, 'owner', now())`;
  }
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
           VALUES (${`mem_${ids.org}_member`}, ${ids.org}, ${ids.member}, 'member', now())`;
  // A fresh session (no refresh due) for the org operations, and one last
  // refreshed 25 h ago: expires_at = now + 30 d - 25 h, past the 1-day updateAge
  // (auth/index.ts session config), so the next getSession must UPDATE it.
  await pg`INSERT INTO bauth_session (id, user_id, token, expires_at, active_organization_id, created_at, updated_at)
           VALUES (${ids.ownerSession}, ${ids.owner}, ${tokens.owner}, now() + interval '30 days', ${ids.org}, now(), now())`;
  await pg`INSERT INTO bauth_session (id, user_id, token, expires_at, active_organization_id, created_at, updated_at)
           VALUES (${ids.staleSession}, ${ids.owner}, ${tokens.stale}, now() + interval '30 days' - interval '25 hours',
                   ${ids.org}, now() - interval '25 hours', now() - interval '25 hours')`;
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${rolePassword}'`);
  await pg.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  // The exact statements production runs on a regional database.
  const grants = Bun.spawnSync([process.execPath, new URL('../scripts/regional-grants.ts', import.meta.url).pathname,
    'revoke', role], { stdout: 'pipe', stderr: 'pipe' });
  if (grants.exitCode !== 0) throw new Error(`regional-grants failed: ${grants.stderr.toString()}`);
  await pg.unsafe(grants.stdout.toString());
});

afterAll(async () => {
  if (!pg) return;
  const users = (await pg`SELECT id FROM bauth_user WHERE email IN ${pg(Object.values(emails))}`).map((r: any) => r.id);
  const orgs = new Set<string>([ids.org, ids.doomed]);
  if (users.length) {
    for (const r of await pg`SELECT organization_id FROM bauth_member WHERE user_id IN ${pg(users)}`) orgs.add(r.organization_id);
  }
  for (const r of await pg`SELECT id FROM bauth_organization WHERE slug = ${createdSlug}`) orgs.add(r.id);
  for (const org of orgs) await cleanupOrg(pg, org);
  if (users.length) {
    await pg`DELETE FROM audit_events WHERE actor_user_id IN ${pg(users)}`;
    await pg`DELETE FROM bauth_session WHERE user_id IN ${pg(users)}`;
    await pg`DELETE FROM bauth_account WHERE user_id IN ${pg(users)}`;
    await pg`DELETE FROM bauth_user WHERE id IN ${pg(users)}`;
  }
  await pg.unsafe(`DROP OWNED BY ${role}`).catch(() => {});
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.end();
});

dbTest('the fixture really is a regional control plane: a direct session write is refused there', async () => {
  const regional = (await import('postgres')).default(regionalUrl(), { max: 1, connect_timeout: 5 });
  try {
    const err = await regional`UPDATE bauth_session SET updated_at = now() WHERE id = ${ids.ownerSession}`
      .then(() => null, (e: any) => e);
    expect(err?.code).toBe('42501');
  } finally { await regional.end(); }
});

dbTest('sign-up, sign-in, session refresh, org and member changes and sign-out all succeed on a regional control plane', async () => {
  const before = (await pg!`SELECT expires_at FROM bauth_session WHERE id = ${ids.staleSession}`)[0].expires_at as Date;
  const ops: Op[] = [
    // The session path every /v1 request takes: a day-old session is refreshed.
    { name: 'refresh stale session', method: 'GET', path: '/whoami', bearer: tokens.stale },
    { name: 'sign up', path: '/api/auth/sign-up/email', body: { email: emails.signup, password, name: 'Regional Signup' } },
    { name: 'whoami after sign-up', method: 'GET', path: '/whoami', cookieFrom: 'sign up' },
    { name: 'sign in', path: '/api/auth/sign-in/email', body: { email: emails.member, password } },
    { name: 'org create', path: '/api/auth/organization/create', bearer: tokens.owner,
      body: { name: 'regional created', slug: createdSlug } },
    { name: 'org update', path: '/api/auth/organization/update', bearer: tokens.owner,
      body: { organizationId: ids.org, data: { name: 'regional renamed' } } },
    { name: 'member role', path: '/api/auth/organization/update-member-role', bearer: tokens.owner,
      body: { organizationId: ids.org, memberId: `mem_${ids.org}_member`, role: 'admin' } },
    { name: 'remove member', path: '/api/auth/organization/remove-member', bearer: tokens.owner,
      body: { organizationId: ids.org, memberIdOrEmail: `mem_${ids.org}_member` } },
    { name: 'org delete', path: '/api/auth/organization/delete', bearer: tokens.owner,
      body: { organizationId: ids.doomed } },
    { name: 'sign out', path: '/api/auth/sign-out', cookieFrom: 'sign in', body: {} },
  ];
  const run = await runAsRegional(ops);
  expect(run.separate).toBe(true);
  const failed = run.results.filter((r) => r.status >= 300)
    .map((r) => `${r.name}: ${r.status} ${JSON.stringify(r.body)}`);
  expect(failed).toEqual([]);
  const result = (name: string) => run.results.find((r) => r.name === name)!;

  // Refresh: authenticated, and the new expiry landed in the GLOBAL database.
  expect(result('refresh stale session').body.sessionId).toBe(ids.staleSession);
  const after = (await pg!`SELECT expires_at FROM bauth_session WHERE id = ${ids.staleSession}`)[0].expires_at as Date;
  expect(after.getTime()).toBeGreaterThan(before.getTime() + 60 * 60 * 1000);

  // Sign-up: the user, and the personal org + owner seat our user.create.after
  // hook adds (it swallows its own failure, so only the rows can tell).
  const [signedUp] = await pg!`SELECT id FROM bauth_user WHERE email = ${emails.signup}`;
  expect(signedUp).toBeDefined();
  const seats = await pg!`SELECT m.role, o.metadata FROM bauth_member m JOIN bauth_organization o ON o.id = m.organization_id
                          WHERE m.user_id = ${signedUp.id}`;
  expect(seats.map((s: any) => s.role)).toEqual(['owner']);
  expect(result('whoami after sign-up').body.userId).toBe(signedUp.id);

  // Sign-in minted a session; sign-out deleted it.
  const [member] = await pg!`SELECT count(*)::int AS n FROM bauth_session WHERE user_id = ${ids.member}`;
  expect(member.n).toBe(0);
  expect(result('sign in').body.user.id).toBe(ids.member);

  expect((await pg!`SELECT 1 FROM bauth_organization WHERE slug = ${createdSlug}`).length).toBe(1);
  expect((await pg!`SELECT name FROM bauth_organization WHERE id = ${ids.org}`)[0].name).toBe('regional renamed');
  expect((await pg!`SELECT 1 FROM bauth_member WHERE organization_id = ${ids.org} AND user_id = ${ids.member}`).length).toBe(0);
  // Delete is a soft delete (beforeDeleteOrganization): a tombstone, row kept.
  expect(result('org delete').body.archived).toBe(true);
  expect((await pg!`SELECT 1 FROM org_tombstones WHERE org_id = ${ids.doomed}`).length).toBe(1);
  expect((await pg!`SELECT 1 FROM bauth_organization WHERE id = ${ids.doomed}`).length).toBe(1);
}, 60_000);
