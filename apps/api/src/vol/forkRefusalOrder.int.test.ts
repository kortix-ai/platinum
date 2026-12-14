// A fork that is going to be refused (over the volume-count limit, onto a
// taken name) is refused before any object-storage call; one refused inside
// its transaction (a concurrent create took the slot) removes what it copied.
// The object store is an in-memory key set: copies add the destination,
// deletes remove it.
process.env.PT_S3_BUCKET ??= 'fork-refusal-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const pg = intPg();
const GIB = 1024 ** 3;
const author = { kind: 'system', id: 'test', userId: null } as any;
const sha = (c: string) => c.repeat(64).slice(0, 64);
const orgs: string[] = [];

/** Every object call the fork makes, and the keys it left in the store. */
const calls: Array<{ op: string; key: string }> = [];
const stored = new Set<string>();
let onCopy: (() => Promise<void>) | null = null;
let realClient: any = null;

beforeAll(async () => {
  if (!DB_READY) return;
  const { volS3, __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(async (_src, dst) => {
    calls.push({ op: 'copy', key: dst });
    const hook = onCopy;
    onCopy = null;
    if (hook) await hook();
    stored.add(dst);
  });
  const s3 = volS3()!;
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
  const { K, setConfig } = await import('../config');
  // A fork keeps its source's size: no image to grow in a stubbed store.
  await setConfig(K.VOL_FORK_GROW, false, 'forkRefusalOrder.int');
});

beforeEach(() => { calls.length = 0; stored.clear(); onCopy = null; });

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { volS3, __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(null);
  volS3()!.client = realClient;
  const { K } = await import('../config');
  await pg`DELETE FROM app_config WHERE key = ${K.VOL_FORK_GROW}`.catch(() => {});
  for (const o of orgs) {
    await pg`DELETE FROM volume_commits WHERE org_id = ${o}`;
    await pg`DELETE FROM volumes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg.end();
});

/** An org whose volume-count limit is `max`, holding one source volume (which counts). */
async function orgWithSource(max: number) {
  const orgId = await makeOrg(pg);
  orgs.push(orgId);
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(orgId, { set: { volMaxCount: max } }, 'forkRefusalOrder.int');
  const { newCommitId, newVolumeId } = await import('./paths');
  const id = newVolumeId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, durable_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${`src-${id.slice(-12).toLowerCase()}`}, 'vol', 'vold', 'volume', 'available', 2, ${2 * GIB}, ${sha('f')}, 2, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, meta_flushed)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('5')}, ${sha('6')}, ${2 * GIB}, true, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  const { db } = await import('../db/client');
  const { volumes, volumeCommits } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  const [vol] = await db.select().from(volumes).where(eq(volumes.id, id)).limit(1);
  const [at] = await db.select().from(volumeCommits).where(eq(volumeCommits.id, head)).limit(1);
  return { orgId, vol: vol as any, at: at as any };
}

/** Another volume of the org, as a concurrent create would insert it. */
async function otherVolume(orgId: string, name: string) {
  const { newVolumeId } = await import('./paths');
  const id = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format)
           VALUES (${id}, ${orgId}, ${name}, 'vol', 'vold', 'volume', 'available', 2, ${2 * GIB}, ${sha('f')}, 2)`;
}

const countVolumes = async (orgId: string) => Number((await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`)[0]!.n);

dbTest('a fork over the volume-count limit makes no object-storage call and is refused with the same 403', async () => {
  const { orgId, vol, at } = await orgWithSource(1);
  const { forkVolume } = await import('./service');
  await expect(forkVolume(vol, at, `over-${Date.now().toString(36)}`, author)).rejects.toMatchObject({
    status: 403, code: 'quota_exceeded', message: 'organization has reached its 1 volume limit',
    extra: { limit: 'volumes', max: 1, used: 1, requested: 1 },
  });
  expect(calls).toEqual([]);
  expect([...stored]).toEqual([]);
  expect(await countVolumes(orgId)).toBe(1);
});

dbTest('a fork onto a taken name makes no object-storage call and is refused with the same 409', async () => {
  const { orgId, vol, at } = await orgWithSource(10);
  const taken = `taken-${Date.now().toString(36)}`;
  await otherVolume(orgId, taken);
  const { forkVolume } = await import('./service');
  await expect(forkVolume(vol, at, taken.toUpperCase(), author)).rejects.toMatchObject({
    status: 409, code: 'volume_exists', extra: { name: taken.toUpperCase() },
  });
  expect(calls).toEqual([]);
});

dbTest('a fork refused inside its transaction (a concurrent create took the last slot) leaves no objects', async () => {
  const { orgId, vol, at } = await orgWithSource(2);
  // The early check passes (1 of 2); the slot is taken while the files copy.
  onCopy = () => otherVolume(orgId, `racer-${Date.now().toString(36)}`);
  const { forkVolume } = await import('./service');
  await expect(forkVolume(vol, at, `late-${Date.now().toString(36)}`, author)).rejects.toMatchObject({
    status: 403, code: 'quota_exceeded', extra: { limit: 'volumes', max: 2, used: 2, requested: 1 },
  });
  const copied = calls.filter((c) => c.op === 'copy').map((c) => c.key);
  expect(copied.length).toBe(3);
  expect(calls.filter((c) => c.op === 'delete').map((c) => c.key).sort()).toEqual([...copied].sort());
  expect([...stored]).toEqual([]);
  expect(await countVolumes(orgId)).toBe(2);
});

dbTest('a fork within the limit copies the source commit\'s files and deletes nothing', async () => {
  const { orgId, vol, at } = await orgWithSource(2);
  const { forkVolume } = await import('./service');
  const { volS3, commitDir } = await import('./s3');
  const fork = await forkVolume(vol, at, `ok-${Date.now().toString(36)}`, author);
  const dir = commitDir(volS3()!.cfg, orgId, fork.id, fork.headCommitId!);
  expect(calls.filter((c) => c.op === 'copy').map((c) => c.key).sort()).toEqual([`${dir}boottrace.bin`, `${dir}image.json`, `${dir}index.bin`]);
  expect(calls.filter((c) => c.op === 'delete')).toEqual([]);
  expect(fork.forkedFromCommitId).toBe(at.id);
  expect(await countVolumes(orgId)).toBe(2);
});
