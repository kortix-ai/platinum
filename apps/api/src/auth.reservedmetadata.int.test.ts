// Reserved organization-metadata keys, driven through the REAL better-auth
// handler against a REAL Postgres (same harness as auth.orgdelete.int.test.ts).
//
// The platform reads three bauth_organization.metadata keys WITH AUTHORITY:
//   system     — 'admin' names the platform's own admin org (getAdminOrgId)
//   internal   — 'true' exempts the org from the credit gate, the negative-
//                balance reaper and request metering (billingGate.ts et al.)
//   gpuEnabled — admits gpus>0 on sandbox create (api/sandboxes.ts)
// Only `system` used to be refused on /organization/create and /update, so a
// tenant could write `internal` / `gpuEnabled` itself. The one thing standing in
// the way was incidental: better-auth JSON.stringifies metadata and drizzle's
// jsonb column stringifies it again, so metadata->>'internal' read NULL. A
// better-auth or drizzle upgrade that stops double-encoding would have turned
// that into a free, unmetered org.
//
// Both hooks are covered (beforeCreateOrganization, beforeUpdateOrganization),
// and so is the regression the guard must not cause: an org that ALREADY
// carries one of these keys — tenant-set (inert, double-encoded) or legitimately
// tagged by SQL — must still be renamable, because better-auth hands the update
// hook only the request payload, and a rename's payload has no metadata.
//
// Run: `bun test src/auth.reservedmetadata.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { lateServer } from './test/lateServer';
import { cleanupOrg } from './test/factories';

const pg = intPg(2);
const email = `reserved-md-${crypto.randomUUID()}@example.com`;
const password = 'correct horse battery staple';

let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let userId = '';
let cookie = '';
let personalOrg = '';
const extraOrgs: string[] = [];

function cookieHeader(headers: Headers): string {
  const values = typeof (headers as any).getSetCookie === 'function'
    ? (headers as any).getSetCookie() as string[]
    : [headers.get('set-cookie') ?? ''];
  return values.filter(Boolean).map((value) => value.split(';', 1)[0]).join('; ');
}

async function request(path: string, body: unknown) {
  return fetch(`${base}/api/auth${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: base, 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
}

// What the platform's own readers see — the exact expression billingGate.ts,
// sandboxProxy.ts and api/sandboxes.ts use.
async function authoritative(orgId: string) {
  const [r] = await pg`
    SELECT metadata->>'internal' AS internal, metadata->>'gpuEnabled' AS gpu, metadata->>'system' AS system,
           jsonb_typeof(metadata) AS kind, metadata::text AS raw, name
      FROM bauth_organization WHERE id = ${orgId}`;
  return r;
}

// A second org the test user owns, tagged the way production tags orgs: a
// direct SQL write (POST /internal/admin/orgs/:id/internal does a jsonb merge).
async function sqlTaggedOrg(metadata: Record<string, unknown> | string): Promise<string> {
  const id = `org_reservedmd_${process.pid}_${extraOrgs.length}_${Date.now().toString(36)}`;
  await pg`INSERT INTO bauth_organization (id, name, slug, created_at, metadata)
           VALUES (${id}, 'tagged', ${id}, now(), ${pg.json(metadata as any)})`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
           VALUES (${'mem_' + id}, ${id}, ${userId}, 'owner', now())`;
  extraOrgs.push(id);
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  const late = lateServer();
  const port = late.port;
  base = `http://127.0.0.1:${port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'metadata_integration_secret_that_is_long_enough_123456789';
  process.env.PT_SIGNUP_MODE = 'open';
  const { auth } = await import('./auth/index');
  server = late.serve((req) => auth.handler(req));

  const signup = await fetch(`${base}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, name: 'Reserved Metadata' }),
  });
  if (signup.status !== 200) throw new Error(`signup failed: ${signup.status} ${await signup.text()}`);
  cookie = cookieHeader(signup.headers);
  const [u] = await pg`SELECT id FROM bauth_user WHERE email = ${email}`;
  userId = u.id;
  const [m] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${userId} LIMIT 1`;
  personalOrg = m.organization_id;
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    const created = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${userId}`;
    const all = [...new Set([personalOrg, ...extraOrgs, ...created.map((r: any) => r.organization_id)])].filter(Boolean);
    if (all.length) await pg`DELETE FROM audit_events WHERE org_id IN ${pg(all)}`;
    for (const org of all) await cleanupOrg(pg, org);
    await pg`DELETE FROM bauth_session WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_account WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_user WHERE id = ${userId}`;
  }
  await pg.end();
});

describe('beforeCreateOrganization refuses every authoritative metadata key', () => {
  for (const [key, value] of [['internal', 'true'], ['internal', true], ['gpuEnabled', true], ['system', 'admin'], ['postpaid', true]] as const) {
    dbTest(`create with metadata.${key}=${JSON.stringify(value)} → 400, no org row`, async () => {
      const slug = `rsv-${key.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}`;
      const res = await request('/organization/create', { name: 'squat', slug, metadata: { [key]: value } });
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).message).toContain(`"${key}" is reserved`);
      const rows = await pg`SELECT id FROM bauth_organization WHERE slug = ${slug}`;
      expect(rows.length).toBe(0);
    });
  }

  dbTest('create with ordinary metadata still works (the guard is a denylist, not a lockout)', async () => {
    const slug = `rsv-plain-${crypto.randomUUID().slice(0, 8)}`;
    const res = await request('/organization/create', { name: 'plain', slug, metadata: { team: 'growth' } });
    expect(res.status).toBe(200);
    const id = ((await res.json()) as any).id as string;
    extraOrgs.push(id);
    expect((await authoritative(id)).internal).toBeNull();
  });
});

describe('beforeUpdateOrganization refuses setting an authoritative key', () => {
  for (const [key, value] of [['internal', 'true'], ['gpuEnabled', true], ['system', 'admin'], ['postpaid', 'true']] as const) {
    dbTest(`update with metadata.${key} → 400, stored metadata untouched`, async () => {
      const before = await authoritative(personalOrg);
      const res = await request('/organization/update', { organizationId: personalOrg, data: { metadata: { [key]: value } } });
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).message).toContain(`"${key}" is reserved`);
      const after = await authoritative(personalOrg);
      expect(after.raw).toBe(before.raw);
      expect(after.internal).toBeNull();
      expect(after.gpu).toBeNull();
    });
  }

  dbTest('a reserved key riding along with a rename refuses the whole update', async () => {
    const res = await request('/organization/update', {
      organizationId: personalOrg, data: { name: 'renamed-with-squat', metadata: { team: 'x', internal: 'true' } },
    });
    expect(res.status).toBe(400);
    expect((await authoritative(personalOrg)).name).not.toBe('renamed-with-squat');
  });

  dbTest('update with ordinary metadata still works', async () => {
    const id = await sqlTaggedOrg({ team: 'a' });
    const res = await request('/organization/update', { organizationId: id, data: { metadata: { team: 'b' } } });
    expect(res.status).toBe(200);
  });
});

describe("the platform's answers outlive the owner's metadata edits", () => {
  const ROUTE = { gpuEnabled: 'gpu-enabled', internal: 'internal', postpaid: 'postpaid' } as const;
  /** An admin's answer, stored through the route. */
  const answer = async (id: string, key: keyof typeof ROUTE, enabled: boolean) => {
    const { adminRoute } = await import('./api/admin');
    const app = new Hono<{ Variables: { auth: any } }>();
    app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_admin' }); await next(); });
    app.route('/a', adminRoute);
    const res = await app.request(`/a/orgs/${id}/${ROUTE[key]}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) });
    expect([res.status, await res.json()]).toEqual([200, { ok: true, org: { id, name: 'tagged', [key]: enabled } }]);
  };
  const stored = async (id: string) => {
    const [r] = await pg`SELECT jsonb_typeof(metadata) AS kind, metadata::text AS raw FROM bauth_organization WHERE id = ${id}`;
    return r.kind === 'object' ? JSON.parse(r.raw) : r.kind;
  };
  /** Every edit an owner can make to it, one after the other. */
  const ownerEdits = async (id: string, kept: Record<string, unknown>) => {
    for (const metadata of [{ team: 'b' }, {}]) {
      const res = await request('/organization/update', { organizationId: id, data: { metadata } });
      expect(res.status).toBe(200);
      expect(await stored(id)).toEqual({ ...metadata, ...kept });
    }
  };

  for (const key of ['gpuEnabled', 'internal', 'postpaid'] as const) {
    for (const enabled of [true, false]) {
      dbTest(`${key}: ${enabled} set on an object`, async () => {
        const id = await sqlTaggedOrg({ team: 'a' });
        await answer(id, key, enabled);
        await ownerEdits(id, { [key]: enabled });
      });
    }
    dbTest(`${key} set over what an owner wrote (a jsonb string): their own keys stay, one posing as the platform's does not`, async () => {
      const id = await sqlTaggedOrg(JSON.stringify({ team: 'a', gpuEnabled: true, internal: 'true', postpaid: true, system: 'admin' }));
      await answer(id, key, false);
      expect(await stored(id)).toEqual({ team: 'a', [key]: false });
      await ownerEdits(id, { [key]: false });
    });
  }

  dbTest('system, which only SQL sets, and all four at once', async () => {
    const all = { system: 'not-the-admin-org', internal: true, gpuEnabled: false, postpaid: true };
    for (const kept of [{ system: 'not-the-admin-org' }, all]) await ownerEdits(await sqlTaggedOrg({ team: 'a', ...kept }), kept);
  });

  dbTest("an owner's gpuEnabled shows as access nowhere, an admin's does", async () => {
    const id = await sqlTaggedOrg(JSON.stringify({ gpuEnabled: true }));
    const { authRoute } = await import('./api/auth');
    const app = new Hono<{ Variables: { auth: any } }>();
    app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: id, apiKeyId: null }); await next(); });
    app.route('/v1/auth', authRoute);
    const shown = async () => ((await (await app.request('/v1/auth/me')).json()) as any).features.gpuEnabled;
    expect(await shown()).toBe(false);
    await answer(id, 'gpuEnabled', true);
    expect(await shown()).toBe(true);
  });

  dbTest('an org with none is stored as before: a jsonb string, in which no key counts', async () => {
    const id = await sqlTaggedOrg({ team: 'a' });
    expect((await request('/organization/update', { organizationId: id, data: { metadata: { team: 'b' } } })).status).toBe(200);
    expect(await stored(id)).toBe('string');
  });
});

describe('no regression for orgs that already carry a reserved key', () => {
  dbTest('a tenant-set (double-encoded, inert) internal key does not block a rename', async () => {
    // The shape better-auth wrote before this guard: a jsonb STRING holding JSON.
    const id = await sqlTaggedOrg(JSON.stringify({ internal: 'true', team: 'x' }));
    expect((await authoritative(id)).kind).toBe('string');
    const res = await request('/organization/update', { organizationId: id, data: { name: 'renamed-legacy' } });
    expect(res.status).toBe(200);
    const after = await authoritative(id);
    expect(after.name).toBe('renamed-legacy');
    expect(after.internal).toBeNull();               // still inert
  });

  dbTest('a SQL-tagged internal + gpuEnabled org can be renamed, and keeps both flags', async () => {
    // The production tagging path (admin.ts /orgs/:id/internal + /gpu-enabled).
    const id = await sqlTaggedOrg({ internal: true, gpuEnabled: true });
    const res = await request('/organization/update', { organizationId: id, data: { name: 'renamed-internal' } });
    expect(res.status).toBe(200);
    const after = await authoritative(id);
    expect(after.name).toBe('renamed-internal');
    expect(after.internal).toBe('true');
    expect(after.gpu).toBe('true');
  });

  dbTest('SQL tagging keeps working: the admin jsonb merge is not routed through the hooks', async () => {
    const id = await sqlTaggedOrg({ team: 'q' });
    await pg`UPDATE bauth_organization
                SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('internal', true)
              WHERE id = ${id}`;
    expect((await authoritative(id)).internal).toBe('true');
  });
});
