// API keys stop working when the thing that vouched for them goes away.
//
// Three holes, each proved against a REAL Postgres and, where better-auth owns
// the write, through the REAL better-auth handler:
//
//   1. A soft-deleted (tombstoned) org's keys kept authenticating. Deletion
//      refused writes, but every GET through a key still answered.
//   2. A banned user's keys kept authenticating. Ban kills sessions inside
//      better-auth; nothing on the key path read bauth_user.banned.
//   3. better-auth's own /organization/remove-member and /organization/leave
//      revoked nothing and wrote no auth_invalidations row, unlike the /v1
//      routes. The keys went DORMANT (refused only while the user is absent)
//      and came back on a re-invite, and other processes kept the cached member
//      row for a TTL. A role change through /organization/update-member-role
//      had the same cache gap.
//
// Run: `bun test src/auth.blockedkeys.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { lateServer } from './test/lateServer';
import { cleanupOrg, makeOrg } from './test/factories';
import { sha256Hex, b32 } from './crypto';

const pg = intPg(2);
const tag = crypto.randomUUID().slice(0, 8);
const password = 'correct horse battery staple';
let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let authenticate: (t: string, lane?: any, write?: boolean) => Promise<any>;
let clearCache: () => void;
let resetTombstones: () => void;

const orgs: string[] = [];
const users: string[] = [];

let seq = 0;
const uniq = (p: string) => `${p}_${tag}_${seq++}`;

async function org(): Promise<string> {
  const id = await makeOrg(pg);
  orgs.push(id);
  return id;
}
async function user(): Promise<string> {
  const id = uniq('usr_blk');
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${id}, 'Blocked Keys', ${id + '@example.test'}, true, now(), now())`;
  users.push(id);
  return id;
}
async function addMember(orgId: string, userId: string, role = 'member'): Promise<string> {
  const id = uniq('mem');
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
           VALUES (${id}, ${orgId}, ${userId}, ${role}, now())`;
  return id;
}
/** A real, authenticatable key: the token's sha256 is stored, as /api-keys does. */
async function mintKey(orgId: string, userId: string | null): Promise<{ id: string; prefix: string; token: string }> {
  const id = uniq('key_blk');
  const pub = b32(8).toLowerCase();
  const token = `pt_live_${pub}_${b32(32).toLowerCase()}`;
  const prefix = `pt_live_${pub}`;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
           VALUES (${id}, ${orgId}, ${userId}, ${prefix}, ${await sha256Hex(token)}, ${pg.json(['*'])}, 'blocked keys test')`;
  return { id, prefix, token };
}
const revoked = async (keyId: string) =>
  (await pg`SELECT revoked_at FROM api_keys WHERE id = ${keyId}`)[0]?.revoked_at !== null;
const invalidated = async (cacheKey: string) =>
  (await pg`SELECT 1 FROM auth_invalidations WHERE cache_key = ${cacheKey}`).length > 0;

function cookieOf(headers: Headers): string {
  return ((headers as any).getSetCookie?.() as string[]).map((v) => v.split(';', 1)[0]).join('; ');
}
const req = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/auth${path}`, {
    method: 'POST', redirect: 'manual',
    headers: { origin: base, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
/** Sign up through better-auth; returns the user id, its personal org and a cookie. */
async function signup(name: string): Promise<{ userId: string; orgId: string; cookie: string; email: string }> {
  const email = `${name}-${tag}@example.com`;
  const r = await req('/sign-up/email', { email, password, name });
  if (r.status !== 200) throw new Error(`signup failed: ${r.status} ${await r.text()}`);
  const [{ id: userId }] = await pg`SELECT id FROM bauth_user WHERE email = ${email}`;
  const [{ organization_id: orgId }] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${userId} LIMIT 1`;
  users.push(userId);
  orgs.push(orgId);
  return { userId, orgId, cookie: cookieOf(r.headers), email };
}

beforeAll(async () => {
  if (!DB_READY) return;
  const late = lateServer();
  base = `http://127.0.0.1:${late.port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'blockedkeys-test-'.padEnd(64, 'x');   // test-only, never a credential
  process.env.PT_SIGNUP_MODE = 'open';
  process.env.PT_SIGNUP_DOMAIN_ALLOWLIST = '';
  const { auth } = await import('./auth/index');
  server = late.serve((r) => auth.handler(r));
  ({ authenticate } = await import('./auth'));
  ({ __clearAuthCacheForTests: clearCache } = await import('./authCache'));
  ({ _resetOrgTombstoneCache: resetTombstones } = await import('./orgTombstone'));
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    for (const o of orgs) {
      await pg`DELETE FROM api_keys WHERE org_id = ${o}`;
      await pg`DELETE FROM bauth_invitation WHERE organization_id = ${o}`;
      await pg`DELETE FROM bauth_member WHERE organization_id = ${o}`;
    }
    for (const u of users) {
      await pg`DELETE FROM bauth_session WHERE user_id = ${u}`;
      await pg`DELETE FROM bauth_account WHERE user_id = ${u}`;
      await pg`DELETE FROM bauth_member WHERE user_id = ${u}`;
    }
    for (const o of orgs) await cleanupOrg(pg, o);
    for (const u of users) await pg`DELETE FROM bauth_user WHERE id = ${u}`;
  }
  await pg.end();
});

describe('a deleted org\'s API keys authenticate as nobody', () => {
  dbTest('a key of a live org authenticates (the control)', async () => {
    const o = await org();
    const k = await mintKey(o, null);
    expect((await authenticate(k.token))?.orgId).toBe(o);
  });

  dbTest('once the org is tombstoned, its org key and its member keys are refused', async () => {
    const o = await org();
    const u = await user();
    await addMember(o, u, 'owner');
    const orgKey = await mintKey(o, null);
    const userKey = await mintKey(o, u);
    expect((await authenticate(orgKey.token))?.orgId).toBe(o);
    expect((await authenticate(userKey.token))?.orgId).toBe(o);
    await pg`INSERT INTO org_tombstones (org_id, name, deleted_at, reason) VALUES (${o}, 'gone', now(), 'test')`;
    resetTombstones();
    expect(await authenticate(orgKey.token)).toBeNull();
    expect(await authenticate(userKey.token)).toBeNull();
  });
});

describe('a write authenticates in one round trip with its suspension lookup', () => {
  // The memo holds "not suspended" for 3 s, so a suspension written after a lookup
  // stays out of sight. That is what shows who looked.
  const suspend = (o: string) => pg`INSERT INTO org_suspensions (org_id, reason, expires_at)
    VALUES (${o}, 'test', now() + interval '1 hour')`;

  dbTest('a write\'s key check also reads the suspension, so the gate needs no round trip of its own', async () => {
    const { getOrgSuspension, _resetOrgSuspensionCache } = await import('./orgSuspension');
    _resetOrgSuspensionCache();
    const o = await org();
    const k = await mintKey(o, null);
    clearCache();
    resetTombstones();
    expect(await authenticate(k.token, 'user', true)).not.toBeNull();
    await suspend(o);
    expect(await getOrgSuspension(o)).toBeNull();
  });

  dbTest('a read does not pay for a lookup it has no use for', async () => {
    const { getOrgSuspension, _resetOrgSuspensionCache } = await import('./orgSuspension');
    _resetOrgSuspensionCache();
    const o = await org();
    const k = await mintKey(o, null);
    clearCache();
    resetTombstones();
    expect(await authenticate(k.token, 'user', false)).not.toBeNull();
    await suspend(o);
    expect((await getOrgSuspension(o))?.reason).toBe('test');
  });

  dbTest('a deleted org\'s write is still refused', async () => {
    const o = await org();
    const k = await mintKey(o, null);
    await pg`INSERT INTO org_tombstones (org_id) VALUES (${o})`;
    clearCache();
    resetTombstones();
    expect(await authenticate(k.token, 'user', true)).toBeNull();
  });
});

describe('a banned user\'s API keys authenticate as nobody', () => {
  dbTest('a ban with no expiry refuses the key; lifting it restores the key', async () => {
    const o = await org();
    const u = await user();
    await addMember(o, u);
    const k = await mintKey(o, u);
    expect((await authenticate(k.token))?.userId).toBe(u);
    await pg`UPDATE bauth_user SET banned = true, ban_expires = NULL WHERE id = ${u}`;
    clearCache();
    expect(await authenticate(k.token)).toBeNull();
    await pg`UPDATE bauth_user SET banned = false WHERE id = ${u}`;
    clearCache();
    expect((await authenticate(k.token))?.userId).toBe(u);
  });

  dbTest('a ban whose expiry has passed no longer refuses (better-auth lifts it the same way)', async () => {
    const o = await org();
    const u = await user();
    await addMember(o, u);
    const k = await mintKey(o, u);
    await pg`UPDATE bauth_user SET banned = true, ban_expires = now() - interval '1 minute' WHERE id = ${u}`;
    clearCache();
    expect((await authenticate(k.token))?.userId).toBe(u);
    await pg`UPDATE bauth_user SET ban_expires = now() + interval '1 hour' WHERE id = ${u}`;
    clearCache();
    expect(await authenticate(k.token)).toBeNull();
  });

  dbTest('POST /admin/ban-user drops the cached verdict here and records it for other processes', async () => {
    const admin = await signup('blk-admin');
    await pg`UPDATE bauth_user SET role = 'admin' WHERE id = ${admin.userId}`;
    // A fresh sign-in, so the session carries the admin role.
    const si = await req('/sign-in/email', { email: admin.email, password });
    expect(si.status).toBe(200);
    const adminCookie = cookieOf(si.headers);
    const o = await org();
    const u = await user();
    await addMember(o, u);
    const k = await mintKey(o, u);
    expect((await authenticate(k.token))?.userId).toBe(u);    // cached as live now
    const r = await req('/admin/ban-user', { userId: u }, { cookie: adminCookie });
    expect(r.status).toBe(200);
    expect(await authenticate(k.token)).toBeNull();            // no clearCache(): the hook evicted
    expect(await invalidated(`user:${u}`)).toBe(true);
  });
});

describe('better-auth member routes revoke like the /v1 routes do', () => {
  dbTest('POST /organization/remove-member revokes the removed member\'s keys and records the invalidations', async () => {
    const owner = await signup('blk-owner');
    const member = await signup('blk-member');
    await addMember(owner.orgId, member.userId);
    const k = await mintKey(owner.orgId, member.userId);
    const keep = await mintKey(member.orgId, member.userId);   // their key in ANOTHER org
    expect((await authenticate(k.token))?.orgId).toBe(owner.orgId);
    const r = await req('/organization/remove-member',
      { memberIdOrEmail: member.email, organizationId: owner.orgId }, { cookie: owner.cookie });
    expect(r.status).toBe(200);
    expect(await revoked(k.id)).toBe(true);
    expect(await revoked(keep.id)).toBe(false);
    expect(await invalidated(`apikey:${k.prefix}`)).toBe(true);
    expect(await invalidated(`member:${owner.orgId}:${member.userId}`)).toBe(true);
    // Re-adding the user must not bring the old key back to life.
    await addMember(owner.orgId, member.userId);
    clearCache();
    expect(await authenticate(k.token)).toBeNull();
  });

  dbTest('POST /organization/leave revokes the leaver\'s keys in that org', async () => {
    const owner = await signup('blk-owner2');
    const leaver = await signup('blk-leaver');
    await addMember(owner.orgId, leaver.userId);
    const k = await mintKey(owner.orgId, leaver.userId);
    const r = await req('/organization/leave', { organizationId: owner.orgId }, { cookie: leaver.cookie });
    expect(r.status).toBe(200);
    expect(await revoked(k.id)).toBe(true);
    expect(await invalidated(`apikey:${k.prefix}`)).toBe(true);
    expect(await invalidated(`member:${owner.orgId}:${leaver.userId}`)).toBe(true);
  });

  dbTest('POST /organization/update-member-role records the member invalidation', async () => {
    const owner = await signup('blk-owner3');
    const member = await signup('blk-member3');
    const memberId = await addMember(owner.orgId, member.userId, 'admin');
    const k = await mintKey(owner.orgId, member.userId);
    expect((await authenticate(k.token))?.orgRole).toBe('admin');
    const r = await req('/organization/update-member-role',
      { memberId, role: 'member', organizationId: owner.orgId }, { cookie: owner.cookie });
    expect(r.status).toBe(200);
    expect(await invalidated(`member:${owner.orgId}:${member.userId}`)).toBe(true);
    expect((await authenticate(k.token))?.orgRole).toBe('member');   // evicted here too
  });
});
