// THE ARCHIVE MEMORY DROP, against a real Postgres and the real live-set read.
//
// What has to hold, each pinned below:
//
//   1. OFF changes nothing, and dry run (the default under ON) writes nothing.
//   2. A drop takes the memory manifest out of casGC's live set (readLiveSet),
//      so the chunk sweep reclaims it, and leaves the rootfs in it.
//   3. The row becomes the explicit DISK-ONLY shape its unarchive restores from,
//      and RESTORABLE still counts it, so no destroying path sees it as lost.
//   4. Every refusal: too young (by GREATEST(archived_at, stopped_at)), S3 does
//      not answer for the rootfs/sidecar/descriptor, a command in flight, the
//      per-pass cap, another bucket.
//   5. The tarball and backup reapers do not list a disk-only row.
//   6. The undo puts the key back, and refuses while the flag is on.
//   7. The candidate read is a range of sandboxes_archived_mem_drop_idx.
//
// S3 is a stand-in keyed by object, and the fleet's answer is stated (the real
// gate reads every ready host in the database, and int files run in parallel;
// archiveTarballReap.test.ts pins the gate itself). Every row lives in a bucket
// of its own so no other file's archived rows are ever candidates here.
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn } from 'bun:test';
import { randomBytes } from 'node:crypto';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { db } from './db/client';
import { K, resetConfig, setConfig } from './config';
import {
  dropArchivedMemory, listArchiveMemoryDropCandidates, resetArchiveMemoryDropCursor, restoreDroppedArchiveMemory,
} from './archiveMemoryDrop';
import { liveManifestKeysClocked } from './casGC';
import { restorable } from './destruction';
import { listArchiveReapCandidates } from './archiveTarballReap';
import { listArchivedBackupReapCandidates } from './storageReclaim';
import { hasCompleteImmutableResumeRefs, hasDiskOnlyImmutableResumeRefs, unarchiveSnapRefsPayloadFor } from './migration';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const ids: string[] = [];
const BUCKET = `test-archmem-${process.pid}-${randomBytes(3).toString('hex')}`;
const GIB = 1024 ** 3;
const OK_FLEET = async () => ({ ok: true as const });

type Obj = { body: string; etag: string };
/** An S3 stand-in with the two calls the pass makes: file(key).stat() and .text(). */
function fakeS3(objects: Map<string, Obj>) {
  return {
    file: (key: string) => ({
      stat: async () => {
        const o = objects.get(key);
        if (!o) throw new Error('NoSuchKey');
        return { size: o.body.length, etag: o.etag };
      },
      text: async () => {
        const o = objects.get(key);
        if (!o) throw new Error('NoSuchKey');
        return o.body;
      },
    }),
  };
}

type Box = { id: string; gen: string; base: string; objects: Map<string, Obj> };

/** An archived box with complete, current refs; its archive completed when it stopped. */
async function archived(opts: { stoppedDaysAgo?: number } = {}): Promise<Box> {
  const stoppedDaysAgo = opts.stoppedDaysAgo ?? 30;
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'archived' });
  ids.push(id);
  const gen = `${Date.now()}-${randomBytes(16).toString('hex')}`;
  const base = `prod/vms/${id}/generations/${gen}`;
  await pg!`
    UPDATE sandboxes SET
      state = 'archived', cpu = 2, ram_mb = 1024, region = 'test-dc',
      snap_refs_bucket = ${BUCKET}, snap_refs_generation = ${gen},
      snap_refs_rootfs_key = ${`${base}/rootfs.manifest`}, snap_refs_rootfs_size = ${8 * GIB},
      snap_refs_mem_key = ${`${base}/memory.manifest`}, snap_refs_mem_size = ${4 * GIB},
      snap_refs_sidecar_key = ${`${base}/sidecar.tar`}, snap_refs_sidecar_size = 4096,
      snap_refs_descriptor_key = ${`${base}/resume-v2.json`}, snap_refs_descriptor_etag = ${`"etag-${id}"`},
      stopped_at = now() - make_interval(days => ${stoppedDaysAgo}),
      snap_refs_uploaded_at = now() - make_interval(days => ${stoppedDaysAgo}) + interval '1 minute',
      archived_at = now() - make_interval(days => ${stoppedDaysAgo}) + interval '2 minutes'
    WHERE id = ${id}`;
  return { id, gen, base, objects: new Map() };
}

async function setArchivedAt(id: string, daysAgo: number | null) {
  if (daysAgo === null) await pg!`UPDATE sandboxes SET archived_at = NULL WHERE id = ${id}`;
  else await pg!`UPDATE sandboxes SET archived_at = now() - make_interval(days => ${daysAgo}) WHERE id = ${id}`;
}

/** The objects a disk-only restore reads (plus the memory manifest), as the host wrote them. */
function publish(b: Box, objects: Map<string, Obj>, mutate?: (d: any) => void) {
  const d: any = {
    version: 2, sandboxId: b.id, generation: b.gen, createdAt: new Date().toISOString(), s3Bucket: BUCKET,
    rootfs: { manifestKey: `${b.base}/rootfs.manifest`, manifestSHA256: 'a'.repeat(64), logicalSize: 8 * GIB, chunkSize: 4 << 20 },
    memory: { manifestKey: `${b.base}/memory.manifest`, manifestSHA256: 'b'.repeat(64), logicalSize: 4 * GIB, chunkSize: 4 << 20 },
    sidecar: { key: `${b.base}/sidecar.tar`, sha256: 'c'.repeat(64), size: 4096 },
  };
  mutate?.(d);
  objects.set(`${b.base}/resume-v2.json`, { body: JSON.stringify(d), etag: `"etag-${b.id}"` });
  objects.set(`${b.base}/rootfs.manifest`, { body: 'rootfs manifest', etag: '"r"' });
  objects.set(`${b.base}/memory.manifest`, { body: 'memory manifest', etag: '"m"' });
  objects.set(`${b.base}/sidecar.tar`, { body: 'x'.repeat(4096), etag: '"s"' });
}

const row = async (id: string) => (await pg!`
  SELECT snap_refs_mem_key, snap_refs_mem_size, snap_refs_rootfs_key, snap_refs_generation,
         snap_refs_mem_dropped_key, snap_refs_mem_dropped_size, snap_refs_mem_dropped_gen, snap_refs_mem_dropped_at
    FROM sandboxes WHERE id = ${id}`)[0] as any;

/** The row as the TS predicates read it (drizzle's camelCase). */
const refsRow = async (id: string) => {
  const [r] = await db.execute(sql`
    SELECT snap_refs_rootfs_key, snap_refs_rootfs_size, snap_refs_mem_key, snap_refs_mem_size,
           snap_refs_sidecar_key, snap_refs_sidecar_size, snap_refs_bucket, snap_refs_descriptor_key,
           snap_refs_descriptor_etag, snap_refs_generation, snap_refs_mem_dropped_gen,
           snap_refs_uploaded_at, stopped_at, snap_refs_capture_token, snap_capture_token
      FROM sandboxes WHERE id = ${id}`) as any[];
  return {
    snapRefsRootfsKey: r.snap_refs_rootfs_key, snapRefsRootfsSize: Number(r.snap_refs_rootfs_size),
    snapRefsMemKey: r.snap_refs_mem_key, snapRefsMemSize: r.snap_refs_mem_size == null ? null : Number(r.snap_refs_mem_size),
    snapRefsSidecarKey: r.snap_refs_sidecar_key, snapRefsSidecarSize: Number(r.snap_refs_sidecar_size),
    snapRefsBucket: r.snap_refs_bucket, snapRefsDescriptorKey: r.snap_refs_descriptor_key,
    snapRefsDescriptorEtag: r.snap_refs_descriptor_etag, snapRefsGeneration: r.snap_refs_generation,
    snapRefsMemDroppedGen: r.snap_refs_mem_dropped_gen,
    snapRefsUploadedAt: r.snap_refs_uploaded_at ? new Date(r.snap_refs_uploaded_at) : null,
    stoppedAt: r.stopped_at ? new Date(r.stopped_at) : null,
    snapRefsCaptureToken: r.snap_refs_capture_token, snapCaptureToken: r.snap_capture_token,
  };
};

const liveKeys = async (id: string) =>
  (await liveManifestKeysClocked()).manifests.filter((m) => m.key.includes(id)).map((m) => m.key).sort();

const isRestorable = async (id: string) =>
  ((await db.execute(sql`SELECT ${restorable()} AS ok FROM sandboxes WHERE id = ${id}`)) as any[])[0].ok as boolean;

const pass = (objects: Map<string, Obj>, o: { dryRun: boolean; limit?: number } = { dryRun: false }) =>
  dropArchivedMemory({ dryRun: o.dryRun, limit: o.limit ?? 1000, q: db, s3: { bucket: BUCKET, client: fakeS3(objects) }, fleetGate: OK_FLEET });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', unarchiveRefsV: 2 });
  TPL = await makeTemplate(pg, { hostId: HOST });
});

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.ARCHIVE_DROP_MEMORY, 'archiveMemoryDrop.int');
  await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${ids}::text[])`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids}::text[])`;
  await pg`DELETE FROM sandboxes WHERE id = ANY(${ids}::text[])`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

beforeEach(async () => {
  resetArchiveMemoryDropCursor();
  if (DB_READY) await setConfig(K.ARCHIVE_DROP_MEMORY, true, 'archiveMemoryDrop.int');
});

describe('the gates before anything changes', () => {
  dbTest('OFF (the shipped default) reads nothing and changes nothing', async () => {
    await resetConfig(K.ARCHIVE_DROP_MEMORY, 'archiveMemoryDrop.int');
    const b = await archived();
    publish(b, b.objects);
    const r = await pass(b.objects);
    expect(r.gate.ok).toBe(false);
    expect((r.gate as any).reason).toContain('flags.archive_drop_memory is off');
    expect(r.listed).toBe(0);
    expect((await row(b.id)).snap_refs_mem_key).toBe(`${b.base}/memory.manifest`);
    expect(await liveKeys(b.id)).toEqual([`${b.base}/memory.manifest`, `${b.base}/rootfs.manifest`]);
  });

  dbTest('DRY RUN verifies in S3, names the row it would change, and writes nothing', async () => {
    const b = await archived();
    publish(b, b.objects);
    const log = spyOn(console, 'log');
    try {
      const r = await pass(b.objects, { dryRun: true });
      expect(r.ids).toContain(b.id);
      expect(log.mock.calls.some((c) => String(c[0]).includes(`DRY-RUN would drop ${b.id}`))).toBe(true);
    } finally {
      log.mockRestore();
    }
    const after = await row(b.id);
    expect(after.snap_refs_mem_key).toBe(`${b.base}/memory.manifest`);
    expect(after.snap_refs_mem_dropped_key).toBeNull();
    expect(await liveKeys(b.id)).toEqual([`${b.base}/memory.manifest`, `${b.base}/rootfs.manifest`]);
  });

  dbTest('a fleet with a host that cannot restore disk-only refs drops nothing', async () => {
    const b = await archived();
    publish(b, b.objects);
    const r = await dropArchivedMemory({
      dryRun: false, limit: 1000, q: db, s3: { bucket: BUCKET, client: fakeS3(b.objects) },
      fleetGate: async () => ({ ok: false, reason: '1 of 2 hosts cannot unarchive from snap_refs (need unarchiveRefsV>=2)' }),
    });
    expect(r.gate.ok).toBe(false);
    expect((await row(b.id)).snap_refs_mem_key).toBe(`${b.base}/memory.manifest`);
  });
});

describe('THE LIVE SET: a drop un-pins the memory image and nothing else', () => {
  dbTest('readLiveSet stops listing the memory manifest and keeps the rootfs', async () => {
    const b = await archived();
    publish(b, b.objects);
    expect(await liveKeys(b.id)).toEqual([`${b.base}/memory.manifest`, `${b.base}/rootfs.manifest`]);

    const r = await pass(b.objects);
    expect(r.ids).toContain(b.id);

    // The sweep's live set: the rootfs a cold boot reads is still protected,
    // the RAM image is not, so its chunks are reclaimed.
    expect(await liveKeys(b.id)).toEqual([`${b.base}/rootfs.manifest`]);
    const after = await row(b.id);
    expect(after.snap_refs_mem_key).toBeNull();
    expect(after.snap_refs_mem_size).toBeNull();
    // Recorded for the undo, against the generation it came from.
    expect(after.snap_refs_mem_dropped_key).toBe(`${b.base}/memory.manifest`);
    expect(Number(after.snap_refs_mem_dropped_size)).toBe(4 * GIB);
    expect(after.snap_refs_mem_dropped_gen).toBe(b.gen);
    expect(after.snap_refs_mem_dropped_at).not.toBeNull();
    expect(after.snap_refs_rootfs_key).toBe(`${b.base}/rootfs.manifest`);
  });

  dbTest('the row is the explicit DISK-ONLY shape, restorable, and its unarchive says so', async () => {
    const b = await archived();
    publish(b, b.objects);
    await pass(b.objects);
    const refs = await refsRow(b.id);
    expect(hasCompleteImmutableResumeRefs(refs)).toBe(false);   // no memory resume any more
    expect(hasDiskOnlyImmutableResumeRefs(refs)).toBe(true);
    const payload = unarchiveSnapRefsPayloadFor(refs)!;
    expect(payload.diskOnly).toBe(true);
    expect(payload).not.toHaveProperty('memManifestKey');
    expect(payload.rootfsManifestKey).toBe(`${b.base}/rootfs.manifest`);
    expect(await isRestorable(b.id)).toBe(true);
  });

  dbTest('a memory key that is merely MISSING is not disk-only and not restorable', async () => {
    // The shape before this change: what RESTORABLE and the payload must still refuse.
    const b = await archived();
    await pg!`UPDATE sandboxes SET snap_refs_mem_key = NULL, snap_refs_mem_size = NULL WHERE id = ${b.id}`;
    const refs = await refsRow(b.id);
    expect(hasDiskOnlyImmutableResumeRefs(refs)).toBe(false);
    expect(unarchiveSnapRefsPayloadFor(refs)).toBeNull();
    // FALSE, not NULL: NOT RESTORABLE must stay TRUE for it, as before the drop existed.
    expect(await isRestorable(b.id)).toBe(false);
    const [n] = await db.execute(sql`SELECT NOT ${restorable()} AS destroyable FROM sandboxes WHERE id = ${b.id}`) as any[];
    expect(n.destroyable).toBe(true);
  });

  dbTest('a later stop\'s refs void the disk-only shape with no extra write', async () => {
    const b = await archived();
    publish(b, b.objects);
    await pass(b.objects);
    const next = `${Date.now() + 1}-${randomBytes(16).toString('hex')}`;
    await pg!`UPDATE sandboxes SET snap_refs_generation = ${next} WHERE id = ${b.id}`;
    expect(hasDiskOnlyImmutableResumeRefs(await refsRow(b.id))).toBe(false);
  });
});

describe('the refusals', () => {
  dbTest('a young archive keeps its memory, by its ARCHIVE time, not its stop', async () => {
    const young = await archived({ stoppedDaysAgo: 2 });
    publish(young, young.objects);
    // Stopped a month ago, archived two days ago: two days old.
    const late = await archived({ stoppedDaysAgo: 30 });
    publish(late, late.objects);
    await setArchivedAt(late.id, 2);
    // An archive older than archived_at reads as its stop.
    const legacy = await archived({ stoppedDaysAgo: 30 });
    publish(legacy, legacy.objects);
    await setArchivedAt(legacy.id, null);
    const objects = new Map([...young.objects, ...late.objects, ...legacy.objects]);
    const r = await pass(objects);
    expect(r.ids).not.toContain(young.id);
    expect(r.ids).not.toContain(late.id);
    expect(r.ids).toContain(legacy.id);
    expect((await row(young.id)).snap_refs_mem_key).not.toBeNull();
    expect((await row(late.id)).snap_refs_mem_key).not.toBeNull();
  });

  dbTest('NEVER without the rootfs manifest answering in S3 at that moment', async () => {
    const b = await archived();
    publish(b, b.objects);
    b.objects.delete(`${b.base}/rootfs.manifest`);
    const r = await pass(b.objects);
    expect(r.ids).not.toContain(b.id);
    expect(r.unresolved).toBeGreaterThanOrEqual(1);
    expect((await row(b.id)).snap_refs_mem_key).toBe(`${b.base}/memory.manifest`);
  });

  dbTest('an empty rootfs manifest, a missing sidecar or descriptor, or a descriptor naming other bytes: refused', async () => {
    const cases: Array<[string, (b: Box) => void]> = [
      ['empty rootfs', (b) => b.objects.set(`${b.base}/rootfs.manifest`, { body: '', etag: '"r"' })],
      ['no sidecar', (b) => b.objects.delete(`${b.base}/sidecar.tar`)],
      ['no descriptor', (b) => b.objects.delete(`${b.base}/resume-v2.json`)],
      ['descriptor of another rootfs', (b) => publish(b, b.objects, (d) => { d.rootfs.manifestKey += '.other'; })],
      ['descriptor of another rootfs size', (b) => publish(b, b.objects, (d) => { d.rootfs.logicalSize += 1; })],
      ['descriptor of another sidecar', (b) => publish(b, b.objects, (d) => { d.sidecar.size += 1; })],
      ['descriptor with another etag', (b) => b.objects.set(`${b.base}/resume-v2.json`, { ...b.objects.get(`${b.base}/resume-v2.json`)!, etag: '"other"' })],
    ];
    for (const [why, breakIt] of cases) {
      const b = await archived();
      publish(b, b.objects);
      breakIt(b);
      resetArchiveMemoryDropCursor();
      const r = await pass(b.objects);
      expect({ why, dropped: r.ids.includes(b.id) }).toEqual({ why, dropped: false });
      expect((await row(b.id)).snap_refs_mem_key).toBe(`${b.base}/memory.manifest`);
    }
  });

  dbTest('a command in flight on the box keeps its memory', async () => {
    const b = await archived();
    publish(b, b.objects);
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
              VALUES (${`cmd_archmem_${b.id}`}, ${HOST}, ${b.id}, 'sandbox.unarchive', '{}'::jsonb, 'pending', now())`;
    const r = await pass(b.objects);
    expect(r.ids).not.toContain(b.id);
    expect((await row(b.id)).snap_refs_mem_key).toBe(`${b.base}/memory.manifest`);
  });

  dbTest('a row of another bucket is not judged', async () => {
    const b = await archived();
    publish(b, b.objects);
    const r = await dropArchivedMemory({ dryRun: false, limit: 1000, q: db, s3: { bucket: `${BUCKET}-other`, client: fakeS3(b.objects) }, fleetGate: OK_FLEET });
    expect(r.ids).not.toContain(b.id);
    expect((await row(b.id)).snap_refs_mem_key).toBe(`${b.base}/memory.manifest`);
  });

  dbTest('the per-pass cap bounds a pass, and the next pass carries on', async () => {
    const objects = new Map<string, Obj>();
    const boxes: Box[] = [];
    for (let i = 0; i < 3; i++) {
      const b = await archived({ stoppedDaysAgo: 3650 + i });   // older than anything else in the database
      publish(b, objects);
      boxes.push(b);
    }
    const first = await pass(objects, { dryRun: false, limit: 2 });
    expect(first.listed).toBe(2);
    expect(first.dropped).toBeLessThanOrEqual(2);
    const second = await pass(objects, { dryRun: false, limit: 2 });
    const dropped = [...first.ids, ...second.ids];
    for (const b of boxes) expect(dropped).toContain(b.id);
  });
});

describe('what a disk-only row keeps', () => {
  dbTest('the tarball and backup reapers do not list it', async () => {
    const b = await archived();
    publish(b, b.objects);
    await pg!`UPDATE sandboxes SET archive_s3_key = ${`prod/archives/${b.id}.tar.zst`}, backup_s3_key = ${`prod/backups/${b.id}.tar.zst`} WHERE id = ${b.id}`;
    // The control: with its memory image it is a candidate for both.
    expect((await listArchiveReapCandidates({ limit: 1000 })).map((c) => c.id)).toContain(b.id);
    expect((await listArchivedBackupReapCandidates({ limit: 1000 })).map((c) => c.id)).toContain(b.id);
    await pass(b.objects);
    expect((await row(b.id)).snap_refs_mem_key).toBeNull();
    // Disk-only: both keep their copy, the last one holding its guest RAM.
    expect((await listArchiveReapCandidates({ limit: 1000 })).map((c) => c.id)).not.toContain(b.id);
    expect((await listArchivedBackupReapCandidates({ limit: 1000 })).map((c) => c.id)).not.toContain(b.id);
  });
});

describe('the undo', () => {
  dbTest('refuses while the flag is on, then puts the key back and re-pins the image', async () => {
    const b = await archived();
    publish(b, b.objects);
    await pass(b.objects);
    expect(await liveKeys(b.id)).toEqual([`${b.base}/rootfs.manifest`]);

    const refused = await restoreDroppedArchiveMemory({ dryRun: false, ids: [b.id], q: db, s3: { bucket: BUCKET, client: fakeS3(b.objects) } });
    expect(refused.refused).toContain('flags.archive_drop_memory is on');
    expect((await row(b.id)).snap_refs_mem_key).toBeNull();

    await resetConfig(K.ARCHIVE_DROP_MEMORY, 'archiveMemoryDrop.int');
    const dry = await restoreDroppedArchiveMemory({ dryRun: true, ids: [b.id], q: db, s3: { bucket: BUCKET, client: fakeS3(b.objects) } });
    expect(dry.ids).toEqual([b.id]);
    expect((await row(b.id)).snap_refs_mem_key).toBeNull();

    const done = await restoreDroppedArchiveMemory({ dryRun: false, ids: [b.id], q: db, s3: { bucket: BUCKET, client: fakeS3(b.objects) } });
    expect(done.ids).toEqual([b.id]);
    const after = await row(b.id);
    expect(after.snap_refs_mem_key).toBe(`${b.base}/memory.manifest`);
    expect(Number(after.snap_refs_mem_size)).toBe(4 * GIB);
    expect(after.snap_refs_mem_dropped_key).toBeNull();
    expect(hasCompleteImmutableResumeRefs(await refsRow(b.id))).toBe(true);
    expect(await liveKeys(b.id)).toEqual([`${b.base}/memory.manifest`, `${b.base}/rootfs.manifest`]);
  });

  dbTest('does not put back a manifest S3 no longer holds, nor one past its window', async () => {
    const gone = await archived();
    publish(gone, gone.objects);
    const old = await archived();
    publish(old, old.objects);
    const objects = new Map([...gone.objects, ...old.objects]);
    await pass(objects);
    await resetConfig(K.ARCHIVE_DROP_MEMORY, 'archiveMemoryDrop.int');
    objects.delete(`${gone.base}/memory.manifest`);
    await pg!`UPDATE sandboxes SET snap_refs_mem_dropped_at = now() - interval '8 days' WHERE id = ${old.id}`;
    const r = await restoreDroppedArchiveMemory({ dryRun: false, ids: [gone.id, old.id], q: db, s3: { bucket: BUCKET, client: fakeS3(objects) } });
    expect(r.ids).toEqual([]);
    expect((await row(gone.id)).snap_refs_mem_key).toBeNull();
    expect((await row(old.id)).snap_refs_mem_key).toBeNull();
  });
});

describe('the candidate read', () => {
  dbTest('is a range of sandboxes_archived_mem_drop_idx', async () => {
    let plan = '';
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      await listArchiveMemoryDropCandidates({
        afterDays: 7, limit: 50,
        q: { execute: async (s: any) => { plan = ((await tx.execute(sql`EXPLAIN ${s}`)) as any[]).map((r: any) => r['QUERY PLAN']).join('\n'); return []; } },
      });
    });
    expect(plan).toContain('sandboxes_archived_mem_drop_idx');
  });
});
