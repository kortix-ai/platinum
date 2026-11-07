import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { type Logger, NoopLogger } from 'drizzle-orm/logger';
import { sandboxesRoute, sandboxPage } from './api/sandboxes';
import { db } from './db/client';
import { eq } from 'drizzle-orm';
import { sandboxes } from './db/schema';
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
app.use('*', async (c, next) => { c.set('auth', { orgId, role: 'org', scopes: [] }); await next(); });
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
async function list() {
  const res = await app.request('/v1/sandboxes?regions=local&paginated=true');
  expect(res.status).toBe(200);
  return await res.json() as any;
}
dbTest('bounded annotation snapshot matches legacy renderers, historical filters and mount priorities', async () => {
  const page = await list();
  expect(page.total).toBe(2);
  const row = page.rows.find((r: any) => r.id === id);
  expect(row.root_disk).toEqual(await rootDiskFor(id));
  expect(row.work_disk).toEqual(await workDiskFor(id));
  expect(row.home_disk).toEqual(await homeDiskFor(id));
  expect(row.scratch_disk).toEqual(await scratchDiskFor({ id, state: 'stopped', stoppedAt: '2026-11-01T00:00:00Z' }));
  expect(row.work_disk.path).toBe('/work');
  expect(row.home_disk.path).toBe('/home/dev');
  expect(row.templateName).toBe(templateId);
  const plain = page.rows.find((r: any) => r.id === plainId);
  expect(plain.templateName).toBe(templateId);
  for (const k of ['root_disk','work_disk','home_disk','scratch_disk']) expect(plain[k]).toBeNull();
  for (const r of page.rows) expect(Object.keys(r).some(k => k.startsWith('__'))).toBe(false);
});
dbTest('an enriched statement failure retries original source reads without losing healthy annotations', async () => {
  const expected = await list();
  failure = 'projection'; projections = 0;
  try { expect(await list()).toEqual(expected); expect(projections).toBe(1); } finally { failure = 'none'; }
});
for (const field of ['root', 'scratch'] as const) dbTest(`failed ${field} lookup stays isolated after projection fallback`, async () => {
  failure = field;
  try {
    const row = (await list()).rows.find((r: any) => r.id === id);
    expect(row[`${field}_disk`]).toBeNull();
    expect(row.work_disk?.path).toBe('/work');
    expect(row.home_disk?.path).toBe('/home/dev');
    expect(row.templateName).toBe(templateId);
    if (field === 'root') expect(row.scratch_disk?.state).toBe('present');
    else expect(row.root_disk?.warning?.code).toBe('tree_too_large');
  } finally { failure = 'none'; }
});
dbTest('annotation subplans execute only for bounded wide rows, not OFFSET members', async () => {
  const query = sandboxPage(db, eq(sandboxes.orgId, orgId), 1, 1, true, true).toSQL();
  const rows = await pg.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}`, query.params as any[]);
  const plan = rows[0]['QUERY PLAN'][0].Plan;
  const nodes: any[] = [];
  const walk = (p: any) => { nodes.push(p); for (const n of p.Plans ?? []) walk(n); };
  walk(plan);
  const subplans = nodes.filter(n => n['Parent Relationship'] === 'SubPlan');
  expect(subplans.length).toBeGreaterThanOrEqual(5);
  for (const n of subplans) expect(n['Actual Loops']).toBeLessThanOrEqual(1);
  expect(plan['Actual Rows']).toBe(1);
});

dbTest('a successful projection still isolates a scratch renderer exception from healthy disks', async () => {
  const renderer = spyOn(scratch, 'scratchDisksFromRows').mockImplementation(() => { throw new RangeError('invalid expiry'); });
  try {
    const row = (await list()).rows.find((r: any) => r.id === id);
    expect(row.scratch_disk).toBeNull();
    expect(row.root_disk?.warning?.code).toBe('tree_too_large');
    expect(row.work_disk?.path).toBe('/work');
    expect(row.home_disk?.path).toBe('/home/dev');
  } finally { renderer.mockRestore(); }
});
dbTest('projection arrays never duplicate large sandbox metadata for mount candidates', async () => {
  await pg`UPDATE sandboxes SET metadata=metadata || jsonb_build_object('large', repeat('x', 100000)) WHERE id=${id}`;
  const [r] = await sandboxPage(db, eq(sandboxes.id, id), 1, 0, true, true) as any[];
  for (const key of ['__rootInputs', '__workInputs', '__homeInputs']) for (const mount of r[key]) {
    expect(mount).not.toHaveProperty('metadata');
    expect(mount).not.toHaveProperty('diskGb');
  }
});
dbTest('annotated child pages preserve parity with the plain-page fallback', async () => {
  await pg`UPDATE sandboxes SET parent_id=${plainId} WHERE id=${id}`;
  const url = `/v1/sandboxes?regions=local&paginated=true&parent_id=${plainId}`;
  try {
    const res = await app.request(url);
    const expected = await res.json() as any;
    expect(expected.rows.map((r: any) => r.id)).toEqual([id]);
    failure = 'projection';
    const fallback = await app.request(url);
    expect(fallback.status).toBe(200);
    expect(await fallback.json()).toEqual(expected);
  } finally { failure = 'none'; await pg`UPDATE sandboxes SET parent_id=NULL WHERE id=${id}`; }
});
