import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { prefetchSandboxStartOpening as prefetch, consumeSandboxStartOpening as consume, readSandboxStartOpening as read } from './sandboxStartOpening';
import * as opening from './sandboxStartOpening';
import { authenticate } from './auth';
import { sha256Hex, b32 } from './crypto';
import { __clearAuthCacheForTests } from './authCache';
import { _resetOrgTombstoneCache } from './orgTombstone';
import * as env from './hostCommandEnv';

const pg = intPg();
let org = '', other = '', host = '', tpl = '', id = '', token = '', hostToken = '';
const request = (sandbox = id, method = 'POST') => new Request(`http://local/v1/sandboxes/${sandbox}/start`, { method });
async function key(scopes: string[], hostId?: string) {
  const pub = b32(8).toLowerCase(), token = `pt_live_${pub}_${b32(32).toLowerCase()}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, host_id)
    VALUES (${`key_open_${pub}`}, ${org}, ${`pt_live_${pub}`}, ${await sha256Hex(token)}, ${pg.json(scopes)}, 'opening test', ${hostId ?? null})`;
  return token;
}
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); other = await makeOrg(pg); host = await makeHost(pg); tpl = await makeTemplate(pg);
  id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET env_vars = ${pg.json({ A: 'one' })} WHERE id = ${id}`;
  token = await key(['*']); hostToken = await key(['host:*'], host);
});
afterAll(async () => {
  __clearAuthCacheForTests(); _resetOrgTombstoneCache();
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM api_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM org_tombstones WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other); await pg.end();
});

dbTest('request-local opening dispatches once and consumes once with normal mapped fields', async () => {
  const r = request();
  {
    prefetch(r, org); prefetch(r, org);
    const a = await consume(r, org, id);
    expect(a?.row).toMatchObject({ id, orgId: org, envVars: { A: 'one' }, envByRef: false });
    expect(a?.row?.createdAt).toBeInstanceOf(Date);
    expect(await consume(r, org, id)).toBeUndefined();
  }
});
for (const mismatch of ['request', 'org', 'id'] as const) dbTest(`${mismatch} mismatch cannot consume an opening`, async () => {
  const r = request(); prefetch(r, org);
  expect(await consume(mismatch === 'request' ? request() : r, mismatch === 'org' ? other : org,
    mismatch === 'id' ? id + '_other' : id)).toBeUndefined();
  if (mismatch !== 'request') expect(await consume(r, org, id)).toBeUndefined();
});
dbTest('a scoped query cannot read another org; missing and deleted rows retain shape', async () => {
  expect(await read(other, id)).toBeUndefined();
  expect(await read(org, id + '_missing')).toBeUndefined();
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
  try { expect((await read(org, id))?.deletedAt).toBeInstanceOf(Date); }
  finally { await pg`UPDATE sandboxes SET deleted_at = NULL WHERE id = ${id}`; }
});
dbTest('threshold changes discard opening; inline, null, and reference reads map correctly', async () => {
  const r = request(); prefetch(r, org);
  const spy = spyOn(env, 'startEnvRefMinBytes').mockReturnValue(1);
  try {
    expect(await consume(r, org, id)).toBeUndefined();
    expect(await read(org, id)).toMatchObject({ envVars: null, envByRef: true });
    spy.mockReturnValue(2 ** 31 - 1);
    expect(await read(org, id)).toMatchObject({ envVars: { A: 'one' }, envByRef: false });
    await pg`UPDATE sandboxes SET env_vars = NULL WHERE id = ${id}`;
    expect(await read(org, id)).toMatchObject({ envVars: null, envByRef: false });
  } finally {
    spy.mockRestore(); await pg`UPDATE sandboxes SET env_vars = ${pg.json({ A: 'one' })} WHERE id = ${id}`;
  }
});
dbTest('validated org key starts opening; invalid and host credentials do not', async () => {
  const real = opening.prefetchSandboxStartOpening;
  const spy = spyOn(opening, 'prefetchSandboxStartOpening').mockImplementation(real);
  try {
    const r = request(); expect((await authenticate(token, 'user', true, r))?.orgId).toBe(org);
    expect((await consume(r, org, id))?.row?.id).toBe(id); expect(spy).toHaveBeenCalledTimes(1);
    const bad = request(); expect(await authenticate(token + 'bad', 'user', true, bad)).toBeNull();
    expect(await consume(bad, org, id)).toBeUndefined();
    const machine = request(); expect((await authenticate(hostToken, 'internal', true, machine))?.role).toBe('host');
    expect(await consume(machine, org, id)).toBeUndefined(); expect(spy).toHaveBeenCalledTimes(1);
  } finally { spy.mockRestore(); }
});
dbTest('tombstone auth refusal is not replaced by speculative SQL rejection', async () => {
  const store = opening.createStartOpeningStore(async () => { throw new Error('unused opening failure'); });
  const spy = spyOn(opening, 'prefetchSandboxStartOpening').mockImplementation(store.prefetch);
  try {
    await pg`INSERT INTO org_tombstones (org_id, name, deleted_at, reason) VALUES (${org}, 'gone', now(), 'opening test')`;
    _resetOrgTombstoneCache();
    expect(await authenticate(token, 'user', true, request())).toBeNull();
    await Bun.sleep(0);
  } finally {
    spy.mockRestore(); await pg`DELETE FROM org_tombstones WHERE org_id = ${org}`; _resetOrgTombstoneCache();
  }
});
