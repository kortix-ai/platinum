import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { type Logger, NoopLogger } from 'drizzle-orm/logger';
import { sandboxesRoute } from './api/sandboxes';
import { db } from './db/client';
import { prefetchSandboxGetOpening } from './sandboxGetOpening';
import { roundTrips } from './test/roundTrips';
import { rootDiskFor, workDiskFor, homeDiskFor } from './vol/rootDisk';
import * as scratch from './scratchDisk';
import { scratchDiskFor } from './scratchDisk';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeOrg, makeHost, makeSandbox, makeTemplate, cleanupOrg } from './test/factories';
import { newVolumeId, newMountId } from './vol/paths';

const pg = intPg();
let orgId = '', hostId = '', templateId = '', id = '', plainId = '';
const volumes: string[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId, role: 'org', scopes: [] }); prefetchSandboxGetOpening(c.req.raw, orgId); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
const logger: Logger = NoopLogger.prototype;
const log = logger.logQuery;
let failure: 'none' | 'projection' | 'root' | 'scratch' = 'none';
let projections = 0;
beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg);
  // Scratch accepts canonical alphanumeric sandbox IDs, unlike generic test factories.
  id = await makeSandbox(pg, { orgId, templateId, hostId }, { id: `sbx_${crypto.randomUUID().replaceAll('-', '')}`, state: 'stopped' });
  plainId = await makeSandbox(pg, { orgId, templateId, hostId });
  await pg`UPDATE sandboxes SET stopped_at='2026-11-01T00:00:00Z', metadata=${pg.json({ vmDisk: { usedPct: 70, availBytes: 123456 } })} WHERE id=${id}`;
  for (const [path, exclusive, readOnly, subPath, historical] of [
    ['/', false, false, '', false], ['/work', true, false, '', false], ['/aaa', true, false, '', false],
    ['/home/dev', false, false, '', false], ['/home/a', false, false, '', false],
    ['/home/ro', false, true, '', false], ['/home/sub', false, false, 'sub', false],
    ['/', false, false, '', true],
  ] as const) {
    const volume = newVolumeId(); volumes.push(volume);
    await pg`INSERT INTO volumes (id,org_id,name,type,driver,kind,state,size_gb,max_bytes,storage_config_fingerprint,gateway_host_id,vol_format,commit_seq,mount_path)
      VALUES (${volume},${orgId},${volume.toLowerCase()},'vol','vold','volume','available',1,1073741824,${'e'.repeat(64)},${hostId},1,0,${path})`;
    await pg`INSERT INTO volume_mounts (id,volume_id,org_id,sandbox_id,host_id,mount_path,state,dirty_bytes,last_commit_at,exclusive,read_only,sub_path,unmounted_at,error)
      VALUES (${newMountId()},${volume},${orgId},${id},${hostId},${path},'mounted',123456789,'2026-11-01T01:02:03Z',${exclusive},${readOnly},${subPath},${historical ? new Date() : null},'tree_too_large: test')`;
  }
  await pg`INSERT INTO sandbox_scratch_disks (id,org_id,size_gb,allocated_bytes,host_id,state) VALUES (${id},${orgId},20,123456789,${hostId},'present')`;
  logger.logQuery = function(query, params) {
    if (failure !== 'none' && query.includes('json_agg(annotation)')) { projections++; throw new Error('injected enriched page failure'); }
    if (failure === 'root' && query.includes('from "volume_mounts"') && params.includes('/') && !query.includes('json_agg(annotation)')) throw new Error('injected root failure');
    if (failure === 'scratch' && /SELECT id, size_gb, allocated_bytes, host_id, state FROM sandbox_scratch_disks/.test(query)) throw new Error('injected scratch failure');
    return log.call(this, query, params);
  };
});
afterAll(async () => {
  logger.logQuery = log;
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM sandbox_scratch_disks WHERE org_id=${orgId}`;
  for (const v of volumes) {
    await pg`DELETE FROM volume_mounts WHERE volume_id=${v}`;
    await pg`DELETE FROM volumes WHERE id=${v}`;
  }
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${id},${plainId})`;
  await pg`DELETE FROM sandboxes WHERE org_id=${orgId}`;
  await pg`DELETE FROM hosts WHERE id=${hostId}`;
  await pg`DELETE FROM templates WHERE id=${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});
async function get(sandbox = id) {
  const res = await app.request(`/v1/sandboxes/${sandbox}`);
  expect(res.status).toBe(200);
  return await res.json() as any;
}
dbTest('GET opening annotations: authorized source and annotations need no later SQL wave', async () => {
  await get();
  const { result: row, stmts } = await roundTrips(() => get(), 40);
  expect(row.root_disk).toEqual(await rootDiskFor(id));
  expect(row.work_disk).toEqual(await workDiskFor(id));
  expect(row.home_disk).toEqual(await homeDiskFor(id));
  expect(row.scratch_disk).toEqual(await scratchDiskFor({ id, state: 'stopped', stoppedAt: '2026-11-01T00:00:00Z' }));
  expect(row.work_disk.path).toBe('/work'); expect(row.home_disk.path).toBe('/home/dev');
  expect(row.templateName).toBe(templateId);
  expect(Object.keys(row).some(k => k.startsWith('__'))).toBe(false);
  expect(row.envVars).toBeUndefined();
  // A regression proof, not the performance instrument: every lookup belongs
  // to the single org-scoped source statement; no post-row database wave.
  expect(stmts.length, stmts.map(s => s.sql).join('\n')).toBe(1);
});
dbTest('GET enriched opening failure preserves original independent annotation fallbacks', async () => {
  const expected = await get(); failure = 'projection'; projections = 0;
  try { expect(await get()).toEqual(expected); expect(projections).toBe(1); } finally { failure = 'none'; }
});
for (const field of ['root', 'scratch'] as const) dbTest(`GET failed ${field} fallback remains isolated`, async () => {
  failure = field;
  try {
    const row = await get(); expect(row[`${field}_disk`]).toBeNull();
    expect(row.work_disk?.path).toBe('/work'); expect(row.home_disk?.path).toBe('/home/dev');
    if (field !== 'root') expect(row.root_disk?.warning?.code).toBe('tree_too_large');
  } finally { failure = 'none'; }
});
dbTest('GET missing disks and running template floor preserve response contracts', async () => {
  await pg`UPDATE sandboxes SET state='running', started_at=now() - interval '1 day' WHERE id=${plainId}`;
  const row = await get(plainId);
  for (const k of ['root_disk','work_disk','home_disk','scratch_disk']) expect(row[k]).toBeNull();
  expect(row).toHaveProperty('live_resize'); expect(row.templateName).toBe(templateId);
  expect(Object.keys(row).some(k => k.startsWith('__'))).toBe(false);
});
