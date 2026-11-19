import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { url } from '../db/client';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg } from '../test/factories';

// /v1/auth MEMBERSHIP AND CREDENTIAL WRITES WORK ON A REGIONAL CONTROL PLANE.
//
// Security review M7. Every table these routes write — bauth_member,
// bauth_session, bauth_organization, bauth_invitation, bauth_user,
// bauth_user_avatar, api_keys — is GLOBAL (db/ownership.ts). On a regional
// database those are logical-replication copies and scripts/regional-grants.ts
// revokes INSERT/UPDATE/DELETE on them from the application role; a row lock
// (the last-owner guard's FOR UPDATE) needs UPDATE too. Read-only on us-east
// 2026-10-22: the CP's role has has_table_privilege(…, 'INSERT'|'UPDATE'|'DELETE')
// = false on api_keys, bauth_member, bauth_session, bauth_organization. The
// routes wrote through `db` / db.transaction(), so on that control plane
// removing a member, leaving an org, revoking a key or accepting an invite died
// with 42501 — the member stayed a member and the key stayed live. Neither
// ownership lint saw it: one only read db.insert|update|delete, and the bauth
// tables are declared in auth/schema.ts, outside the schema it enumerates.
//
// Same rig as requestMeter.regional.int.test.ts: the routes run in a child
// process whose DATABASE_URL is a role carrying the real REVOKEs from
// scripts/regional-grants.ts, with PT_DATABASE_URL_GLOBAL naming the owner URL,
// so GLOBAL_DB_IS_SEPARATE is true and dbGlobal is a different connection.
// Both point at one database, so the result is readable at once without
// replication.

let pg: ReturnType<typeof postgres> | null = null;
const P = `${process.pid}_${Date.now().toString(36)}`;
const role = `pt_regional_auth_${process.pid}`;
const password = 'regional-auth-test';
const ids = {
  owner: `usr_ra_owner_${P}`, member: `usr_ra_member_${P}`, leaver: `usr_ra_leaver_${P}`, invitee: `usr_ra_invitee_${P}`,
  org: `org_ra_${P}`, org2: `org_ra2_${P}`, session: `ses_ra_${P}`,
  invEdit: `inv_ra_edit_${P}`, invAccept: `inv_ra_acc_${P}`, invDecline: `inv_ra_dec_${P}`,
  key: `key_ra_${P}`,
};
const createdOrgs: string[] = [];

function regionalUrl(): string {
  const u = new URL(url);
  u.username = role;
  u.password = password;
  return u.toString();
}

type Op = { name: string; method: string; path: string; auth: Record<string, unknown>; body?: unknown };
type OpResult = { name: string; status: number; body: any };

// One child, every op in order. Each op is an independent request; a RED run
// shows every one of them failing on its own, not a cascade.
async function runAsRegional(ops: Op[]): Promise<{ separate: boolean; results: OpResult[] }> {
  const route = new URL('./auth.ts', import.meta.url).href;
  const global = new URL('../db/global.ts', import.meta.url).href;
  const child = Bun.spawn([process.execPath, '--eval', `
    import { Hono } from 'hono';
    import { authRoute } from ${JSON.stringify(route)};
    import { GLOBAL_DB_IS_SEPARATE } from ${JSON.stringify(global)};
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth', JSON.parse(c.req.header('x-test-auth'))); await next(); });
    app.onError((e, c) => c.json({ error: String(e?.message ?? e), code: e?.code ?? e?.cause?.code ?? null }, 500));
    app.route('/', authRoute);
    const results = [];
    for (const op of JSON.parse(process.env.AUTH_OPS)) {
      const res = await app.request(op.path, {
        method: op.method,
        headers: { 'content-type': 'application/json', 'x-test-auth': JSON.stringify(op.auth) },
        ...(op.body === undefined ? {} : { body: JSON.stringify(op.body) }),
      });
      results.push({ name: op.name, status: res.status, body: await res.json().catch(() => null) });
    }
    console.log('RESULT ' + JSON.stringify({ separate: GLOBAL_DB_IS_SEPARATE, results }));
    process.exit(0);
  `], {
    env: {
      ...process.env,
      DATABASE_URL: regionalUrl(),
      PT_DATABASE_URL_GLOBAL: url,
      PT_REGION: 'us-east',
      PT_HOME_REGION: 'eu-west',
      AUTH_OPS: JSON.stringify(ops),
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
  for (const [id, tag] of [[ids.owner, 'owner'], [ids.member, 'member'], [ids.leaver, 'leaver'], [ids.invitee, 'invitee']]) {
    await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
             VALUES (${id}, ${tag}, ${`${tag}-${P}@regional.test`}, true, now(), now())`;
  }
  for (const org of [ids.org, ids.org2]) {
    await pg`INSERT INTO bauth_organization (id, name, slug, created_at) VALUES (${org}, 'regional', ${org}, now())`;
    createdOrgs.push(org);
  }
  const member = (org: string, user: string, r: string) =>
    pg!`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
        VALUES (${`mem_${org}_${user}`}, ${org}, ${user}, ${r}, now())`;
  await member(ids.org, ids.owner, 'owner');
  await member(ids.org, ids.member, 'member');
  await member(ids.org, ids.leaver, 'member');
  await member(ids.org2, ids.owner, 'owner');
  await pg`INSERT INTO bauth_session (id, user_id, token, expires_at, active_organization_id, created_at, updated_at)
           VALUES (${ids.session}, ${ids.owner}, ${`tok_${P}`}, now() + interval '1 day', ${ids.org}, now(), now())`;
  for (const [id, email] of [[ids.invEdit, `edit-${P}@regional.test`], [ids.invAccept, `invitee-${P}@regional.test`], [ids.invDecline, `invitee-${P}@regional.test`]]) {
    await pg`INSERT INTO bauth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
             VALUES (${id}, ${id === ids.invDecline ? ids.org2 : ids.org}, ${email}, 'member', 'pending', now() + interval '1 day', ${ids.owner})`;
  }
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
           VALUES (${ids.key}, ${ids.org}, ${ids.owner}, ${`pt_live_ra${process.pid}`}, 'x', '["*"]'::jsonb, 'seeded')`;
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  await pg.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  // The exact statements production runs on a regional database.
  const grants = Bun.spawnSync([process.execPath, new URL('../../scripts/regional-grants.ts', import.meta.url).pathname,
    'revoke', role], { stdout: 'pipe', stderr: 'pipe' });
  if (grants.exitCode !== 0) throw new Error(`regional-grants failed: ${grants.stderr.toString()}`);
  await pg.unsafe(grants.stdout.toString());
});

afterAll(async () => {
  if (!pg) return;
  const extra = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${ids.owner}`;
  const orgs = [...new Set([...createdOrgs, ...extra.map((r: any) => r.organization_id)])];
  await pg`DELETE FROM api_keys WHERE org_id IN ${pg(orgs)}`;
  for (const org of orgs) await cleanupOrg(pg, org);
  await pg`DELETE FROM bauth_user WHERE id IN ${pg([ids.owner, ids.member, ids.leaver, ids.invitee])}`;
  await pg.unsafe(`DROP OWNED BY ${role}`).catch(() => {});
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.end();
});

dbTest('the fixture really is a regional control plane: a direct member delete is refused there', async () => {
  const regional = (await import('postgres')).default(regionalUrl(), { max: 1, connect_timeout: 5 });
  try {
    const err = await regional`DELETE FROM bauth_member WHERE user_id = ${ids.member}`.then(() => null, (e: any) => e);
    expect(err?.code).toBe('42501');
  } finally { await regional.end(); }
});

dbTest('every /v1/auth membership + credential write succeeds on a regional control plane', async () => {
  const owner = { userId: ids.owner, orgId: ids.org, role: 'user', orgRole: 'owner', sessionId: ids.session };
  const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
  const ops: Op[] = [
    { name: 'create org', method: 'POST', path: '/orgs', auth: owner, body: { name: 'regional new org' } },
    { name: 'switch org', method: 'POST', path: '/orgs/switch', auth: owner, body: { orgId: ids.org2 } },
    { name: 'change role', method: 'PATCH', path: `/orgs/members/${ids.member}`, auth: owner, body: { role: 'admin' } },
    { name: 'remove member', method: 'DELETE', path: `/orgs/members/${ids.member}`, auth: owner },
    { name: 'leave org', method: 'POST', path: '/orgs/leave',
      auth: { userId: ids.leaver, orgId: ids.org, role: 'user', orgRole: 'member', sessionId: 'sess_other_' + P } },
    { name: 'invite', method: 'POST', path: '/orgs/members/invite', auth: owner, body: { email: `new-${P}@regional.test` } },
    { name: 'edit invite', method: 'PATCH', path: `/orgs/invites/${ids.invEdit}`, auth: owner, body: { role: 'admin' } },
    { name: 'revoke invite', method: 'DELETE', path: `/orgs/invites/${ids.invEdit}`, auth: owner },
    { name: 'accept invite', method: 'POST', path: '/orgs/invites/accept',
      auth: { userId: ids.invitee, orgId: ids.org2, role: 'user', orgRole: 'member', sessionId: 'sess_invitee_' + P }, body: { code: ids.invAccept } },
    { name: 'decline invite', method: 'POST', path: `/orgs/invites/${ids.invDecline}/decline`,
      auth: { userId: ids.invitee, orgId: ids.org, role: 'user', orgRole: 'member', sessionId: 'sess_other_' + P } },
    { name: 'set avatar', method: 'PATCH', path: '/profile', auth: owner, body: { image: pixel } },
    { name: 'clear avatar', method: 'PATCH', path: '/profile', auth: owner, body: { image: null } },
    { name: 'mint key', method: 'POST', path: '/api-keys', auth: owner, body: { name: 'regional key' } },
    { name: 'revoke seeded key', method: 'DELETE', path: `/api-keys/${ids.key}`, auth: owner },
  ];
  const run = await runAsRegional(ops);
  expect(run.separate).toBe(true);
  const failed = run.results.filter((r) => r.status >= 300)
    .map((r) => `${r.name}: ${r.status} ${JSON.stringify(r.body)}`);
  expect(failed).toEqual([]);

  // The writes landed in the GLOBAL database, which is what every region reads.
  expect((await pg!`SELECT 1 FROM bauth_member WHERE organization_id = ${ids.org} AND user_id = ${ids.member}`).length).toBe(0);
  expect((await pg!`SELECT 1 FROM bauth_member WHERE organization_id = ${ids.org} AND user_id = ${ids.leaver}`).length).toBe(0);
  expect((await pg!`SELECT 1 FROM bauth_member WHERE organization_id = ${ids.org} AND user_id = ${ids.invitee}`).length).toBe(1);
  expect((await pg!`SELECT active_organization_id AS a FROM bauth_session WHERE id = ${ids.session}`)[0].a).toBe(ids.org2);
  expect((await pg!`SELECT status FROM bauth_invitation WHERE id = ${ids.invDecline}`)[0].status).toBe('rejected');
  expect((await pg!`SELECT 1 FROM bauth_invitation WHERE id = ${ids.invEdit}`).length).toBe(0);
  expect((await pg!`SELECT revoked_at FROM api_keys WHERE id = ${ids.key}`)[0].revoked_at).not.toBeNull();

  // The key the regional plane just minted can be revoked there too.
  const minted = run.results.find((r) => r.name === 'mint key')!.body;
  const revoke = await runAsRegional([{ name: 'revoke key', method: 'DELETE', path: `/api-keys/${minted.id}`, auth: owner }]);
  expect(revoke.results[0].status).toBe(200);
  expect((await pg!`SELECT revoked_at FROM api_keys WHERE id = ${minted.id}`)[0].revoked_at).not.toBeNull();
}, 60_000);
