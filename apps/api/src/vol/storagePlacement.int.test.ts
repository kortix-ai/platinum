import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { volS3, volStorageFingerprint, __setVolCopyImpl } from './s3';

// Unique store identity isolates placement from other integration fixtures.
process.env.PT_S3_BUCKET = `placement-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = 'http://127.0.0.1:9';
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'dev';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';
const pg = intPg();
let org = '', host = '', receiptKey = '';
const copies: string[][] = [];
const fp = volStorageFingerprint(volS3()!.cfg);
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' });
  __setVolCopyImpl(async (from, to) => { copies.push([from, to]); throw new Error('copy reached'); });
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  __setVolCopyImpl(null);
  await pg`DELETE FROM host_commands WHERE host_id=${host}`;
  await pg`DELETE FROM region_state WHERE key=${receiptKey} OR key LIKE ${'vol.empty.' + fp + '.%'}`;
  await pg`DELETE FROM hosts WHERE id=${host}`;
  await cleanupOrg(pg, org);
  await pg.end();
});
dbTest('a ready host on another namespace cannot authorize a CP empty-image copy', async () => {
  const { createVolume, recordEmptyImage } = await import('./service');
  const { volLimits } = await import('../config');
  const foreign = volStorageFingerprint({ ...volS3()!.cfg, prefix: 'prod' });
  // A new volume is format 2, so its gateway host reads chunked blocks (volChunkV >= 1).
  await pg`UPDATE hosts SET vol_v=2, vol_config_fingerprint=${foreign}, metadata=${pg.json({ volChunkV: 2 })} WHERE id=${host}`;
  receiptKey = `vol.empty.${foreign}.${volLimits(org).volMaxGiB}`;
  await recordEmptyImage(foreign, volLimits(org).volMaxGiB, 'a'.repeat(64), 'b'.repeat(64), host);
  await expect(createVolume(org, { name: 'mismatched', author: { kind: 'system', id: null } }))
    .rejects.toMatchObject({ status: 503, code: 'unavailable' });
  expect(copies).toHaveLength(0);
  expect((await pg`SELECT id FROM volumes WHERE org_id=${org}`)).toHaveLength(0);
  expect((await pg`SELECT id FROM host_commands WHERE host_id=${host}`)).toHaveLength(0);

  // With the corrected identity, the host is eligible, but the OLD receipt
  // cannot satisfy readiness: initialize the intended namespace first.
  await pg`UPDATE hosts SET vol_config_fingerprint=${fp} WHERE id=${host}`;
  await expect(createVolume(org, { name: 'initializing', author: { kind: 'system', id: null } }))
    .rejects.toMatchObject({ status: 503, code: 'unavailable' });
  expect(copies).toHaveLength(0);
  expect((await pg<{ op: string }[]>`SELECT op FROM host_commands WHERE host_id=${host}`).map(r => r.op)).toEqual(['volume.gateway.mkempty']);

  await recordEmptyImage(fp, volLimits(org).volMaxGiB, 'a'.repeat(64), 'b'.repeat(64), host);
  await expect(createVolume(org, { name: 'ready', author: { kind: 'system', id: null } })).rejects.toThrow('copy reached');
  expect(copies).toHaveLength(2);
  expect(copies.map(([from]) => from).sort()).toEqual([
    `dev/vol/_platform/empty/${volLimits(org).volMaxGiB}/image.json`,
    `dev/vol/_platform/empty/${volLimits(org).volMaxGiB}/index.bin`,
  ]);
});
