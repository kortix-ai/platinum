// flags.api_key_auth_one_read (off by default): an API key whose cache entry
// expired is read with its creator's membership and ban state in one statement
// instead of three in a row. Against a real Postgres: the round trips it
// removes, the same verdicts either way (revoked, removed, banned, ban over,
// machine key, unknown key), the per-org override, and a row read while an
// eviction ran is not stored (authCache.ts note 3a).
import { afterAll, beforeAll, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { roundTrips } from './test/roundTrips';
import { sha256Hex, b32 } from './crypto';
import { sql as requestPool, sqlControl } from './db/client';
import { K, setConfig } from './config';

const pg = intPg(2);
const tag = crypto.randomUUID().slice(0, 8);
let seq = 0;
const uniq = (p: string) => `${p}_${tag}_${seq++}`;
const orgs: string[] = [];
const users: string[] = [];
let authenticate: (t: string) => Promise<any>;
let clearCache: () => void;
let resetTombstones: () => void;
let evict: (k: string) => void;
let cacheKey: { member: (o: string, u: string) => string; user: (u: string) => string };
const keys = [K.API_KEY_AUTH_ONE_READ, K.ORG_OVERRIDES];
let saved: any[] = [];

async function org() { const id = await makeOrg(pg); orgs.push(id); return id; }
async function user() {
  const id = uniq('usr_1r');
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${id}, 'One Read', ${id + '@example.test'}, true, now(), now())`;
  users.push(id);
  return id;
}
async function addMember(orgId: string, userId: string, role = 'member') {
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${uniq('mem')}, ${orgId}, ${userId}, ${role}, now())`;
}
async function mintKey(orgId: string, userId: string | null) {
  const id = uniq('key_1r');
  const pub = b32(8).toLowerCase();
  const token = `pt_live_${pub}_${b32(32).toLowerCase()}`;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
           VALUES (${id}, ${orgId}, ${userId}, ${`pt_live_${pub}`}, ${await sha256Hex(token)}, ${pg.json(['*'])}, 'one read test')`;
  return { id, token };
}
async function flag(on: boolean, overrides: Record<string, unknown> = {}) {
  await setConfig(K.API_KEY_AUTH_ONE_READ, on, 'one-read-test');
  const base = saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...base, ...overrides }, 'one-read-test');
}
/** Every statement sent while `fn` runs; `onSend` runs as each one leaves (before its answer). */
async function sent<T>(fn: () => Promise<T>, onSend?: (q: string) => void): Promise<{ out: T; reads: string[] }> {
  const pools = [requestPool, sqlControl].map((s) => (s as unknown as { options: { debug?: unknown } }).options);
  const all: string[] = [];
  const was = pools.map((o) => o.debug);
  for (const o of pools) o.debug = (_c: number, q: string) => { const t = q.replace(/\s+/g, ' ').trim(); all.push(t); onSend?.(t); };
  try {
    const out = await fn();
    // The credential reads: api_keys, bauth_member, bauth_user (not the tombstone, not the last_used_at touch).
    return { out, reads: all.filter((q) => /^select/i.test(q) && /"(api_keys|bauth_member|bauth_user)"/.test(q)) };
  } finally { pools.forEach((o, i) => { o.debug = was[i]; }); }
}
/** Every cache this path reads, empty: a key whose entries expired. */
const cold = () => { clearCache(); resetTombstones(); };

beforeAll(async () => {
  if (!DB_READY) return;
  ({ authenticate } = await import('./auth'));
  ({ __clearAuthCacheForTests: clearCache, evict, authCacheKey: cacheKey } = await import('./authCache'));
  ({ _resetOrgTombstoneCache: resetTombstones } = await import('./orgTombstone'));
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
});
afterAll(async () => {
  if (DB_READY) {
    for (const key of keys) {
      const row = saved.find((r) => r.key === key);
      if (row) await setConfig(key, row.value, 'one-read-restore');
      else await pg`DELETE FROM app_config WHERE key = ${key}`;
    }
    for (const o of orgs) { await pg`DELETE FROM api_keys WHERE org_id = ${o}`; await pg`DELETE FROM bauth_member WHERE organization_id = ${o}`; }
    for (const o of orgs) await cleanupOrg(pg, o);
    for (const u of users) await pg`DELETE FROM bauth_user WHERE id = ${u}`;
  }
  await pg.end();
});

dbTest('a member key whose entries expired: one read instead of three in a row, the same answer', async () => {
  const o = await org(); const u = await user(); await addMember(o, u, 'admin');
  const k = await mintKey(o, u);
  const runs: Record<string, any> = {};
  for (const on of [false, true]) {
    await flag(on);
    cold();
    const first = await sent(() => roundTrips(() => authenticate(k.token)));
    // Warm: every entry the first call filled answers the second.
    const second = await sent(() => authenticate(k.token));
    runs[String(on)] = { ctx: first.out.result, rt: first.out.rt, reads: first.reads.length, warmReads: second.reads.length, warm: second.out };
  }
  const off = runs.false, on = runs.true;
  console.log(`[one-read] cold member key: off rt=${off.rt} reads=${off.reads}; on rt=${on.rt} reads=${on.reads}`);
  expect(off.ctx).toMatchObject({ orgId: o, userId: u, orgRole: 'admin', role: 'org' });
  expect(on.ctx).toEqual(off.ctx);
  expect(on.warm).toEqual(off.warm);
  expect(off.reads).toBe(3);
  expect(on.reads).toBe(1);                  // 3 without the change
  expect(on.rt).toBe(off.rt - 2);
  expect(on.warmReads).toBe(0);              // the member and user rows were stored
  expect(off.warmReads).toBe(0);
});

dbTest('the same verdicts with the flag on: revoked, removed, banned, ban over, machine key, unknown key', async () => {
  const verdicts = async () => {
    const o = await org(); const u = await user(); await addMember(o, u);
    const live = await mintKey(o, u);
    const machine = await mintKey(o, null);
    const revoked = await mintKey(o, u);
    await pg`UPDATE api_keys SET revoked_at = now() WHERE id = ${revoked.id}`;
    const u2 = await user(); await addMember(o, u2);
    const removed = await mintKey(o, u2);
    await pg`DELETE FROM bauth_member WHERE user_id = ${u2}`;
    const u3 = await user(); await addMember(o, u3);
    const banned = await mintKey(o, u3);
    await pg`UPDATE bauth_user SET banned = true, ban_expires = now() + interval '1 day' WHERE id = ${u3}`;
    const u4 = await user(); await addMember(o, u4);
    const banOver = await mintKey(o, u4);
    await pg`UPDATE bauth_user SET banned = true, ban_expires = now() - interval '1 minute' WHERE id = ${u4}`;
    const out: Record<string, unknown> = {};
    for (const [name, k] of Object.entries({ live, machine, revoked, removed, banned, banOver })) {
      cold();
      const r = await sent(() => authenticate(k.token));
      out[name] = r.out ? { role: r.out.role, orgRole: r.out.orgRole ?? null, user: !!r.out.userId, reads: r.reads.length } : { refused: true, reads: r.reads.length };
    }
    cold();
    out.unknown = (await authenticate(`pt_live_${b32(8).toLowerCase()}_${b32(32).toLowerCase()}`)) ?? 'refused';
    return out;
  };
  await flag(false);
  const off = await verdicts();
  await flag(true);
  const on = await verdicts();
  const verdictsOnly = (v: any) => Object.fromEntries(Object.entries(v).map(([k, x]: any) => [k, typeof x === 'object' ? { ...x, reads: undefined } : x]));
  expect(verdictsOnly(on)).toEqual(verdictsOnly(off));
  expect(off).toMatchObject({
    live: { role: 'org', orgRole: 'member', user: true }, machine: { role: 'org', user: false },
    revoked: { refused: true }, removed: { refused: true }, banned: { refused: true },
    banOver: { role: 'org', user: true }, unknown: 'refused',
  });
  // One statement for every key with the flag on; three for a member key, two for a removed one, without.
  for (const name of ['live', 'machine', 'revoked', 'removed', 'banned', 'banOver']) expect((on as any)[name].reads).toBe(1);
  expect((off as any).live.reads).toBe(3);
  expect((off as any).removed.reads).toBe(2);
});

dbTest('a row the joined read brought along is not stored when an eviction ran while it was out', async () => {
  const o = await org(); const u = await user(); await addMember(o, u);
  const k = await mintKey(o, u);
  await flag(true);
  cold();
  // The member's entry is evicted (a removal or role change elsewhere) while the joined read is out.
  const first = await sent(() => authenticate(k.token), (q) => {
    if (/from "api_keys" left join "bauth_member"/i.test(q)) evict(cacheKey.member(o, u));
  });
  expect(first.out?.orgId).toBe(o);
  // The joined read really went out (with it off this case would read three statements anyway).
  expect(first.reads.some((q) => /left join "bauth_member"/i.test(q))).toBe(true);
  // What it brought was not stored: the membership and the ban were read on their own, after the eviction
  // (with the rows stored, the request would have sent the joined read alone).
  expect(first.reads).toHaveLength(3);
  expect(first.reads.filter((q) => /from "bauth_member"/.test(q))).toHaveLength(1);
  // The api_keys row itself was not evicted and is kept: the next request reads nothing.
  const second = await sent(() => authenticate(k.token));
  expect(second.out?.orgId).toBe(o);
  expect(second.reads).toHaveLength(0);
});

dbTest('per org: the override wins over the flag from the second read of a key in this process', async () => {
  const o = await org(); const u = await user(); await addMember(o, u);
  const k = await mintKey(o, u);
  // Flag off, the org on: the first read of the key does not know its org (three reads), the next one does.
  await flag(false, { [o]: { apiKeyAuthOneRead: true } });
  cold();
  expect((await sent(() => authenticate(k.token))).reads).toHaveLength(3);
  cold();
  expect((await sent(() => authenticate(k.token))).reads).toHaveLength(1);
  // Flag on, the org off.
  await flag(true, { [o]: { apiKeyAuthOneRead: false } });
  cold();
  expect((await sent(() => authenticate(k.token))).reads).toHaveLength(3);
});
