// A new root disk takes the org's format for a new volume (newVolumeFormat),
// at most 2, against a real schema: format 2 behind the org's volChunked and
// while the L2 and fast ack are on, format 1 when either is off or the org
// turns volChunked off, and format 1 when no host reads chunked blocks. The
// seed copy is stubbed (no object store): only the row and its head matter.
process.env.PT_S3_BUCKET ??= 'root-format-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from '../test/factories';

const pg = intPg();
const GIB = 1024 ** 3;
let orgId = '';
let reader = '';
let plain = '';
let templateId = '';
let fp = '';
let seedKey = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  const { volS3, volStorageFingerprint, __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(async () => {});
  fp = volStorageFingerprint(volS3()!.cfg);
  orgId = await makeOrg(pg);
  reader = await makeHost(pg, { state: 'ready' });
  plain = await makeHost(pg, { state: 'ready' });
  for (const h of [reader, plain]) {
    await pg`UPDATE hosts SET vol_v = 12, vol_config_fingerprint = ${fp}, internal_ip = '127.0.0.1', proxy_reachable = true,
               last_heartbeat = now() WHERE id = ${h}`;
  }
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 3}'::jsonb WHERE id = ${reader}`;
  templateId = await makeTemplate(pg, {});
  const { rootSeedKey } = await import('./rootVolume');
  seedKey = rootSeedKey({ id: templateId, rootfsPath: '/x/rootfs.ext4' }, 2);
  await pg`INSERT INTO region_state (key, value, updated_by)
           VALUES (${`vol.rootfs.${fp}.${seedKey}`}, ${pg.json({ imageSha: sha('1'), indexSha: sha('2'), sizeBytes: 2 * GIB })}, ${reader})`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(null);
  const { patchOrgOverride, setConfig, K } = await import('../config');
  await patchOrgOverride(orgId, { unset: ['volChunked', 'volV1'] }, 'rootVolumeFormat.int').catch(() => {});
  await setConfig(K.VOL_L2_ENABLED, false, 'rootVolumeFormat.int').catch(() => {});
  await setConfig(K.VOL_FAST_COMMIT_ACK, false, 'rootVolumeFormat.int').catch(() => {});
  for (const v of vols) {
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM region_state WHERE key = ${`vol.rootfs.${fp}.${seedKey}`}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  for (const h of [reader, plain]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function newRoot(): Promise<{ format: number; gateway: string | null; head: { image_sha: string; kind: string } }> {
  const { createRootVolume } = await import('./rootVolume');
  const v = await createRootVolume(orgId, { id: templateId, rootfsPath: '/x/rootfs.ext4' }, 2, { kind: 'system', id: 'test', userId: null } as any);
  vols.push(v.id);
  const [head] = await pg`SELECT image_sha, kind FROM volume_commits WHERE id = ${v.headCommitId}`;
  return { format: Number(v.volFormat ?? 1), gateway: v.gatewayHostId ?? null, head: head as any };
}

dbTest('a new root disk is format 2 while the org makes chunked volumes, on a gateway that reads them', async () => {
  const { patchOrgOverride, setConfig, K } = await import('../config');
  await setConfig(K.VOLUMES_ENABLED, true, 'rootVolumeFormat.int');
  await setConfig(K.VOL_L2_ENABLED, true, 'rootVolumeFormat.int');
  await setConfig(K.VOL_FAST_COMMIT_ACK, true, 'rootVolumeFormat.int');
  await patchOrgOverride(orgId, { set: { volV1: true, volChunked: true } }, 'rootVolumeFormat.int');
  for (let i = 0; i < 4; i++) {
    const r = await newRoot();
    expect(r.format).toBe(2);
    expect(r.gateway).toBe(reader);
    // The head is still the seed's image, block for block.
    expect(r.head).toEqual({ image_sha: sha('1'), kind: 'init' });
  }
});

dbTest('without fast ack a new root disk stays format 1: its save would wait for the chunk write', async () => {
  const { patchOrgOverride, setConfig, K } = await import('../config');
  await patchOrgOverride(orgId, { set: { volV1: true, volChunked: true } }, 'rootVolumeFormat.int');
  try {
    await setConfig(K.VOL_FAST_COMMIT_ACK, false, 'rootVolumeFormat.int');
    expect((await newRoot()).format).toBe(1);
    await setConfig(K.VOL_FAST_COMMIT_ACK, true, 'rootVolumeFormat.int');
    await setConfig(K.VOL_L2_ENABLED, false, 'rootVolumeFormat.int');
    expect((await newRoot()).format).toBe(1);
  } finally {
    await setConfig(K.VOL_L2_ENABLED, true, 'rootVolumeFormat.int');
    await setConfig(K.VOL_FAST_COMMIT_ACK, true, 'rootVolumeFormat.int');
  }
});

dbTest('an org that makes format 3 data volumes still gets format 2 root disks', async () => {
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(orgId, { set: { volV1: true, volChunked: 3 } }, 'rootVolumeFormat.int');
  const r = await newRoot();
  expect(r.format).toBe(2);
  expect(r.gateway).toBe(reader);
  expect(r.head.image_sha).toBe(sha('1'));
});

dbTest('the org\'s volChunked: false keeps its new root disks at format 1', async () => {
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(orgId, { set: { volV1: true, volChunked: false } }, 'rootVolumeFormat.int');
  const r = await newRoot();
  expect(r.format).toBe(1);
  expect(r.head.image_sha).toBe(sha('1'));
});

dbTest('with no host that reads chunked blocks a new root disk is format 1, not refused', async () => {
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(orgId, { set: { volV1: true, volChunked: true } }, 'rootVolumeFormat.int');
  await pg`UPDATE hosts SET metadata = metadata - 'volChunkV' WHERE id = ${reader}`;
  try {
    const r = await newRoot();
    expect(r.format).toBe(1);
    expect([reader, plain]).toContain(r.gateway ?? "");
  } finally {
    await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 3}'::jsonb WHERE id = ${reader}`;
  }
});
