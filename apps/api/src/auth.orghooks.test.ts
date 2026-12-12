// The organization plugin's beforeCreate/beforeUpdate hooks must refuse a
// reserved `system` metadata key, so no user-driven org route can claim the
// admin identity that getAdminOrgId() reads (metadata.system='admin').
//
// The highest-risk line in this change is the destructure: better-auth passes
// `{ organization, user }`, and a `{ data }` destructure would be undefined and
// fail OPEN. Two things are pinned here: the hooks as this app configured them,
// and the parameter name in the INSTALLED better-auth source, so a library
// upgrade that renames it reds this test instead of silently opening the guard.
//
// beforeDeleteOrganization is covered here too (unit-level, mocked db.execute):
// it must ALWAYS soft-delete and ALWAYS throw — the only way better-auth's
// crud-org.mjs can be stopped from hard-deleting the org row (financial tables
// are ON DELETE NO ACTION on org_id; a hard delete 23503s once the org has any
// billing row). Real end-to-end behaviour (a tombstone row lands, no raw FK
// error, the org survives, the existing exemption predicates then exclude it)
// is proven against real Postgres in auth.orgdelete.int.test.ts — this file
// only pins the wiring and the thrown-result shape.

import { test, expect, mock, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const AUTH_INDEX_TS = readFileSync(join(import.meta.dir, 'auth/index.ts'), 'utf8');

// No Postgres: constructing the auth instance must not touch the DB.
// db.execute is exercised by beforeDeleteOrganization (the org_tombstones
// upsert) — captured instead of run against a real database.
const executeCalls: unknown[] = [];
mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    execute: async (q: unknown) => { executeCalls.push(q); return []; },
  },
  sql: {},
  url: '',
}));

const { auth } = await import('./auth/index');

const hooks = (auth.options.plugins as any[])
  .find((p) => p?.id === 'organization')?.options?.organizationHooks;

const user = { id: 'user_1', email: 'x@example.com' } as any;

describe('organizationHooks reject the reserved system metadata key', () => {
  test('the hooks are actually wired up', () => {
    expect(typeof hooks?.beforeCreateOrganization).toBe('function');
    expect(typeof hooks?.beforeUpdateOrganization).toBe('function');
  });

  test('create with metadata.system is a 400', async () => {
    let status: any = null, message = '';
    try {
      await hooks.beforeCreateOrganization({ organization: { name: 'evil', slug: 'evil', metadata: { system: 'admin' } }, user });
    } catch (e: any) { status = e.statusCode; message = e.body?.message ?? ''; }
    expect(status).toBe(400);
    expect(message).toContain('system');
  });

  test('create with metadata as a JSON STRING is a 400 too', async () => {
    // better-auth 1.6.11 types metadata as record | string.
    let status: any = null;
    try {
      await hooks.beforeCreateOrganization({ organization: { name: 'evil', metadata: '{"system":"admin"}' }, user });
    } catch (e: any) { status = e.statusCode; }
    expect(status).toBe(400);
  });

  test('update with metadata.system is a 400 (this is what proves the param name)', async () => {
    let status: any = null;
    try {
      await hooks.beforeUpdateOrganization({ organization: { metadata: { system: 'anything' } }, user, member: {} as any });
    } catch (e: any) { status = e.statusCode; }
    expect(status).toBe(400);
  });

  test('ordinary metadata and metadata-less payloads pass through', async () => {
    await hooks.beforeCreateOrganization({ organization: { name: 'acme', slug: 'acme', metadata: { plan: 'pro' } }, user });
    await hooks.beforeCreateOrganization({ organization: { name: 'acme', slug: 'acme' }, user });
    await hooks.beforeUpdateOrganization({ organization: { logo: 'https://example.com/l.png' }, user, member: {} as any });
    await hooks.beforeUpdateOrganization({ organization: { metadata: 'not json at all' }, user, member: {} as any });
  });

  test('the hooks return undefined — never { data }', async () => {
    // crud-org.mjs merges `{...ctx.body, ...response.data}` when a hook returns
    // data, re-adding userId / keepCurrentActiveOrganization that the route
    // deliberately stripped before the insert.
    expect(await hooks.beforeCreateOrganization({ organization: { name: 'acme' }, user })).toBeUndefined();
    expect(await hooks.beforeUpdateOrganization({ organization: { name: 'acme' }, user, member: {} as any })).toBeUndefined();
  });

  test('the installed better-auth still passes the payload as `organization`', () => {
    const src = readFileSync(
      new URL('../node_modules/better-auth/dist/plugins/organization/routes/crud-org.mjs', import.meta.url),
      'utf8',
    );
    for (const hook of ['beforeCreateOrganization', 'beforeUpdateOrganization', 'beforeDeleteOrganization']) {
      const at = src.indexOf(`organizationHooks.${hook}({`);
      expect(at).toBeGreaterThan(-1);
      expect(src.slice(at, at + 200)).toContain('organization:');
    }
    // beforeDeleteOrganization specifically: confirm it runs BEFORE
    // adapter.deleteOrganization and has no `{ data }` merge afterward like
    // create/update do — that asymmetry is WHY this hook can only cancel the
    // delete by throwing (see beforeDeleteOrganization in auth/index.ts).
    const deleteAt = src.indexOf('const deleteOrganization = ');
    expect(deleteAt).toBeGreaterThan(-1);
    const deleteFnSrc = src.slice(deleteAt, deleteAt + 2200);
    const hookAt = deleteFnSrc.indexOf('beforeDeleteOrganization');
    const adapterAt = deleteFnSrc.indexOf('adapter.deleteOrganization(organizationId)');
    expect(hookAt).toBeGreaterThan(-1);
    expect(adapterAt).toBeGreaterThan(hookAt);
  });
});

// /organization/create and /organization/update stored name, slug, logo and
// metadata of any size up to the 1 MiB /api/auth body cap. The caps: name 80
// (POST /v1/auth/orgs and the dashboard rename field), slug 80, logo 2048 (no
// client sets one), metadata 4 KiB as JSON. Prod: name 36, no logo, 62 B.
describe('organizationHooks cap the org fields', () => {
  const { ORG_FIELD_CAPS: C } = require('./auth/index');
  const refusal = async (hook: 'beforeCreateOrganization' | 'beforeUpdateOrganization', organization: any) => {
    try { await hooks[hook]({ organization, user, member: { organizationId: 'org_x' } }); return null; }
    catch (e: any) { return { status: e.statusCode, message: String(e.body?.message ?? '') }; }
  };

  for (const hook of ['beforeCreateOrganization', 'beforeUpdateOrganization'] as const) {
    test(`${hook}: each over-cap field is a 400 naming it`, async () => {
      for (const [field, organization] of [
        ['name', { name: 'n'.repeat(C.name + 1), slug: 'acme' }],
        ['slug', { name: 'acme', slug: 's'.repeat(C.slug + 1) }],
        ['logo', { logo: 'https://example.com/' + 'l'.repeat(C.logo) }],
        ['metadata', { metadata: { blob: 'm'.repeat(C.metadataBytes) } }],
        ['metadata', { metadata: JSON.stringify({ blob: 'm'.repeat(C.metadataBytes) }) }],
      ] as const) {
        const r = await refusal(hook, organization);
        expect(r?.status, `${hook} ${field}`).toBe(400);
        expect(r!.message).toContain(field);
      }
    });

    test(`${hook}: at the caps, and what the dashboard sends, pass`, async () => {
      expect(await refusal(hook, {
        name: 'n'.repeat(C.name), slug: 's'.repeat(C.slug),
        logo: 'https://example.com/' + 'l'.repeat(C.logo - 20),
        metadata: { plan: 'pro', note: 'x'.repeat(3000) },
      })).toBeNull();
      expect(await refusal(hook, { name: 'Renamed org' })).toBeNull();
      expect(await refusal(hook, { logo: null, metadata: null })).toBeNull();
    });
  }

  test('a multi-byte metadata value is measured in bytes', async () => {
    const r = await refusal('beforeUpdateOrganization', { metadata: { note: 'é'.repeat(C.metadataBytes / 2 + 10) } });
    expect(r?.status).toBe(400);
  });
});

describe('beforeDeleteOrganization always soft-deletes and blocks the hard row delete', () => {
  test('the hook is wired up', () => {
    expect(typeof hooks?.beforeDeleteOrganization).toBe('function');
  });

  test('writes exactly one org_tombstones upsert, then throws a 200 "archived" result — never a { data } return', async () => {
    executeCalls.length = 0;
    const organization = { id: 'org_del_1', name: 'Doomed Org' };
    let caught: any = null;
    let result: unknown;
    try {
      result = await hooks.beforeDeleteOrganization({ organization, user });
    } catch (e: any) {
      caught = e;
    }
    // A truthy return here would be pointless: crud-org.mjs never reads a
    // return value from this hook (see the previous test) — only a throw can
    // stop the underlying row delete. Confirm this hook always throws, so it
    // can never accidentally fall through to a hard DELETE.
    expect(result).toBeUndefined();
    expect(caught).not.toBeNull();
    expect(caught.statusCode).toBe(200);       // APIError('OK', …) — success, not a caller error
    expect(caught.body.archived).toBe(true);
    expect(caught.body.deleted).toBe(false);
    expect(caught.body.organizationId).toBe('org_del_1');
    // Three writes: the tombstone upsert, then the org's browser credentials (sealed logins to other
    // sites) erased and detached from its browsers (browsers/credentials.ts; #4077).
    expect(executeCalls.length).toBe(3);
  });

  test('the tombstone is written first; the org\'s browser credentials are erased after it', () => {
    const fnAt = AUTH_INDEX_TS.indexOf('async function softDeleteOrganization(');
    const fnSrc = AUTH_INDEX_TS.slice(fnAt, AUTH_INDEX_TS.indexOf('invalidateOrgTombstone(organization.id)', fnAt));
    const tomb = fnSrc.indexOf('INSERT INTO org_tombstones');
    const erase = fnSrc.indexOf('DELETE FROM browser_credentials WHERE org_id = ${organization.id}');
    const detach = fnSrc.indexOf('UPDATE browsers SET credential_ids = NULL WHERE org_id = ${organization.id}');
    expect(tomb).toBeGreaterThan(-1);
    expect(erase).toBeGreaterThan(tomb);
    expect(detach).toBeGreaterThan(erase);
  });

  test('the write targets org_tombstones and is an upsert keyed on org_id (safe to call twice)', () => {
    // Introspecting the captured drizzle SQL object is brittle across
    // versions; assert against the SOURCE instead (same technique
    // api/admin.billing.test.ts uses for its raw-SQL fragments).
    const fnAt = AUTH_INDEX_TS.indexOf('async function softDeleteOrganization(');
    expect(fnAt).toBeGreaterThan(-1);
    const fnSrc = AUTH_INDEX_TS.slice(fnAt, fnAt + 1200);
    expect(fnSrc).toContain('INSERT INTO org_tombstones');
    expect(fnSrc).toContain('ON CONFLICT (org_id) DO UPDATE SET');
    expect(fnSrc).toContain('org_id, name, email, deleted_at, deleted_by, reason');
  });

  test('a real /organization/delete refusal (bad auth, unknown org, …) must still read as `denied`, not `archived`', () => {
    // The audit tap's '/organization/delete' case (auth/index.ts) tells a
    // genuine denial apart from our own soft-delete result by statusCode ===
    // 200 AND body.archived === true — pin that an ordinary error (401/403/
    // 400/404, never status 200) can never be mistaken for an archive.
    const caseAt = AUTH_INDEX_TS.indexOf("case '/organization/delete':");
    expect(caseAt).toBeGreaterThan(-1);
    const caseSrc = AUTH_INDEX_TS.slice(caseAt, caseAt + 1500);
    expect(caseSrc).toContain("returned?.statusCode === 200");
    expect(caseSrc).toContain('returned?.body?.archived === true');
  });
});
