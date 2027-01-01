// An org never loses its last owner through better-auth's own member routes,
// even when two owners act at the same moment.
//
// POST /api/auth/organization/remove-member, /leave and /update-member-role
// each count owners with a plain read and then write on another connection
// (crud-members.mjs). Two owners removing each other, demoting each other or
// leaving together both pass that read, and both commit: zero owners, which
// nothing in the product can undo. The /v1 twins count inside their write
// transaction behind a row lock (lockOwnersAndCount, auth/ownerGuard.ts).
//
// Driven end to end through a REAL better-auth instance (memory store,
// organization + bearer plugins, every call a bearer request as the SDK and
// CLI send) wired with Platinum's own organization hooks and after hook from
// auth/index.ts. The drizzle `db` those hooks use is faked over the same memory
// store, and its transactions are serialized, which is what the owner row lock
// does in Postgres. A barrier holds both requests until each has passed the
// library's own last-owner read, so the race is forced, not hoped for. Each
// race also runs unguarded (the same barrier, no Platinum hook), so the test
// shows the hole and not only the fix.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { bearer, organization } from 'better-auth/plugins';
import { bauthMember } from './auth/schema';
import { authInvalidations } from './db/schema';

type Member = { id: string; organizationId: string; userId: string; role: string; createdAt: Date };
let store: Record<string, any[]> = {};
const members = () => store.member as Member[];
let invalidations: string[] = [];

// ── a drizzle handle over the memory store, for the queries the hooks make ──
const flat = (x: any, out: any[] = []): any[] => {
  if (x && Array.isArray(x.queryChunks)) { for (const c of x.queryChunks) flat(c, out); return out; }
  out.push(x);
  return out;
};
const isText = (c: any) => c?.constructor?.name === 'StringChunk';
const PROP: Record<string, keyof Member> = { id: 'id', organization_id: 'organizationId', user_id: 'userId', role: 'role' };
/** eq()/and() conditions as { prop: value }. */
function whereOf(cond: any): Partial<Member> {
  const out: Record<string, unknown> = {};
  let col: string | null = null;
  for (const c of flat(cond)) {
    if (c && typeof c === 'object' && 'columnType' in c) col = PROP[c.name] ?? c.name;
    else if (c?.constructor?.name === 'Param' && col) { out[col] = c.value; col = null; }
  }
  return out as Partial<Member>;
}
const matching = (w: Partial<Member>) => members().filter((m) => Object.entries(w).every(([k, v]) => (m as any)[k] === v));
function done<T>(value: () => T): any {
  const p: any = Promise.resolve().then(value);
  p.returning = async () => { await p; return []; };
  p.onConflictDoNothing = () => p;
  return p;
}
const handle = {
  execute: async (q: any) => {
    const parts = flat(q);
    const text = parts.filter(isText).map((c) => c.value.join('')).join('?');
    const params = parts.filter((c) => !isText(c));
    if (text.includes('pg_advisory_xact_lock')) return [];
    if (text.includes("role = 'owner'") && text.includes('FOR UPDATE')) {
      return members().filter((m) => m.organizationId === params[0] && m.role === 'owner').map((m) => ({ id: m.id }));
    }
    return [];
  },
  select: () => ({ from: (table: unknown) => ({ where: (cond: any) => ({
    limit: async (n: number) => (table === bauthMember ? matching(whereOf(cond)) : []).slice(0, n),
  }) }) }),
  update: (table: unknown) => ({ set: (values: any) => ({ where: (cond: any) => done(() => {
    if (table === bauthMember) for (const m of matching(whereOf(cond))) Object.assign(m, values);
  }) }) }),
  delete: (table: unknown) => ({ where: (cond: any) => done(() => {
    if (table === bauthMember) { const gone = new Set(matching(whereOf(cond))); store.member = members().filter((m) => !gone.has(m)); }
  }) }),
  insert: (table: unknown) => ({ values: (v: any) => done(() => {
    if (table === authInvalidations) invalidations.push(...v.map((r: any) => r.cacheKey));
    if (table === bauthMember && !members().some((m) => m.id === v.id)) members().push({ ...v });
  }) }),
};
// Postgres serializes transactions on the same owner rows; for one org that
// is all of them.
let chain: Promise<unknown> = Promise.resolve();
const transaction = (fn: (tx: any) => Promise<any>) => {
  const run = chain.then(() => fn(handle), () => fn(handle));
  chain = run.catch(() => {});
  return run;
};
mock.module('./db/client', () => ({ db: { ...handle, transaction }, sql: {}, url: '' }));

const { auth: platinum } = await import('./auth/index');
const platinumHooks = (platinum.options.plugins as any[]).find((p) => p?.id === 'organization').options.organizationHooks;
const platinumAfter = (platinum.options as any).hooks.after;

// ── the rig ──
const SECRET = 'not-a-credential-'.repeat(3).padEnd(48, '0');
const BASE = 'http://localhost:3162';
const ORG = 'org_lastowner';

/** Resolves once `n` callers are waiting, then lets them all through. */
function barrier(n: number) {
  let arrived = 0;
  let open!: () => void;
  const all = new Promise<void>((r) => { open = r; });
  return async () => { if (++arrived >= n) open(); await all; };
}
let gate: { role?: () => Promise<void>; remove?: () => Promise<void>; leave?: () => Promise<void> } = {};

function rig(guarded: boolean) {
  store = { user: [], session: [], account: [], verification: [], organization: [], member: [], invitation: [] };
  const base = memoryAdapter(store as never);
  // The leave route's only owner read is this findMany; the barrier sits right
  // after it, before the delete.
  const database = (options: any) => {
    const a: any = (base as any)(options);
    return { ...a, findMany: async (args: any) => {
      const r = await a.findMany(args);
      if (args.model === 'member' && gate.leave) await gate.leave();
      return r;
    } };
  };
  const held = (key: 'role' | 'remove', fn?: (a: any) => Promise<unknown>) => async (args: any) => {
    await gate[key]?.();
    return fn?.(args);
  };
  return betterAuth({
    secret: SECRET,
    baseURL: BASE,
    trustedOrigins: [BASE],
    database: database as never,
    emailAndPassword: { enabled: true },
    ...(guarded ? { hooks: { after: platinumAfter } } : {}),
    plugins: [
      organization({
        organizationHooks: guarded
          ? { ...platinumHooks, beforeUpdateMemberRole: held('role', platinumHooks.beforeUpdateMemberRole),
              beforeRemoveMember: held('remove', platinumHooks.beforeRemoveMember) }
          : { beforeUpdateMemberRole: held('role'), beforeRemoveMember: held('remove') },
      }),
      bearer(),
    ],
  });
}
type Rig = ReturnType<typeof rig>;

/** Signs up a user and seats them in ORG with `role`. Returns their bearer token. */
async function seat(a: Rig, name: string, role: string): Promise<{ token: string; userId: string; memberId: string }> {
  const res = await a.api.signUpEmail({
    body: { email: `${name}@example.com`, password: 'correct-horse-battery-staple', name }, asResponse: true,
  });
  const token = res.headers.get('set-auth-token') ?? '';
  expect(token, 'the bearer plugin hands back a token').not.toBe('');
  const userId = ((await res.json()) as any).user.id;
  const memberId = `mem_${name}`;
  members().push({ id: memberId, organizationId: ORG, userId, role, createdAt: new Date() });
  return { token, userId, memberId };
}

async function call(a: Rig, path: string, body: unknown, token: string) {
  const res = await a.handler(new Request(`${BASE}/api/auth${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const owners = () => members().filter((m) => m.organizationId === ORG && m.role === 'owner').map((m) => m.id).sort();

async function team(guarded: boolean) {
  const a = rig(guarded);
  store.organization.push({ id: ORG, name: 'Acme', slug: 'acme', createdAt: new Date() });
  const ann = await seat(a, 'ann', 'owner');
  const bob = await seat(a, 'bob', 'owner');
  const cat = await seat(a, 'cat', 'admin');
  const dan = await seat(a, 'dan', 'member');
  return { a, ann, bob, cat, dan };
}

beforeEach(() => { gate = {}; invalidations = []; });

describe('two owners at once (forced race)', () => {
  test('remove each other: unguarded both succeed and the org has no owner; guarded one is refused 409 last_owner', async () => {
    for (const guarded of [false, true]) {
      const { a, ann, bob } = await team(guarded);
      gate.remove = barrier(2);
      const results = await Promise.all([
        call(a, '/organization/remove-member', { memberIdOrEmail: bob.memberId, organizationId: ORG }, ann.token),
        call(a, '/organization/remove-member', { memberIdOrEmail: ann.memberId, organizationId: ORG }, bob.token),
      ]);
      gate = {};
      if (!guarded) {
        expect(results.map((r) => r.status)).toEqual([200, 200]);
        expect(owners()).toEqual([]);                                  // the hole
        continue;
      }
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)!.body).toEqual({
        code: 'last_owner', message: "can't remove the last owner — transfer ownership first",
      });
      expect(owners()).toHaveLength(1);
    }
  });

  test('demote each other: unguarded the org ends with no owner; guarded one owner is left', async () => {
    for (const guarded of [false, true]) {
      const { a, ann, bob } = await team(guarded);
      gate.role = barrier(2);
      const results = await Promise.all([
        call(a, '/organization/update-member-role', { memberId: bob.memberId, role: 'member', organizationId: ORG }, ann.token),
        call(a, '/organization/update-member-role', { memberId: ann.memberId, role: 'member', organizationId: ORG }, bob.token),
      ]);
      gate = {};
      if (!guarded) {
        expect(results.map((r) => r.status)).toEqual([200, 200]);
        expect(owners()).toEqual([]);
        continue;
      }
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      // The loser is refused either by the lock (409) or, if the winner's
      // demotion committed before its owner check read, as a non-owner (403).
      const loser = results.find((r) => r.status !== 200)!;
      expect([[409, 'last_owner'], [403, 'owner_required']]).toContainEqual([loser.status, loser.body.code]);
      expect(owners()).toHaveLength(1);
    }
  });

  test('leave together: unguarded both leave; guarded the second is put back and answered 409 last_owner', async () => {
    for (const guarded of [false, true]) {
      const { a, ann, bob } = await team(guarded);
      gate.leave = barrier(2);
      const results = await Promise.all([
        call(a, '/organization/leave', { organizationId: ORG }, ann.token),
        call(a, '/organization/leave', { organizationId: ORG }, bob.token),
      ]);
      gate = {};
      if (!guarded) {
        expect(results.map((r) => r.status)).toEqual([200, 200]);
        expect(owners()).toEqual([]);
        continue;
      }
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)!.body).toEqual({
        code: 'last_owner',
        message: "can't leave as the last owner — transfer ownership or delete the organization first",
      });
      expect(owners()).toHaveLength(1);
      // The restored row is the leaver's own, and other processes are told.
      const back = members().find((m) => m.role === 'owner')!;
      expect([ann.memberId, bob.memberId]).toContain(back.id);
      expect(invalidations).toContain(`member:${ORG}:${back.userId}`);
    }
  });
});

describe('one request at a time: unchanged', () => {
  test('an owner leaves while another owner stays; a member leaves', async () => {
    const { a, ann, bob, dan } = await team(true);
    expect((await call(a, '/organization/leave', { organizationId: ORG }, ann.token)).status).toBe(200);
    expect((await call(a, '/organization/leave', { organizationId: ORG }, dan.token)).status).toBe(200);
    expect(owners()).toEqual([bob.memberId]);
  });

  test('an owner removes another owner, then a member', async () => {
    const { a, ann, bob, dan } = await team(true);
    expect((await call(a, '/organization/remove-member', { memberIdOrEmail: bob.memberId, organizationId: ORG }, ann.token)).status).toBe(200);
    expect((await call(a, '/organization/remove-member', { memberIdOrEmail: dan.memberId, organizationId: ORG }, ann.token)).status).toBe(200);
    expect(members().map((m) => m.id).sort()).toEqual([ann.memberId, 'mem_cat']);
  });

  test('the only owner leaving is still refused by better-auth itself', async () => {
    const { a, ann, bob } = await team(true);
    expect((await call(a, '/organization/remove-member', { memberIdOrEmail: bob.memberId, organizationId: ORG }, ann.token)).status).toBe(200);
    const r = await call(a, '/organization/leave', { organizationId: ORG }, ann.token);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER');
    expect(owners()).toEqual([ann.memberId]);
  });
});

describe('update-member-role is an owner\'s, for a bearer caller too', () => {
  test('an admin promoting a member is refused 403 owner_required; an owner promoting one succeeds', async () => {
    const { a, ann, cat, dan } = await team(true);
    const byAdmin = await call(a, '/organization/update-member-role', { memberId: dan.memberId, role: 'admin', organizationId: ORG }, cat.token);
    expect(byAdmin).toEqual({ status: 403, body: { code: 'owner_required', message: 'owner only' } });
    expect(members().find((m) => m.id === dan.memberId)!.role).toBe('member');
    const byOwner = await call(a, '/organization/update-member-role', { memberId: dan.memberId, role: 'admin', organizationId: ORG }, ann.token);
    expect(byOwner.status).toBe(200);
    expect(members().find((m) => m.id === dan.memberId)!.role).toBe('admin');
  });

  test('an admin demoting another admin is refused (better-auth allowed it)', async () => {
    const { a, cat, dan } = await team(true);
    members().find((m) => m.id === dan.memberId)!.role = 'admin';
    const r = await call(a, '/organization/update-member-role', { memberId: dan.memberId, role: 'member', organizationId: ORG }, cat.token);
    expect(r.status).toBe(403);
    expect(members().find((m) => m.id === dan.memberId)!.role).toBe('admin');
  });
});
