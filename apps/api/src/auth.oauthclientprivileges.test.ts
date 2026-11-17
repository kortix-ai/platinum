// An org-owned OAuth client is updated, rotated or deleted only by an owner or
// admin of its org (clientPrivileges, auth/oauthClientPrivileges.ts).
//
// Without the hook the provider's only rule was "the session's active org is
// the client's reference_id", which every MEMBER of the org meets. Driven end
// to end through a REAL better-auth instance with @better-auth/oauth-provider
// (memory store, bearer requests), guarded with Platinum's hook and unguarded,
// so the test shows the hole and the fix. The drizzle `db` the hook reads is
// faked over the same memory store. The hook as auth/index.ts wires it, and
// the provider contract it relies on, are pinned too.

import { describe, expect, mock, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { bearer, jwt, organization } from 'better-auth/plugins';
import { oauthProvider } from '@better-auth/oauth-provider';

let store: Record<string, any[]> = {};
let reads = 0;
const flat = (x: any, out: any[] = []): any[] => {
  if (x && Array.isArray(x.queryChunks)) { for (const c of x.queryChunks) flat(c, out); return out; }
  out.push(x);
  return out;
};
mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    // The hook's one query: the client, LEFT JOIN the caller's membership in
    // its org. Parameters in order: the caller's user id, the client id.
    execute: async (q: any) => {
      reads++;
      const [userId, clientId] = flat(q).filter((c) => c?.constructor?.name !== 'StringChunk');
      const c = (store.oauthClient ?? []).find((r) => r.clientId === clientId);
      if (!c) return [];
      const m = (store.member ?? []).find((r) => r.organizationId === c.referenceId && r.userId === userId);
      return [{ user_id: c.userId ?? null, reference_id: c.referenceId ?? null, role: m?.role ?? null }];
    },
  },
  sql: {},
  url: '',
}));

const { oauthClientPrivileges } = await import('./auth/oauthClientPrivileges');
const { auth: platinum } = await import('./auth/index');

const SECRET = 'not-a-credential-'.repeat(3).padEnd(48, '0');
const BASE = 'http://localhost:3163';
const ORG = 'org_oauthpriv';

function rig(guarded: boolean) {
  store = {
    user: [], session: [], account: [], verification: [], organization: [], member: [], invitation: [], jwks: [],
    oauthClient: [], oauthRefreshToken: [], oauthAccessToken: [], oauthConsent: [],
    oauthResource: [], oauthClientResource: [], oauthClientAssertion: [],
  };
  return betterAuth({
    secret: SECRET,
    baseURL: BASE,
    trustedOrigins: [BASE],
    database: memoryAdapter(store as never),
    emailAndPassword: { enabled: true },
    plugins: [
      // For the session's activeOrganizationId field, which clientReference reads.
      organization(),
      jwt(),
      oauthProvider({
        loginPage: `${BASE}/login`,
        consentPage: `${BASE}/consent`,
        // Platinum's clientReference resolves the session's org the same way.
        clientReference: ({ session }) => (session as any)?.activeOrganizationId ?? undefined,
        ...(guarded ? { clientPrivileges: oauthClientPrivileges } : {}),
      }),
      bearer(),
    ],
  });
}
type Rig = ReturnType<typeof rig>;

/** A user, their bearer token, optionally seated in ORG (and active there). */
async function person(a: Rig, name: string, role?: string) {
  const res = await a.api.signUpEmail({
    body: { email: `${name}@example.com`, password: 'correct-horse-battery-staple', name }, asResponse: true,
  });
  const token = res.headers.get('set-auth-token') ?? '';
  const userId = ((await res.json()) as any).user.id;
  if (role) {
    store.member.push({ id: `mem_${name}`, organizationId: ORG, userId, role, createdAt: new Date() });
    for (const s of store.session) if (s.userId === userId) s.activeOrganizationId = ORG;
  }
  return { token, userId };
}
async function call(a: Rig, path: string, body: unknown, token: string) {
  const res = await a.handler(new Request(`${BASE}/api/auth${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
async function newClient(a: Rig, token: string): Promise<string> {
  const r = await call(a, '/oauth2/create-client', {
    redirect_uris: ['https://app.example.com/callback'], client_name: 'team app',
    token_endpoint_auth_method: 'client_secret_basic',
  }, token);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.client_id;
}
const exists = (clientId: string) => store.oauthClient.some((c) => c.clientId === clientId);

describe('an org-owned client is its owners\' and admins\', not every member\'s', () => {
  test('unguarded (the hole): a member deletes the team\'s client', async () => {
    const a = rig(false);
    const owner = await person(a, 'owner', 'owner');
    const member = await person(a, 'member', 'member');
    const id = await newClient(a, owner.token);
    expect(store.oauthClient.find((c) => c.clientId === id)?.referenceId).toBe(ORG);
    expect((await call(a, '/oauth2/delete-client', { client_id: id }, member.token)).status).toBe(200);
    expect(exists(id)).toBe(false);
  });

  test('guarded: a member is refused 403 on update, rotate-secret and delete; the client is untouched', async () => {
    const a = rig(true);
    const owner = await person(a, 'owner', 'owner');
    const member = await person(a, 'member', 'member');
    const id = await newClient(a, owner.token);
    const before = JSON.stringify(store.oauthClient.find((c) => c.clientId === id));
    for (const [path, body] of [
      ['/oauth2/update-client', { client_id: id, update: { redirect_uris: ['https://evil.example.com/cb'] } }],
      ['/oauth2/client/rotate-secret', { client_id: id }],
      ['/oauth2/delete-client', { client_id: id }],
    ] as const) {
      const r = await call(a, path, body, member.token);
      expect(r.status, path).toBe(403);
      expect(r.body.code, path).toBe('owner_or_admin_required');
    }
    expect(JSON.stringify(store.oauthClient.find((c) => c.clientId === id))).toBe(before);
  });

  test('guarded: an outsider is refused too', async () => {
    const a = rig(true);
    const owner = await person(a, 'owner', 'owner');
    const outsider = await person(a, 'outsider');
    // Active in ORG without a membership row: what a removed member's stale
    // session looks like.
    for (const s of store.session) if (s.userId === outsider.userId) s.activeOrganizationId = ORG;
    const id = await newClient(a, owner.token);
    expect((await call(a, '/oauth2/delete-client', { client_id: id }, outsider.token)).status).toBe(403);
    expect(exists(id)).toBe(true);
  });

  test('guarded: an admin updates and rotates, an owner deletes; members still read and list', async () => {
    const a = rig(true);
    const owner = await person(a, 'owner', 'owner');
    const admin = await person(a, 'admin', 'admin');
    const member = await person(a, 'member', 'member');
    const id = await newClient(a, owner.token);
    const upd = await call(a, '/oauth2/update-client', { client_id: id, update: { client_name: 'renamed' } }, admin.token);
    expect(upd.status).toBe(200);
    expect(upd.body.client_name).toBe('renamed');
    expect((await call(a, '/oauth2/client/rotate-secret', { client_id: id }, admin.token)).status).toBe(200);
    // Reads and creates are as before for any member.
    const get = await a.handler(new Request(`${BASE}/api/auth/oauth2/get-client?client_id=${id}`, {
      headers: { authorization: `Bearer ${member.token}` },
    }));
    expect(get.status).toBe(200);
    await newClient(a, member.token);
    expect((await call(a, '/oauth2/delete-client', { client_id: id }, owner.token)).status).toBe(200);
    expect(exists(id)).toBe(false);
  });

  test('guarded: a user-owned client (no org) stays its user\'s', async () => {
    const a = rig(true);
    const solo = await person(a, 'solo');
    const other = await person(a, 'other');
    const id = await newClient(a, solo.token);
    const c = store.oauthClient.find((r) => r.clientId === id);
    expect(c?.userId).toBe(solo.userId);
    expect(c?.referenceId ?? null).toBeNull();
    expect((await call(a, '/oauth2/delete-client', { client_id: id }, other.token)).status).toBe(401);  // the provider's own rule
    expect((await call(a, '/oauth2/delete-client', { client_id: id }, solo.token)).status).toBe(200);
  });
});

describe('the hook itself', () => {
  test('auth/index.ts wires it into the provider', () => {
    const provider = (platinum.options.plugins as any[]).find((p) => p?.id === 'oauth-provider');
    expect(provider.options.clientPrivileges).toBe(oauthClientPrivileges);
  });

  test('create, read and list are allowed without a lookup; client-credentials scopes stay refused', async () => {
    reads = 0;
    for (const action of ['create', 'read', 'list'] as const) {
      expect(await oauthClientPrivileges({ action, user: { id: 'u' }, clientId: 'c' })).toBe(true);
    }
    expect(await oauthClientPrivileges({ action: 'configure-client-credentials-scopes', user: { id: 'u' } })).toBe(false);
    expect(reads).toBe(0);
  });

  test('a change with no user is refused; an unknown client is left to the provider\'s 404', async () => {
    store = { oauthClient: [], member: [] };
    expect(await oauthClientPrivileges({ action: 'delete', clientId: 'nope' })).toBe(false);
    expect(await oauthClientPrivileges({ action: 'delete', user: { id: 'u' }, clientId: 'nope' })).toBe(true);
  });
});

describe('the provider contract the hook relies on', () => {
  const dir = new URL('../node_modules/@better-auth/oauth-provider/dist/', import.meta.url);
  const src = readdirSync(dir).filter((f) => f.endsWith('.mjs')).map((f) => readFileSync(new URL(f, dir), 'utf8'))
    .find((s) => s.includes('async function assertClientPrivileges('))!;

  test('update, rotate and delete ask the hook with the request\'s client_id', () => {
    for (const action of ['update', 'rotate', 'delete']) {
      expect(src).toContain(`assertClientPrivileges(ctx, session, opts, "${action}", ctx.body.client_id)`);
    }
  });

  test('a hook that returns false is a 401, a throw passes through, and no hook refuses client-credentials scopes', () => {
    const fn = src.slice(src.indexOf('async function assertClientPrivileges('));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toContain('if (action === "configure-client-credentials-scopes" && !opts.clientPrivileges) throw new APIError("UNAUTHORIZED")');
    expect(body).toContain('clientId\n\t})) throw new APIError("UNAUTHORIZED")');
  });
});
