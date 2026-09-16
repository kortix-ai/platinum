// Local-only acceptance helper. Never imports or materializes a shared profile.
// Run with an ignored --env-file containing the dedicated DB, S3 and API settings.
import postgres from 'postgres';
import { AwsClient } from 'aws4fetch';
import { randomBytes, createHash } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const url = new URL(process.env.DATABASE_URL ?? '');
if (url.hostname !== '127.0.0.1' || url.port !== '5432' || url.pathname !== '/pt_storage_billing_live_test_20260916') {
  throw new Error('Refusing any database except the dedicated local storage billing rig');
}
const endpoint = process.env.PT_S3_ENDPOINT!;
if (endpoint !== 'http://127.0.0.1:19074') throw new Error('Refusing a non-local object store');
const pg = postgres(url.toString(), { max: 2 });
const [{ db: database }] = await pg`SELECT current_database() AS db`;
if (database !== 'pt_storage_billing_live_test_20260916') throw new Error('Database identity mismatch');
const output = resolve(import.meta.dir, '../../../output/storage-billing-rig');
await mkdir(output, { recursive: true });
const aws = new AwsClient({ accessKeyId: process.env.PT_S3_ACCESS_KEY!, secretAccessKey: process.env.PT_S3_SECRET_KEY!, region: 'us-east-1', service: 's3' });
const bucket = process.env.PT_S3_BUCKET!;
const sourceKey = `${process.env.PT_S3_PREFIX}/backups/local-fixture.tar.zst`;
const org = 'org_storage_billing_local_test';
const sandbox = 'sbx_storage_billing_local_test';
const template = 'tpl_storage_billing_local_test';
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const api = 'http://127.0.0.1:3074';

if (process.argv[2] === 'seed') {
  const response = await aws.fetch(`${endpoint}/${bucket}`, { method: 'PUT' });
  if (!response.ok && response.status !== 409) throw new Error(`Bucket creation failed: ${response.status}`);
  const data = randomBytes(1024 * 1024);
  const put = await aws.fetch(`${endpoint}/${bucket}/${sourceKey}`, { method: 'PUT', body: data });
  if (!put.ok) throw new Error(`Fixture object creation failed: ${put.status}`);
  const etag = put.headers.get('etag')!;
  const settings: Record<string, unknown> = {
    'billing.write_mode': 'events', 'flags.bill_persistent_storage': true,
    'flags.billing_enforced': true, 'billing.enforce_org_allowlist': [org],
    'billing.local_volume_gib_hour_micros': 1_000_000,
    'billing.shared_volume_gib_hour_micros': 1_000_000,
    'billing.snapshot_retention_gib_hour_micros': 1_000_000,
    'billing.snapshot_retention_grace_hours': 0, 'billing.shared_volume_basis': 'used',
    'pricing.cpu_second_micros': 0, 'pricing.ram_gib_second_micros': 0,
  };
  for (const [key, value] of Object.entries(settings)) {
    await pg`INSERT INTO app_config (key,value) VALUES (${key},${pg.json(value as any)})
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  }
  await pg`INSERT INTO bauth_organization (id,name,slug,created_at,metadata)
    VALUES (${org},'Storage billing local test',${org},now(),'{}') ON CONFLICT DO NOTHING`;
  await pg`INSERT INTO credit_accounts (org_id,balance_micros) VALUES (${org},100000000) ON CONFLICT DO NOTHING`;
  await pg`INSERT INTO credit_ledger(id,org_id,type,amount_micros,balance_after_micros,description,idempotency_key)
    VALUES ('led_storage_billing_local_grant',${org},'grant',100000000,100000000,'Local test credit','storage-billing-local-grant') ON CONFLICT DO NOTHING`;
  await pg`INSERT INTO templates (id,name,version,kernel_path,rootfs_path,default_cpu,default_ram_mb,default_disk_gb,state)
    VALUES (${template},'Local metering fixture','1','/fixture/kernel','/fixture/rootfs',1,512,10,'ready') ON CONFLICT DO NOTHING`;
  await pg`INSERT INTO sandboxes(id,org_id,template_id,state,cpu,ram_mb,disk_gb,backup_state,backup_s3_bucket,backup_s3_key,backup_s3_etag,backup_size_bytes,backup_interval_min)
    VALUES (${sandbox},${org},${template},'stopped',1,512,10,'completed',${bucket},${sourceKey},${etag},${data.length},0) ON CONFLICT DO NOTHING`;
  await pg`INSERT INTO volumes(id,org_id,name,type,driver,size_gb,state,usage_bytes,usage_updated_at)
    VALUES ('vol_storage_billing_local',${org},'Local billing fixture','local','local',10,'available',0,now()),
           ('vol_storage_billing_shared',${org},'Shared billing fixture','shared','object_fuse',10,'available',2147483648,now()) ON CONFLICT DO NOTHING`;
  await pg`INSERT INTO snapshots(id,sandbox_id,manifest_key,manifest_signature,size_bytes,unique_bytes,billing_retained)
    VALUES ('snap_storage_billing_local',${sandbox},'local://fixture/snapshot','fixture',1073741824,1073741824,true) ON CONFLICT DO NOTHING`;
  const prefix = 'pt_live_' + randomBytes(4).toString('hex');
  const token = prefix + '_' + randomBytes(16).toString('hex');
  await pg`INSERT INTO api_keys(id,org_id,prefix,hash,scopes,name) VALUES (${prefix},${org},${prefix},${sha(token)},' ["*"]','Local storage acceptance')`;
  await writeFile(`${output}/client.json`, JSON.stringify({ token, org, sandbox, sourceSha256: sha(data) }), { mode: 0o600 });
  console.log('Seeded isolated local storage billing fixtures; private client credentials saved');
} else {
  const client = JSON.parse(await readFile(`${output}/client.json`, 'utf8'));
  const request = (path: string, method = 'GET', body?: unknown) => fetch(api + path, { method,
    headers: { authorization: `Bearer ${client.token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (process.argv[2] === 'retain') {
    const response = await request('/v1/retained-backups', 'POST', { sandbox_id: sandbox, name: 'Local retained backup', idempotency_key: 'local-storage-billing-acceptance' });
    const retained = await response.json() as any;
    if (response.status !== 201 || retained.state !== 'ready') throw new Error(`Retention failed: ${response.status} ${JSON.stringify(retained)}`);
    const copy = await request(`/v1/retained-backups/${retained.id}/download`);
    if (!copy.ok || sha(new Uint8Array(await copy.arrayBuffer())) !== client.sourceSha256) throw new Error('Retained download differs from original bytes');
    const replay = await request('/v1/retained-backups', 'POST', { sandbox_id: sandbox, name: 'Local retained backup', idempotency_key: 'local-storage-billing-acceptance' });
    if ((await replay.json() as any).id !== retained.id) throw new Error('Retention replay minted a second resource');
    await writeFile(`${output}/retained.json`, JSON.stringify(retained, null, 2));
    console.log('Real HTTP + MinIO: retained copy, exact downloaded bytes, and idempotent replay passed');
  } else if (process.argv[2] === 'verify') {
    const usageResponse = await request('/v1/billing/usage');
    const usage = await usageResponse.json() as any;
    if (!usageResponse.ok) throw new Error(`Usage API failed: ${usageResponse.status}`);
    const rows = await pg`SELECT resource_kind, sum(amount_micros)::text AS amount, sum(debited_micros)::text AS debited FROM persistent_storage_usage WHERE org_id=${org} GROUP BY resource_kind ORDER BY resource_kind`;
    if (rows.length !== 4 || rows.some(r => Number(r.amount) <= 0 || r.amount !== r.debited)) throw new Error('All four resources must be metered and debited');
    const [wallet] = await pg`SELECT a.balance_micros::text AS balance,(SELECT sum(amount_micros)::text FROM credit_ledger WHERE org_id=${org}) AS ledger FROM credit_accounts a WHERE org_id=${org}`;
    if (wallet.balance !== wallet.ledger) throw new Error('Wallet/ledger mismatch');
    const report = { usage, rows, wallet, checked_at: new Date().toISOString(), scope: 'Local CP/PostgreSQL/MinIO; volume sizes are controlled metadata fixtures, no guest volume I/O' };
    await writeFile(`${output}/acceptance.json`, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: true, categories: rows, wallet_ledger_match: true, report: `${output}/acceptance.json` }));
  } else if (process.argv[2] === 'verify-delete') {
    const retained = JSON.parse(await readFile(`${output}/retained.json`, 'utf8'));
    const deletion = await request(`/v1/retained-backups/${retained.id}`, 'DELETE');
    if (!deletion.ok || (await deletion.json() as any).state !== 'deleted') throw new Error('Retained backup deletion failed');
    await pg`UPDATE volumes SET state='deleted', deleted_at=now() WHERE org_id=${org}`;
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE id=${sandbox}`;
    const { samplePersistentStorageBilling } = await import('../src/persistentStorageBilling');
    const { db } = await import('../src/db/client');
    const { reconcileAccruals, reconcileWallets } = await import('../src/billingReconcile');
    await samplePersistentStorageBilling();
    const [before] = await pg`SELECT sum(amount_micros)::text AS amount FROM persistent_storage_usage WHERE org_id=${org}`;
    await samplePersistentStorageBilling();
    const [after] = await pg`SELECT sum(amount_micros)::text AS amount FROM persistent_storage_usage WHERE org_id=${org}`;
    if (before.amount !== after.amount) throw new Error('Deleted resources continued billing');
    const accruals = await reconcileAccruals(db);
    const wallets = await reconcileWallets(db);
    if (accruals.findingCount || wallets.findingCount) throw new Error('Accounting reconciliation failed');
    const report = { deletion_stops_billing: true, repeated_settlement_unchanged: true, accruals, wallets, checked_at: new Date().toISOString() };
    await writeFile(`${output}/deletion-acceptance.json`, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  } else throw new Error('Expected seed, retain, verify, or verify-delete');
}
await pg.end();
// API imports install background timers. This is a one-shot acceptance CLI;
// all assertions and artifact writes above have completed before exiting.
process.exit(0);
