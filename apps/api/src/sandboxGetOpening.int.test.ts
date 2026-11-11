import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import * as opening from './sandboxGetOpening';
import { authenticate } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { sha256Hex, b32 } from './crypto';
import { __clearAuthCacheForTests } from './authCache';
import { _resetOrgTombstoneCache } from './orgTombstone';

const pg = intPg();
let org = '', other = '', host = '', tpl = '', id = '', foreign = '', token = '', hostToken = '';
const req = (sandbox = id) => new Request(`http://local/v1/sandboxes/${sandbox}`);
async function key(scopes: string[], hostId?: string) {
  const pub = b32(8).toLowerCase(), value = `pt_live_${pub}_${b32(32).toLowerCase()}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, host_id)
    VALUES (${`key_get_${pub}`}, ${org}, ${`pt_live_${pub}`}, ${await sha256Hex(value)}, ${pg.json(scopes)}, 'get opening test', ${hostId ?? null})`;
  return value;
}
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); other = await makeOrg(pg); host = await makeHost(pg); tpl = await makeTemplate(pg);
  id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state: 'stopped' });
  foreign = await makeSandbox(pg, { orgId: other, hostId: host, templateId: tpl }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET env_vars = ${pg.json({ SECRET: 'not-for-get' })} WHERE id = ${id}`;
  token = await key(['*']); hostToken = await key(['host:*'], host);
});
afterAll(async () => {
  __clearAuthCacheForTests(); _resetOrgTombstoneCache();
  if (DB_READY) {
    await pg`DELETE FROM api_keys WHERE org_id = ${org}`;
    await pg`DELETE FROM org_tombstones WHERE org_id = ${org}`;
    await pg`DELETE FROM sandboxes WHERE id IN (${id}, ${foreign})`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`; await pg`DELETE FROM hosts WHERE id = ${host}`;
    await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  }
  await pg.end();
});
dbTest('org-scoped reader maps dates and excludes env values, including foreign/missing rows', async () => {
  const row = await opening.readSandboxGetOpening(org, id);
  expect(row?.id).toBe(id); expect(row?.createdAt).toBeInstanceOf(Date);
  expect(row && 'envVars' in row).toBe(false); expect(JSON.stringify(row)).not.toContain('not-for-get');
  expect(await opening.readSandboxGetOpening(other, id)).toBeUndefined();
  expect(await opening.readSandboxGetOpening(org, 'sbx_missing_get')).toBeUndefined();
});
dbTest('validated org key starts GET opening, invalid and machine credentials do not', async () => {
  const r = req(); expect((await authenticate(token, 'user', false, r))?.orgId).toBe(org);
  // Discriminating regression: base authentication never dispatches a GET row.
  expect((await opening.consumeSandboxGetOpening(r, org, id))?.row?.id).toBe(id);
  const bad = req(); expect(await authenticate(token + 'bad', 'user', false, bad)).toBeNull();
  expect(await opening.consumeSandboxGetOpening(bad, org, id)).toBeUndefined();
  const machine = req(); expect((await authenticate(hostToken, 'internal', false, machine))?.role).toBe('host');
  expect(await opening.consumeSandboxGetOpening(machine, org, id)).toBeUndefined();
});
dbTest('GET handler consumes authorized row without a duplicate read and retains org/deleted gates', async () => {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { role: 'org', orgId: org, apiKeyId: null } as never);
    opening.prefetchSandboxGetOpening(c.req.raw, org); await next();
  });
  app.route('/v1/sandboxes', sandboxesRoute);
  const consume = spyOn(opening, 'consumeSandboxGetOpening');
  try {
    const response = await app.request(`/v1/sandboxes/${id}`);
    expect(response.status).toBe(200); expect(consume).toHaveBeenCalledTimes(1);
    const body = await response.json() as any;
    expect(body.id).toBe(id); expect(body.envVars).toBeUndefined(); expect(body.env_var_keys).toEqual(['SECRET']);
    expect((await app.request(`/v1/sandboxes/${foreign}`)).status).toBe(404);
    await pg`UPDATE sandboxes SET deleted_at=now() WHERE id=${id}`;
    expect((await app.request(`/v1/sandboxes/${id}`)).status).toBe(404);
  } finally { consume.mockRestore(); await pg`UPDATE sandboxes SET deleted_at=NULL WHERE id=${id}`; }
});
dbTest('tombstoned-org refusal wins over an unused opening failure', async () => {
  const store = opening.createGetOpeningStore(async () => { throw new Error('unused get failure'); });
  const spy = spyOn(opening, 'prefetchSandboxGetOpening').mockImplementation(store.prefetch);
  try {
    await pg`INSERT INTO org_tombstones (org_id, name, deleted_at, reason) VALUES (${org}, 'gone', now(), 'get opening test')`;
    _resetOrgTombstoneCache(); expect(await authenticate(token, 'user', false, req())).toBeNull(); await Bun.sleep(0);
  } finally {
    spy.mockRestore(); await pg`DELETE FROM org_tombstones WHERE org_id=${org}`; _resetOrgTombstoneCache();
  }
});
