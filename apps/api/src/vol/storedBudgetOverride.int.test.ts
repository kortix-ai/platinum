// One exact block volume's operator recovery grant, through the existing audited Admin PATCH.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import { adminRoute } from '../api/admin';
import { volumesRoute } from '../api/volumes';
import { db } from '../db/client';
import { volumes } from '../db/schema';
import { K, loadConfig, patchOrgOverride, volLimits } from '../config';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { objectStorageForFile } from '../test/objectStorage';
import { newVolumeId } from './paths';
import { assertStoredBudget } from './service';

objectStorageForFile();
const pg = intPg();
const GIB = 1024 ** 3;
let org = '', other = '';
let target = '', sibling = '', foreign = '', shared = '', deleted = '';
const ids: string[] = [];

function app(role: AuthCtx['role'] = 'admin') {
  const a = new Hono<{ Variables: { auth: AuthCtx } }>();
  a.use('*', async (c, next) => {
    c.set('auth', { role, orgId: org, apiKeyId: null, scopes: ['*'] });
    await next();
  });
  a.route('/internal/admin', adminRoute);
  a.route('/v1/volumes', volumesRoute);
  return a;
}
const grant = (value: unknown, role: AuthCtx['role'] = 'admin') => app(role).request(`/internal/admin/org-overrides/${org}`, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ set: { volStoredBudget: value } }),
});
const reset = () => app().request(`/internal/admin/org-overrides/${org}`, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unset: ['volStoredBudget'] }),
});
const row = async (id: string) => (await db.select().from(volumes).where(eq(volumes.id, id)))[0]!;
const view = async (id: string) => {
  const res = await app().request(`/v1/volumes/${id}`);
  expect(res.status).toBe(200);
  return await res.json() as { limits: { stored_bytes: number }; retention: unknown; size_limit_bytes: number };
};

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); other = await makeOrg(pg);
  await loadConfig();
  await patchOrgOverride(org, { set: { tier: 'pro', volMaxStoredGiB: 20 } }, 'stored-budget-test');
  const make = async (owner: string, fsType = 'block', gone = false) => {
    const id = newVolumeId(); ids.push(id);
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, unique_bytes, swept_at, fs_type, deleted_at)
      VALUES (${id}, ${owner}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${'e'.repeat(64)}, 2, ${5 * GIB}, now(), ${fsType}, ${gone ? new Date() : null})`;
    return id;
  };
  target = await make(org); sibling = await make(org); foreign = await make(other);
  shared = await make(org, 'sharedfs'); deleted = await make(org, 'block', true);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await patchOrgOverride(org, { unset: ['volStoredBudget', 'tier', 'volMaxStoredGiB'] }, 'stored-budget-cleanup');
  await pg`DELETE FROM volumes WHERE id IN ${pg(ids)}`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  await pg.end();
});

dbTest('an audited grant unblocks exactly one over-budget volume, with normal GET readback and reversible reset', async () => {
  const before = await row(target);
  const orgBefore = volLimits(org);
  await expect(assertStoredBudget(before, 1)).rejects.toMatchObject({ status: 403, extra: { scope: 'volume', max: 4 * GIB } });
  const res = await grant({ volumeId: target, bytes: 8 * GIB });
  expect(res.status).toBe(200);
  expect(await view(target)).toMatchObject({ limits: { stored_bytes: 8 * GIB }, retention: null, size_limit_bytes: GIB });
  expect((await view(sibling)).limits.stored_bytes).toBe(4 * GIB);
  expect(await row(target)).toEqual(before);
  expect(volLimits(org)).toEqual(orgBefore);
  await expect(assertStoredBudget(await row(target), 1)).resolves.toBeUndefined();
  await expect(assertStoredBudget(await row(sibling), 1)).rejects.toMatchObject({ extra: { scope: 'volume' } });
  await expect(assertStoredBudget(await row(foreign), 1)).rejects.toMatchObject({ extra: { scope: 'volume' } });
  const [audit] = await pg`SELECT metadata FROM audit_events WHERE org_id = ${org} AND action = 'config.org_override_patch' ORDER BY created_at DESC LIMIT 1`;
  expect(audit!.metadata).toMatchObject({ set_fields: ['volStoredBudget'], vol_stored_budget: { from: null, to: { volumeId: target, bytes: 8 * GIB } } });
  expect((await reset()).status).toBe(200);
  expect((await view(target)).limits.stored_bytes).toBe(4 * GIB);
  expect(await row(target)).toEqual(before);
  await expect(assertStoredBudget(await row(target), 1)).rejects.toMatchObject({ extra: { scope: 'volume' } });
  const [resetAudit] = await pg`SELECT metadata FROM audit_events WHERE org_id = ${org} AND action = 'config.org_override_patch' ORDER BY created_at DESC LIMIT 1`;
  expect(resetAudit!.metadata).toMatchObject({ vol_stored_budget: { from: { volumeId: target, bytes: 8 * GIB }, to: null } });
});

dbTest('org budget and the client never-expire restriction still apply; window retention remains unchanged', async () => {
  expect((await grant({ volumeId: target, bytes: 8 * GIB })).status).toBe(200);
  await patchOrgOverride(org, { set: { volMaxStoredGiB: 1 } }, 'stored-budget-test');
  await expect(assertStoredBudget(await row(target), 1)).rejects.toMatchObject({ extra: { scope: 'org' } });
  await patchOrgOverride(org, { set: { volMaxStoredGiB: 20 } }, 'stored-budget-test');
  const retention = { mode: 'window', days: 30, keep_last: 100 };
  await pg`UPDATE volumes SET retention = ${pg.json(retention)} WHERE id = ${target}`;
  expect(await view(target)).toMatchObject({ limits: { stored_bytes: 8 * GIB }, retention });
  await pg`UPDATE volumes SET retention = ${pg.json({ mode: 'never_expire', max_stored_bytes: 2 * GIB })} WHERE id = ${target}`;
  expect((await view(target)).limits.stored_bytes).toBe(2 * GIB);
  await pg`UPDATE volumes SET retention = NULL WHERE id = ${target}`;
  expect((await reset()).status).toBe(200);
});

dbTest('only admin can grant; malformed, missing, foreign, shared and deleted targets leave config unchanged', async () => {
  const [before] = await pg`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  expect((await grant({ volumeId: target, bytes: 8 * GIB }, 'org')).status).toBe(403);
  for (const value of [null, [], {}, { volumeId: target, bytes: 0 }, { volumeId: target, bytes: GIB - 1 },
    { volumeId: target, bytes: 10 * 1024 * GIB + 1 }, { volumeId: target, bytes: '8589934592' },
    { volumeId: target, bytes: GIB + 0.5 }, { volumeId: target, bytes: 8 * GIB, typo: true },
    ...['*', target.toLowerCase(), newVolumeId(), foreign, shared, deleted].map(volumeId => ({ volumeId, bytes: 8 * GIB }))]) {
    expect((await grant(value)).status).toBe(400);
  }
  const [after] = await pg`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  expect(after!.value).toEqual(before!.value);
});
