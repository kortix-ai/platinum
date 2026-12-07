// A create that is going to be refused (over the volume-count limit, onto a
// taken name) is refused before any object-storage call; one refused inside
// its transaction (a concurrent create took the slot) removes what it copied.
// The object store is an in-memory key set: copies add the destination,
// deletes remove it.
process.env.PT_S3_BUCKET ??= 'create-refusal-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const pg = intPg();
const GIB = 1024 ** 3;
const author = { kind: 'system', id: 'test', userId: null } as any;
const sha = (c: string) => c.repeat(64).slice(0, 64);
const orgs: string[] = [];
let host = '';
let fp = '';
const emptyKeys = new Set<string>();

/** Every object call the create makes, and the keys it left in the store. */
const calls: Array<{ op: string; key: string }> = [];
const stored = new Set<string>();
let onCopy: (() => Promise<void>) | null = null;
let realClient: any = null;

beforeAll(async () => {
  if (!DB_READY) return;
  const { volS3, volStorageFingerprint, __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(async (_src, dst) => {
    calls.push({ op: 'copy', key: dst });
    const hook = onCopy;
    onCopy = null;
    if (hook) await hook();
    stored.add(dst);
  });
  const s3 = volS3()!;
  fp = volStorageFingerprint(s3.cfg);
  realClient = s3.client;
  s3.client = {
    write: async (key: string) => { calls.push({ op: 'put', key }); stored.add(key); },
    delete: async (key: string) => { calls.push({ op: 'delete', key }); stored.delete(key); },
    file: (key: string) => ({
      arrayBuffer: async () => { calls.push({ op: 'get', key }); throw Object.assign(new Error('not found'), { code: 'NoSuchKey' }); },
      stat: async () => { calls.push({ op: 'stat', key }); throw Object.assign(new Error('not found'), { code: 'NoSuchKey' }); },
    }),
    list: async () => ({ contents: [] }),
  };
  host = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 12, vol_config_fingerprint = ${fp}, internal_ip = '127.0.0.1', proxy_reachable = true,
             last_heartbeat = now(), metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 3}'::jsonb WHERE id = ${host}`;
});

beforeEach(() => { calls.length = 0; stored.clear(); onCopy = null; });

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { volS3, __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(null);
  volS3()!.client = realClient;
  for (const o of orgs) {
    await pg`DELETE FROM volume_commits WHERE org_id = ${o}`;
    await pg`DELETE FROM volumes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  for (const k of emptyKeys) await pg`DELETE FROM region_state WHERE key = ${k}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${host}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg.end();
});

/** An org whose volume-count limit is `max`, holding `used` volumes, with its tier's empty image built. */
async function org(max: number, used: number) {
  const orgId = await makeOrg(pg);
  orgs.push(orgId);
  const { patchOrgOverride, volLimits } = await import('../config');
  await patchOrgOverride(orgId, { set: { volMaxCount: max } }, 'createRefusalOrder.int');
  const gib = volLimits(orgId).volMaxGiB;
  const key = `vol.empty.${fp}.${gib}`;
  if (!emptyKeys.has(key)) {
    const { recordEmptyImage } = await import('./service');
    await recordEmptyImage(fp, gib, sha('3'), sha('4'), host);
    emptyKeys.add(key);
  }
  for (let i = 0; i < used; i++) await otherVolume(orgId, `held-${i}-${Date.now().toString(36)}`);
  return orgId;
}

/** Another volume of the org, as a concurrent create would insert it. */
async function otherVolume(orgId: string, name: string) {
  const { newVolumeId } = await import('./paths');
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format)
           VALUES (${newVolumeId()}, ${orgId}, ${name}, 'vol', 'vold', 'volume', 'available', 2, ${2 * GIB}, ${fp}, 2)`;
}

const countVolumes = async (orgId: string) => Number((await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`)[0]!.n);

dbTest('a create over the volume-count limit makes no object-storage call and is refused with the same 403', async () => {
  const orgId = await org(1, 1);
  const { createVolume } = await import('./service');
  for (const temporary of [false, true]) {
    await expect(createVolume(orgId, { name: `over-${Date.now().toString(36)}`, temporary, author })).rejects.toMatchObject({
      status: 403, code: 'quota_exceeded', message: 'organization has reached its 1 volume limit',
      extra: { limit: 'volumes', max: 1, used: 1, requested: 1 },
    });
  }
  expect(calls).toEqual([]);
  expect(await countVolumes(orgId)).toBe(1);
});

dbTest('a create onto a taken name makes no object-storage call and is refused with the same 409', async () => {
  const orgId = await org(10, 0);
  const taken = `taken-${Date.now().toString(36)}`;
  await otherVolume(orgId, taken);
  const { createVolume } = await import('./service');
  await expect(createVolume(orgId, { name: taken.toUpperCase(), author })).rejects.toMatchObject({
    status: 409, code: 'volume_exists', extra: { name: taken.toUpperCase() },
  });
  expect(calls).toEqual([]);
});

dbTest('a create refused inside its transaction (a concurrent create took the last slot) leaves no objects', async () => {
  const orgId = await org(1, 0);
  // The early check passes (0 of 1); the slot is taken while the files copy.
  onCopy = () => otherVolume(orgId, `racer-${Date.now().toString(36)}`);
  const { createVolume } = await import('./service');
  await expect(createVolume(orgId, { name: `late-${Date.now().toString(36)}`, author })).rejects.toMatchObject({
    status: 403, code: 'quota_exceeded', extra: { limit: 'volumes', max: 1, used: 1, requested: 1 },
  });
  const copied = calls.filter((c) => c.op === 'copy').map((c) => c.key);
  expect(copied.length).toBe(2);
  const deleted = new Set(calls.filter((c) => c.op === 'delete').map((c) => c.key));
  expect(copied.filter((k) => !deleted.has(k))).toEqual([]);
  expect([...stored]).toEqual([]);
  expect(await countVolumes(orgId)).toBe(1);
});

dbTest('a create within the limit copies the empty image and deletes nothing', async () => {
  const orgId = await org(2, 1);
  const { createVolume } = await import('./service');
  const { volS3, commitDir } = await import('./s3');
  const v = await createVolume(orgId, { name: `ok-${Date.now().toString(36)}`, author });
  const dir = commitDir(volS3()!.cfg, orgId, v.id, v.headCommitId!);
  expect(calls.filter((c) => c.op === 'copy').map((c) => c.key).sort()).toEqual([`${dir}image.json`, `${dir}index.bin`]);
  expect(calls.filter((c) => c.op === 'delete')).toEqual([]);
  expect(v.gatewayHostId).toBe(host);
  expect(await countVolumes(orgId)).toBe(2);
});

dbTest('a create at a caller\'s size class (a runner cache\'s size_gb) is made at it; a size the org may not have is refused before any object call', async () => {
  const orgId = await org(10, 0);
  const { patchOrgOverride, volLimits } = await import('../config');
  await patchOrgOverride(orgId, { set: { volMaxGiB: 100, volMaxStoredGiB: 0 } }, 'createRefusalOrder.int');
  expect(volLimits(orgId).volNewGiB).toBe(100);
  const key = `vol.empty.${fp}.50`;
  const { recordEmptyImage, createVolume } = await import('./service');
  if (!emptyKeys.has(key)) { await recordEmptyImage(fp, 50, sha('5'), sha('6'), host); emptyKeys.add(key); }
  const v = await createVolume(orgId, { name: `sized-${Date.now().toString(36)}`, author, sizeGiB: 50 });
  expect([Number(v.sizeGb), Number(v.maxBytes)]).toEqual([50, 50 * GIB]);
  calls.length = 0;
  for (const sizeGiB of [60, 250]) {
    await expect(createVolume(orgId, { name: `bad-${sizeGiB}-${Date.now().toString(36)}`, author, sizeGiB })).rejects.toMatchObject({ status: 400, code: 'bad_request' });
  }
  expect(calls).toEqual([]);
});
