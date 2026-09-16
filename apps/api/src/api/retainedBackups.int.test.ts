import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeSandbox, makeTemplate, cleanupOrg } from '../test/factories';
import { buildRetainedBackupsRoute } from './retainedBackups';
import { makeRetainedBackupDeletionReconciler } from '../retainedBackupReconciler';
import { flushAudit } from '../audit';
import { loadConfig } from '../config';
import { MAX_RETAINED_BACKUP_BYTES, type RetainedBackupStorage, type RetainedObjectStat } from '../retainedBackupStorage';

let pg: ReturnType<typeof intPg>;
let org = '', otherOrg = '', sandbox = '', template = '';
let actor: any;
let priorConfig: any[] = [];
const configKeys = ['flags.bill_persistent_storage', 'flags.billing_enforced', 'billing.write_mode'];
const objects = new Map<string, RetainedObjectStat>();
let beforeCopy: (() => Promise<void>) | null = null;
let copies = 0, deletes = 0, failAfterCopy = false, failDelete = false, corruptProof = false, corruptEtag = false;
const storage: RetainedBackupStorage = {
  bucket: 'local-test', prefix: 'isolated-test',
  stat: async (_bucket, key) => objects.get(key) ?? null,
  async copy(_bucket, source, destination, etag, retentionId) {
    copies++;
    if (beforeCopy) await beforeCopy();
    const sourceObject = objects.get(source);
    if (!sourceObject || sourceObject.etag !== etag) throw new Error('precondition failed');
    objects.set(destination, { size: sourceObject.size, etag: 'copied', sourceEtag: etag, retentionId: corruptProof ? 'wrong' : retentionId });
    if (failAfterCopy) throw new Error('lost response');
    return { etag: corruptEtag ? 'incorrect-copy-response' : 'copied' };
  },
  async delete(_bucket, key) { deletes++; if (failDelete) throw new Error('unavailable'); objects.delete(key); },
  async read(_bucket, key) { return objects.has(key) ? new Response('retained backup bytes') : new Response(null, { status: 404 }); },
};
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', actor); await next(); });
app.route('/v1/retained-backups', buildRetainedBackupsRoute(() => storage));
const request = (path = '', method = 'GET', body?: unknown) => app.request('/v1/retained-backups' + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const retain = (key = 'one') => request('', 'POST', { sandbox_id: sandbox, idempotency_key: key, name: 'checkpoint' });

beforeAll(async () => {
  if (!DB_READY) return;
  const url = new URL(process.env.DATABASE_URL!);
  if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname) || !/(?:storage_billing.*_test|platinum_test)/.test(url.pathname)) throw new Error('retention suite requires its isolated local backup test DB');
  pg = intPg();
  priorConfig = await pg`SELECT key,value FROM app_config WHERE key IN ${pg(configKeys)}`;
  for (const [key, value] of [['flags.bill_persistent_storage', true], ['flags.billing_enforced', false], ['billing.write_mode', 'events']] as const) await pg`INSERT INTO app_config(key,value,updated_by) VALUES(${key},${pg.json(value)},'test:retained-backups') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`;
  await loadConfig();
  org = await makeOrg(pg as any); otherOrg = await makeOrg(pg as any); template = await makeTemplate(pg as any);
  sandbox = await makeSandbox(pg as any, { orgId: org, templateId: template });
});
beforeEach(async () => {
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM org_tombstones WHERE org_id = ${org}`;
  await pg`DELETE FROM retained_sandbox_backups WHERE org_id = ${org}`;
  await pg`DELETE FROM persistent_storage_intervals WHERE org_id = ${org}`;
  await pg`UPDATE sandboxes SET deleted_at = NULL, backup_state = 'completed', backup_s3_bucket = 'local-test', backup_s3_key = 'backups/latest', backup_s3_etag = 'original', backup_size_bytes = 999 WHERE id = ${sandbox}`;
  objects.clear(); objects.set('backups/latest', { size: 123, etag: 'original' });
  beforeCopy = null;
  copies = deletes = 0; failAfterCopy = failDelete = corruptProof = corruptEtag = false;
  actor = { orgId: org, role: 'user', apiKeyId: 'test', scopes: ['retained-backups:*'] };
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM retained_sandbox_backups WHERE org_id = ${org}`;
  await pg`DELETE FROM persistent_storage_intervals WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandbox}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sandbox}`;
  await pg`DELETE FROM templates WHERE id = ${template}`;
  await cleanupOrg(pg as any, org); await cleanupOrg(pg as any, otherOrg);
  await pg`DELETE FROM app_config WHERE key IN ${pg(configKeys)}`;
  for (const row of priorConfig) await pg`INSERT INTO app_config(key,value,updated_by) VALUES(${row.key},${pg.json(row.value)},'test:restore')`;
  await loadConfig(); await pg.end();
});

dbTest('retains authoritative bytes once, serves download, and keeps latest automatic backup free', async () => {
  const response = await retain(); expect(response.status).toBe(201);
  const body = await response.json() as any;
  expect(body.state).toBe('ready'); expect(body.size_bytes).toBe(123); expect(body.bucket).toBeUndefined(); expect(body.objectKey).toBeUndefined();
  const [row] = await pg`SELECT * FROM retained_sandbox_backups WHERE id = ${body.id}`;
  expect(row.object_key).not.toBe('backups/latest'); expect(row.source_etag).toBe('original');
  expect((await (await retain()).json() as any).id).toBe(body.id); expect(copies).toBe(1);
  expect(await (await request(`/${body.id}/download`)).text()).toBe('retained backup bytes');
  const [sbx] = await pg`SELECT backup_s3_key FROM sandboxes WHERE id = ${sandbox}`; expect(sbx.backup_s3_key).toBe('backups/latest');
  const rows = await pg`SELECT * FROM persistent_storage_intervals WHERE org_id = ${org}`;
  expect(rows.length).toBe(1); expect(rows[0].resource_kind).toBe('backup_retention');
});

dbTest('lost CopyObject response recovers verified destination without rereading mutable latest source', async () => {
  failAfterCopy = true;
  const response = await retain(); expect(response.status).toBe(202);
  const body = await response.json() as any;
  objects.set('backups/latest', { size: 456, etag: 'new-backup' });
  failAfterCopy = false;
  expect((await (await request(`/${body.id}/retry`, 'POST')).json() as any).state).toBe('ready');
  expect(copies).toBe(1);
});

dbTest('mismatched source and mismatched destination proof cannot become ready', async () => {
  objects.set('backups/latest', { size: 123, etag: 'changed' });
  expect((await retain()).status).toBe(409); expect(copies).toBe(0);
  objects.set('backups/latest', { size: 123, etag: 'original' }); corruptProof = true;
  const response = await retain(); expect(response.status).toBe(409);
  const body = await response.json() as any;
  expect((await (await request(`/${body.id}/retry`, 'POST')).json() as any).state).toBe('failed');
  const intervals = await pg`SELECT * FROM persistent_storage_intervals WHERE org_id = ${org}`; expect(intervals.length).toBe(0);
});

dbTest('org isolation and host denial apply to list, read, download, retry and delete', async () => {
  const body = await (await retain()).json() as any;
  actor = { ...actor, orgId: otherOrg };
  expect((await (await request()).json() as any).backups).toEqual([]);
  for (const [path, method] of [[`/${body.id}`, 'GET'], [`/${body.id}/download`, 'GET'], [`/${body.id}/retry`, 'POST'], [`/${body.id}`, 'DELETE']]) expect((await request(path, method)).status).toBe(404);
  expect((await retain()).status).toBe(404);
  actor = { ...actor, orgId: org, role: 'host', hostId: 'host-test' };
  expect((await request()).status).toBe(403); expect((await retain()).status).toBe(403);
});

dbTest('delete stops metering before a failed provider deletion; retries and tombstone sweeps converge', async () => {
  const body = await (await retain()).json() as any;
  const [row] = await pg`SELECT * FROM retained_sandbox_backups WHERE id = ${body.id}`;
  failDelete = true;
  const deletion = await request(`/${body.id}`, 'DELETE'); expect(deletion.status).toBe(202);
  expect((await deletion.json() as any).state).toBe('deleting');
  const [interval] = await pg`SELECT * FROM persistent_storage_intervals WHERE resource_id = ${body.id}`;
  expect(interval.ended_at).not.toBeNull();
  failDelete = false;
  expect((await (await request(`/${body.id}`, 'DELETE')).json() as any).state).toBe('deleted');
  // A previously timed-out copy arrives after deletion. Tombstone reconciliation removes it.
  objects.set(row.object_key, { size: 123, etag: 'late-copy' });
  const reconcile = makeRetainedBackupDeletionReconciler(() => storage);
  expect((await reconcile()).deleted).toBe(1); expect(objects.has(row.object_key)).toBe(false);
  expect(objects.has('backups/latest')).toBe(true);
});

dbTest('deleted sandbox and oversized copy fail before writing retained inventory', async () => {
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${sandbox}`;
  expect((await retain()).status).toBe(404);
  await pg`UPDATE sandboxes SET deleted_at = NULL WHERE id = ${sandbox}`;
  objects.set('backups/latest', { size: MAX_RETAINED_BACKUP_BYTES + 1, etag: 'original' });
  expect((await retain()).status).toBe(413); expect(copies).toBe(0);
});


dbTest('copy result ETag must match destination HEAD before marking ready', async () => {
  corruptEtag = true;
  const response = await retain(); expect(response.status).toBe(409);
  const body = await response.json() as any; expect(body.state).toBe('failed');
  const [row] = await pg`SELECT state FROM retained_sandbox_backups WHERE id = ${body.id}`; expect(row.state).toBe('failed');
  expect((await request(`/${body.id}/retry`, 'POST')).status).toBe(409);
});

dbTest('tombstoned org cannot create or retry new retained storage but can delete it', async () => {
  failAfterCopy = true;
  const body = await (await retain()).json() as any;
  await pg`INSERT INTO org_tombstones(org_id) VALUES (${org})`;
  expect((await retain('new-key')).status).toBe(410);
  expect((await request(`/${body.id}/retry`, 'POST')).status).toBe(410);
  expect((await request(`/${body.id}`, 'DELETE')).status).toBe(200);
});


dbTest('concurrent retain and delete cannot overwrite or resurrect an in-flight copy', async () => {
  let entered!: () => void, release!: () => void;
  const reachedCopy = new Promise<void>(resolve => { entered = resolve; });
  const finishCopy = new Promise<void>(resolve => { release = resolve; });
  beforeCopy = async () => { entered(); await finishCopy; };
  const first = retain('concurrent');
  await reachedCopy;
  try {
    const [row] = await pg`SELECT id FROM retained_sandbox_backups WHERE org_id = ${org}`;
    const duplicate = await retain('concurrent'); expect(duplicate.status).toBe(202);
    expect((await request(`/${row.id}`, 'DELETE')).status).toBe(409);
    expect(copies).toBe(1);
    release(); expect((await first).status).toBe(201);
    expect((await request(`/${row.id}`, 'DELETE')).status).toBe(200);
    expect((await (await request(`/${row.id}/retry`, 'POST')).json() as any).state).toBe('deleted');
  } finally { release(); await first; }
});

dbTest('bounded deletion sweeps visit later tombstones instead of repeatedly scanning the first page', async () => {
  for (let index = 0; index < 3; index++) {
    const row = await (await retain('page-' + index)).json() as any;
    await request(`/${row.id}`, 'DELETE');
  }
  const rows = await pg`SELECT object_key FROM retained_sandbox_backups WHERE org_id = ${org}`;
  for (const row of rows) objects.set(row.object_key, { size: 123, etag: 'late-copy' });
  const reconcile = makeRetainedBackupDeletionReconciler(() => storage);
  for (let index = 0; index < 3; index++) expect((await reconcile(1)).deleted).toBe(1);
  expect(objects.size).toBe(1);
});
