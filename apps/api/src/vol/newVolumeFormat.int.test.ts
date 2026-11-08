// Every new volume is format 2, against a real schema: a data volume, a
// temporary one, a root disk and a fork, whatever the flags, the org's
// overrides or the source's format say. Object copies are stubbed (no object
// store): only the rows and their heads matter.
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
let emptyKey = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const author = { kind: 'system', id: 'test', userId: null } as any;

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
  const { K, setConfig, patchOrgOverride, volLimits } = await import('../config');
  await setConfig(K.VOLUMES_ENABLED, true, 'newVolumeFormat.int');
  await patchOrgOverride(orgId, { set: { volV1: true, volMaxCount: 500 } }, 'newVolumeFormat.int');
  // A fork keeps its source's size: no image to grow in a stubbed store.
  await setConfig(K.VOL_FORK_GROW, false, 'newVolumeFormat.int');
  const { recordEmptyImage } = await import('./service');
  const gib = volLimits(orgId).volMaxGiB;
  emptyKey = `vol.empty.${fp}.${gib}`;
  await recordEmptyImage(fp, gib, sha('3'), sha('4'), reader);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(null);
  const { patchOrgOverride, setConfig, K } = await import('../config');
  await patchOrgOverride(orgId, { unset: ['volChunked', 'volV1', 'volMaxCount'] }, 'newVolumeFormat.int').catch(() => {});
  await pg`DELETE FROM app_config WHERE key = ${K.VOL_FORK_GROW}`.catch(() => {});
  await setConfig(K.VOL_L2_ENABLED, false, 'newVolumeFormat.int').catch(() => {});
  await setConfig(K.VOL_FAST_COMMIT_ACK, false, 'newVolumeFormat.int').catch(() => {});
  await setConfig(K.VOL_CHUNKED, false, 'newVolumeFormat.int').catch(() => {});
  for (const v of vols) {
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM region_state WHERE key IN (${`vol.rootfs.${fp}.${seedKey}`}, ${emptyKey})`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${reader}, ${plain})`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  for (const h of [reader, plain]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** The flag and override combinations that used to pick format 1 or 3. */
async function eachSetting(fn: (label: string) => Promise<void>): Promise<void> {
  const { patchOrgOverride, setConfig, K } = await import('../config');
  const cases: Array<[string, () => Promise<unknown>]> = [
    ['chunked, L2 and fast ack on', async () => {
      await setConfig(K.VOL_L2_ENABLED, true, 'newVolumeFormat.int');
      await setConfig(K.VOL_FAST_COMMIT_ACK, true, 'newVolumeFormat.int');
      await patchOrgOverride(orgId, { set: { volChunked: true } }, 'newVolumeFormat.int');
    }],
    ['fast ack off', () => setConfig(K.VOL_FAST_COMMIT_ACK, false, 'newVolumeFormat.int')],
    ['L2 off', async () => {
      await setConfig(K.VOL_FAST_COMMIT_ACK, true, 'newVolumeFormat.int');
      await setConfig(K.VOL_L2_ENABLED, false, 'newVolumeFormat.int');
    }],
    ['org volChunked false', () => patchOrgOverride(orgId, { set: { volChunked: false } }, 'newVolumeFormat.int')],
    ['org volChunked 3', () => patchOrgOverride(orgId, { set: { volChunked: 3 } }, 'newVolumeFormat.int')],
    ['global chunked flag off, no override', async () => {
      await setConfig(K.VOL_CHUNKED, false, 'newVolumeFormat.int');
      await patchOrgOverride(orgId, { unset: ['volChunked'] }, 'newVolumeFormat.int');
    }],
  ];
  for (const [label, apply] of cases) {
    await apply();
    await fn(label);
  }
}

async function newRoot(): Promise<{ id: string; format: number; gateway: string | null; head: { image_sha: string; kind: string } }> {
  const { createRootVolume } = await import('./rootVolume');
  const v = await createRootVolume(orgId, { id: templateId, rootfsPath: '/x/rootfs.ext4' }, 2, author);
  vols.push(v.id);
  const [head] = await pg`SELECT image_sha, kind FROM volume_commits WHERE id = ${v.headCommitId}`;
  return { id: v.id, format: Number(v.volFormat ?? 1), gateway: v.gatewayHostId ?? null, head: head as any };
}

/** A volume row of the given format whose head is an on-head init commit. */
async function source(format: number | null, root = false): Promise<{ vol: any; at: any }> {
  const { newCommitId, newVolumeId } = await import('./paths');
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format,
             commit_seq, durable_seq, sync_mode, mount_path, gateway_host_id)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 2, ${2 * GIB}, ${fp}, ${format},
             1, 1, 'git', ${root ? '/' : null}, ${plain})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, meta_flushed)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('5')}, ${sha('6')}, ${2 * GIB}, true, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  const { resolveVolume, commitByIdFor } = await loadRecords();
  return { vol: await resolveVolume(id), at: await commitByIdFor(head) };
}

async function loadRecords() {
  const { db } = await import('../db/client');
  const { volumes, volumeCommits } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  return {
    resolveVolume: async (id: string) => (await db.select().from(volumes).where(eq(volumes.id, id)).limit(1))[0],
    commitByIdFor: async (id: string) => (await db.select().from(volumeCommits).where(eq(volumeCommits.id, id)).limit(1))[0],
  };
}

dbTest('a new root disk is format 2 whatever the flags and the org override, on a gateway that reads chunked blocks', async () => {
  await eachSetting(async (label) => {
    const r = await newRoot();
    expect({ label, format: r.format }).toEqual({ label, format: 2 });
    expect(r.gateway).toBe(reader);
    // The head is still the seed's image, block for block.
    expect(r.head).toEqual({ image_sha: sha('1'), kind: 'init' });
  });
});

dbTest('with no host that reads chunked blocks a new root disk is still format 2, with no gateway yet', async () => {
  await pg`UPDATE hosts SET metadata = metadata - 'volChunkV' WHERE id = ${reader}`;
  try {
    const r = await newRoot();
    expect(r.format).toBe(2);
    expect(r.gateway).toBeNull();
  } finally {
    await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 3}'::jsonb WHERE id = ${reader}`;
  }
});

dbTest('a new data volume, temporary or not, is format 2 whatever the flags and the org override', async () => {
  const { createVolume } = await import('./service');
  let i = 0;
  await eachSetting(async (label) => {
    for (const temporary of [false, true]) {
      const v = await createVolume(orgId, { name: `fmt-${Date.now().toString(36)}-${i++}`, temporary, author });
      vols.push(v.id);
      expect({ label, temporary, format: Number(v.volFormat) }).toEqual({ label, temporary, format: 2 });
      expect(v.gatewayHostId).toBe(reader);
    }
  });
});

dbTest('with no host that reads chunked blocks a data volume is refused (503), not made format 1', async () => {
  const { createVolume } = await import('./service');
  await pg`UPDATE hosts SET metadata = metadata - 'volChunkV' WHERE id = ${reader}`;
  try {
    const before = (await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`)[0]!.n;
    await expect(createVolume(orgId, { name: `nochunk-${Date.now().toString(36)}`, author }))
      .rejects.toMatchObject({ status: 503, code: 'unavailable' });
    expect((await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`)[0]!.n).toBe(before);
  } finally {
    await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 3}'::jsonb WHERE id = ${reader}`;
  }
});

dbTest('a fork is format 2 whatever its source\'s format: a chain of forks of a format 1 volume stops at the first fork', async () => {
  const { forkVolume } = await import('./service');
  const { resolveVolume, commitByIdFor } = await loadRecords();
  let n = 0;
  for (const format of [null, 1, 2, 3]) {
    for (const root of [false, true]) {
      const src = await source(format, root);
      const fork = await forkVolume(src.vol, src.at, `fork-${Date.now().toString(36)}-${n++}`, author, { root });
      vols.push(fork.id);
      expect({ format, root, fork: Number(fork.volFormat) }).toEqual({ format, root, fork: 2 });
      // The head is the source's image: every block shared, nothing converted.
      const head = await commitByIdFor(fork.headCommitId!);
      expect(head!.imageSha).toBe(sha('5'));
      expect(head!.kind).toBe('fork');
      // A fork of that fork is format 2 too.
      const again = await forkVolume((await resolveVolume(fork.id))!, head!, `fork-${Date.now().toString(36)}-${n++}`, author, { root });
      vols.push(again.id);
      expect(Number(again.volFormat)).toBe(2);
    }
  }
  // The source rows are untouched: existing format 1 and 3 volumes stay as they are.
  const left = await pg`SELECT DISTINCT COALESCE(vol_format, 1) AS f FROM volumes WHERE org_id = ${orgId} AND forked_from_volume_id IS NULL AND mount_path IS DISTINCT FROM '/' AND id = ANY(${vols})`;
  expect(left.map((r: any) => Number(r.f)).sort()).toEqual([1, 2, 3]);
});
