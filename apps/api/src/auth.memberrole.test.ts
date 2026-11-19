// POST /api/auth/organization/update-member-role is an OWNER's call, as
// PATCH /v1/auth/orgs/members/:userId is, and never takes the last owner away.
//
// better-auth gates the route on `member:update`, which its default `admin`
// role holds, so an admin could promote members to admin and demote other
// admins. Its last-owner check is a plain read before a write on another
// connection, so two owners demoting each other at once both passed.
//
// Pinned here through the organization hook as auth/index.ts configures it:
// the acting user comes from better-auth's endpoint context (what the route's
// session middleware resolved), the actor's role from bauth_member, and a
// demotion of an owner is written under the owner row lock. The library
// contract each of those relies on is pinned against the installed source.
// No Postgres: db is stubbed and the owner rows live in memory.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runWithEndpointContext } from '@better-auth/core/context';
import { bauthMember } from './auth/schema';

// The acting user's bauth_member row, as db.select(...).limit(1) returns it.
let actorRows: Array<{ role: string }> = [];
// Owner rows, by member id -> role. lockOwners() reads the owners from here.
let roles = new Map<string, string>();
let transactions = 0;
let updates: Array<{ table: unknown; values: any }> = [];

// Transactions on the same rows are serialized by Postgres (FOR UPDATE). The
// fake serializes every transaction behind one chain, which is that, for one org.
let chain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

mock.module('./db/client', () => {
  const tx = {
    // lockOwners(): SELECT id FROM bauth_member WHERE role = 'owner' FOR UPDATE
    execute: async () => [...roles].filter(([, r]) => r === 'owner').map(([id]) => ({ id })),
    update(table: unknown) {
      return {
        set(values: any) {
          return {
            where: async (cond: any) => {
              updates.push({ table, values });
              // eq(bauthMember.id, <id>): the id is the condition's one Param.
              const id = cond.queryChunks.find((q: any) => q?.constructor?.name === 'Param')?.value;
              roles.set(String(id), values.role);
            },
          };
        },
      };
    },
  };
  return {
    db: {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => actorRows }) }) }),
      execute: async () => [],
      transaction: (fn: any) => serialized(async () => { transactions++; return fn(tx); }),
    },
    sql: {},
    url: '',
  };
});

const { auth } = await import('./auth/index');
const hooks = (auth.options.plugins as any[])
  .find((p) => p?.id === 'organization')?.options?.organizationHooks;

const ORG = 'org_roles';
const member = (id: string, role: string) => ({ id, organizationId: ORG, userId: `usr_${id}`, role });
/** Run the hook as better-auth does: inside the request's endpoint context. */
const asUser = (userId: string | null, fn: () => Promise<unknown>) =>
  runWithEndpointContext({ context: { session: userId ? { user: { id: userId }, session: { userId } } : null } } as any, fn);

async function change(actor: string | null, target: ReturnType<typeof member>, newRole: string) {
  try { await asUser(actor, () => hooks.beforeUpdateMemberRole({ member: target, newRole, user: { id: target.userId }, organization: { id: ORG } })); return null; }
  catch (e: any) { return { status: e.statusCode, code: e.body?.code, message: e.body?.message }; }
}

beforeEach(() => {
  actorRows = [{ role: 'owner' }];
  roles = new Map([['mem_a', 'owner'], ['mem_b', 'owner'], ['mem_c', 'admin'], ['mem_d', 'member']]);
  transactions = 0;
  updates = [];
});

describe('only an owner changes roles', () => {
  test('the hook is wired', () => {
    expect(typeof hooks?.beforeUpdateMemberRole).toBe('function');
  });

  for (const role of ['admin', 'member', 'admin,member']) {
    test(`an acting ${role} is refused with 403 owner_required, and nothing is written`, async () => {
      actorRows = [{ role }];
      // An admin promoting a member to admin is the case better-auth allowed.
      expect(await change('usr_c', member('mem_d', 'member'), 'admin'))
        .toEqual({ status: 403, code: 'owner_required', message: 'owner only' });
      expect(transactions).toBe(0);
      expect(updates).toEqual([]);
    });
  }

  test('an acting user with no membership in the org is refused', async () => {
    actorRows = [];
    expect((await change('usr_x', member('mem_d', 'member'), 'admin'))?.code).toBe('owner_required');
  });

  test('no acting user in the endpoint context fails closed', async () => {
    expect((await change(null, member('mem_d', 'member'), 'admin'))?.code).toBe('owner_required');
    // Outside any endpoint context at all, too.
    let code: string | undefined;
    try { await hooks.beforeUpdateMemberRole({ member: member('mem_d', 'member'), newRole: 'admin', user: {}, organization: { id: ORG } }); }
    catch (e: any) { code = e.body?.code; }
    expect(code).toBe('owner_required');
  });

  test('an owner promotes and demotes non-owners as before: the library writes, no lock is taken', async () => {
    expect(await change('usr_a', member('mem_d', 'member'), 'admin')).toBeNull();
    expect(await change('usr_a', member('mem_c', 'admin'), 'member')).toBeNull();
    expect(await change('usr_a', member('mem_d', 'member'), 'owner')).toBeNull();
    expect(transactions).toBe(0);
    expect(updates).toEqual([]);
  });
});

describe('the last owner is never demoted', () => {
  test('an owner demoting another owner: written under the owner lock', async () => {
    expect(await change('usr_a', member('mem_b', 'owner'), 'admin')).toBeNull();
    expect(transactions).toBe(1);
    expect(updates).toEqual([{ table: bauthMember, values: { role: 'admin' } }]);
  });

  test('demoting the only owner is 409 last_owner with the /v1 message, and nothing is written', async () => {
    roles.set('mem_b', 'admin');
    expect(await change('usr_a', member('mem_a', 'owner'), 'member')).toEqual({
      status: 409, code: 'last_owner', message: "can't demote the last owner — transfer ownership first",
    });
    expect(updates).toEqual([]);
  });

  test('two owners demoting each other at once: one wins, one is refused, one owner is left', async () => {
    const [ab, ba] = await Promise.all([
      (async () => { return asUser('usr_a', () => hooks.beforeUpdateMemberRole({ member: member('mem_b', 'owner'), newRole: 'member', user: {}, organization: { id: ORG } })).then(() => null, (e: any) => e.body?.code); })(),
      (async () => { return asUser('usr_b', () => hooks.beforeUpdateMemberRole({ member: member('mem_a', 'owner'), newRole: 'member', user: {}, organization: { id: ORG } })).then(() => null, (e: any) => e.body?.code); })(),
    ]);
    expect([ab, ba].sort()).toEqual(['last_owner', null].sort());
    expect([...roles].filter(([, r]) => r === 'owner')).toHaveLength(1);
  });
});

describe('the library contract the hook relies on', () => {
  const read = (p: string) => readFileSync(new URL(`../node_modules/${p}`, import.meta.url), 'utf8');

  test('update-member-role calls beforeUpdateMemberRole with { member, newRole } right before its write', () => {
    const src = read('better-auth/dist/plugins/organization/routes/crud-members.mjs');
    const route = src.slice(src.indexOf('"/organization/update-member-role"'));
    const hookAt = route.indexOf('organizationHooks.beforeUpdateMemberRole({');
    expect(hookAt).toBeGreaterThan(-1);
    const call = route.slice(hookAt, hookAt + 200);
    expect(call).toContain('member: toBeUpdatedMember');
    expect(call).toContain('newRole');
    expect(route.indexOf('adapter.updateMember(', hookAt)).toBeGreaterThan(hookAt);
    // The permission it gates on is member:update, which `admin` holds by default.
    expect(route.slice(0, hookAt)).toContain('permissions: { member: ["update"] }');
  });

  test('the handler runs inside the endpoint context, and the session middleware writes into it', () => {
    const dispatch = read('better-auth/dist/api/dispatch.mjs');
    expect(dispatch).toContain('runWithEndpointContext(internalContext, () => withSpan(`handler ${route}`');
    const ctxSrc = read('better-call/dist/context.mjs');
    expect(ctxSrc).toContain('context: "context" in context && context.context ? context.context : {}');
    expect(ctxSrc).toContain('Object.assign(internalContext.context, response.response)');
  });
});
