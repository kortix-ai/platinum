// The storage-leak reapers against the real schema: the candidate SQL, the
// pinned re-reads, the pointer clears, the ledger and in-flight reads, and the
// partial indexes they stand on. S3 is an in-memory bucket (test/fakeBucket.ts)
// so every delete is observable and a dry run can be proven to touch nothing.
import { expect, beforeAll, afterAll, beforeEach, describe } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { dbControl } from './db/client';
import { FakeBucket } from './test/fakeBucket';
import { mintBuildContextKey } from './buildContextKey';
import {
  __setLeakReapS3ForTest, __setPagePaceForTest, __resetMemoryCursorsForTest, FOREIGN_OBJECT_KEY,
  reapUnrestorableTombstones, reapArchivedBackupsBehindTarball, reapSnapshotGenerations, reapBuildContexts,
  reapOrphanTemplateDirs, tombstoneCandidatesSql, behindTarballCandidatesSql,
} from './storageLeakReap';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const made: string[] = [];
const tpls: string[] = [];
let bucket: FakeBucket;

const H = 3_600_000;
const DAY = 24 * H;
const apply = { mode: 'apply' as const, maxObjects: 10_000, budgetMs: 60_000 };
const dry = { mode: 'dry_run' as const, maxObjects: 10_000, budgetMs: 60_000 };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
  __setPagePaceForTest(0);
});
afterAll(async () => {
  __setLeakReapS3ForTest(null);
  __setPagePaceForTest(null);
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM apps WHERE org_id = ${ORG}`;
  for (const id of made) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    await pg`DELETE FROM sandbox_deletions WHERE sandbox_id = ${id}`;
  }
  for (const id of [...tpls, TPL]) await pg`DELETE FROM templates WHERE id = ${id}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});
beforeEach(() => {
  bucket = new FakeBucket('test-bucket', 'prod');
  __setLeakReapS3ForTest(bucket.env());
  __resetMemoryCursorsForTest();
});

const sbx = async (state = 'stopped') => {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state });
  made.push(id);
  return id;
};
const col = async (id: string) => (await pg!`
  SELECT backup_s3_key, archive_s3_key, backup_state, snap_refs_generation, deleted_at FROM sandboxes WHERE id = ${id}`)[0] as any;

/** A tombstone written the way production writes one: the deleted_at edge fires the ledger trigger. */
async function tombstone(o: { ageH: number; cause?: string | null; archive?: boolean; backupKey?: string; clearCauseAfter?: boolean; object?: boolean }) {
  const id = await sbx();
  const bk = o.backupKey ?? `prod/backups/${id}.tar.zst`;
  await pg!`UPDATE sandboxes SET backup_s3_key = ${bk}, backup_s3_bucket = 'test-bucket', backup_s3_etag = ${`"b-${id}"`},
              backup_size_bytes = 100, backup_state = 'completed',
              archive_s3_key = ${o.archive ? `prod/archives/${id}.tar.zst` : null}, archive_s3_etag = ${o.archive ? `"a-${id}"` : null},
              archived_size_bytes = ${o.archive ? 200 : null}, error_message = ${o.cause ?? null}
            WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET deleted_at = now() - make_interval(hours => ${o.ageH}), state = 'deleted' WHERE id = ${id}`;
  if (o.clearCauseAfter) await pg!`UPDATE sandboxes SET error_message = NULL WHERE id = ${id}`;
  if (o.object !== false) {
    bucket.put(bk, { etag: `"b-${id}"`, size: 100, ageMs: 3 * DAY });
    if (o.archive) bucket.put(`prod/archives/${id}.tar.zst`, { etag: `"a-${id}"`, size: 200, ageMs: 3 * DAY });
  }
  return id;
}

// ── the indexes are the plans ────────────────────────────────────────────────

describe('the reapers read their partial indexes, not the sandboxes heap', () => {
  // On a near-empty test table every plan costs nothing, so the planner's pick
  // proves little. What must hold is that the partial index can serve the
  // query, in its ORDER BY, with no sort: with seq scans and sorts priced out,
  // only an index whose predicate the query implies and whose order it uses
  // is left. On prod that is the plan that stops after LIMIT rows.
  const planOf = async (q: any) => dbControl.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    await tx.execute(sql`SET LOCAL enable_sort = off`);
    await tx.execute(sql`SET LOCAL enable_incremental_sort = off`);
    const rows = await tx.execute(sql`EXPLAIN ${q}`) as any[];
    return rows.map((r) => String(r['QUERY PLAN'])).join('\n');
  });

  dbTest('the foreign-key read', async () => {
    const plan = await planOf(sql`SELECT backup_s3_key, archive_s3_key FROM sandboxes WHERE ${sql.raw(FOREIGN_OBJECT_KEY)} LIMIT 10001`);
    expect(plan).toContain('sandboxes_foreign_object_key_idx');
  });
  dbTest('the tombstone candidates', async () => {
    const plan = await planOf(tombstoneCandidatesSql({ at: '-infinity', id: '' }, 24, 200));
    expect(plan).toContain('sandboxes_deleted_objects_idx');
  });
  dbTest('the archived backup-and-tarball candidates', async () => {
    const plan = await planOf(behindTarballCandidatesSql({ at: '-infinity', id: '' }, 200));
    expect(plan).toContain('sandboxes_archived_backup_tarball_idx');
  });
});

// ── 1 ────────────────────────────────────────────────────────────────────────

describe('backups and archives of unrecoverable tombstones', () => {
  dbTest('DRY RUN reports the plan and changes nothing, in S3 or in the row', async () => {
    const id = await tombstone({ ageH: 48, archive: true });
    const r = await reapUnrestorableTombstones(dry);
    expect(r.samples).toEqual(expect.arrayContaining([`prod/backups/${id}.tar.zst`, `prod/archives/${id}.tar.zst`]));
    expect(r.bytes).toBeGreaterThanOrEqual(300);
    expect(bucket.mutations()).toBe(0);
    expect((await col(id)).backup_s3_key).toBe(`prod/backups/${id}.tar.zst`);
  });

  dbTest('APPLY: a user delete past the grace loses both objects; the row stops pointing at them', async () => {
    const id = await tombstone({ ageH: 48, archive: true });
    await reapUnrestorableTombstones(apply);
    expect(bucket.has(`prod/backups/${id}.tar.zst`)).toBe(false);
    expect(bucket.has(`prod/archives/${id}.tar.zst`)).toBe(false);
    const c = await col(id);
    expect(c.backup_s3_key).toBeNull();
    expect(c.archive_s3_key).toBeNull();
    expect(c.backup_state).toBe('none');
    expect(c.deleted_at).not.toBeNull();       // still a tombstone: the purge owns the row
  });

  dbTest('a RECOVERABLE tombstone (system cause) keeps everything', async () => {
    const id = await tombstone({ ageH: 48, cause: 'reconcile: stuck starting, guest dead', archive: true });
    await reapUnrestorableTombstones(apply);
    expect(bucket.has(`prod/backups/${id}.tar.zst`)).toBe(true);
    expect(bucket.has(`prod/archives/${id}.tar.zst`)).toBe(true);
    expect((await col(id)).backup_s3_key).not.toBeNull();
  });

  dbTest('a cause the LEDGER recorded at the delete protects the row even after the column is cleared', async () => {
    const id = await tombstone({ ageH: 48, cause: 'host hardware unreachable', clearCauseAfter: true });
    await reapUnrestorableTombstones(apply);
    expect(bucket.has(`prod/backups/${id}.tar.zst`)).toBe(true);
  });

  dbTest('inside the grace window nothing goes', async () => {
    const id = await tombstone({ ageH: 2 });
    await reapUnrestorableTombstones(apply);
    expect(bucket.has(`prod/backups/${id}.tar.zst`)).toBe(true);
  });

  dbTest('a key another (live) row also names is kept', async () => {
    const id = await tombstone({ ageH: 48 });
    const other = await sbx('stopped');
    await pg!`UPDATE sandboxes SET backup_s3_key = ${`prod/backups/${id}.tar.zst`} WHERE id = ${other}`;
    const r = await reapUnrestorableTombstones(apply);
    expect(bucket.has(`prod/backups/${id}.tar.zst`)).toBe(true);
    expect(r.kept['backup:key-shared']).toBeGreaterThanOrEqual(1);
    await pg!`UPDATE sandboxes SET backup_s3_key = NULL WHERE id = ${other}`;
  });

  dbTest('an object S3 no longer has: the pointer is cleared, nothing is deleted', async () => {
    const id = await tombstone({ ageH: 48, object: false });
    const r = await reapUnrestorableTombstones(apply);
    expect(r.alreadyGone).toBeGreaterThanOrEqual(1);
    expect(bucket.deleted).not.toContain(`prod/backups/${id}.tar.zst`);
    expect((await col(id)).backup_s3_key).toBeNull();
  });

  dbTest('an object S3 cannot vouch for (HEAD error) or a different ETag is kept', async () => {
    const a = await tombstone({ ageH: 48 });
    const b = await tombstone({ ageH: 48 });
    bucket.headFails.add(`prod/backups/${a}.tar.zst`);
    bucket.put(`prod/backups/${b}.tar.zst`, { etag: '"rewritten"', ageMs: DAY });
    const r = await reapUnrestorableTombstones(apply);
    expect(bucket.has(`prod/backups/${a}.tar.zst`)).toBe(true);
    expect(bucket.has(`prod/backups/${b}.tar.zst`)).toBe(true);
    expect(r.failed).toBeGreaterThanOrEqual(1);
    expect(r.kept['backup:etag-mismatch']).toBeGreaterThanOrEqual(1);
    expect((await col(a)).backup_s3_key).not.toBeNull();
    bucket.headFails.clear();
  });

  dbTest('a command in flight for the sandbox keeps it', async () => {
    const id = await tombstone({ ageH: 48 });
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
              VALUES (${'cmd_lr_' + id}, ${HOST}, ${id}, 'sandbox.delete', '{}'::jsonb, 'pending', now(), 1)`;
    const r = await reapUnrestorableTombstones(apply);
    expect(bucket.has(`prod/backups/${id}.tar.zst`)).toBe(true);
    expect(r.kept['row-moved']).toBeGreaterThanOrEqual(1);
    await pg!`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
  });

  dbTest('APPLY stops at the per-pass cap', async () => {
    const ids = [await tombstone({ ageH: 50 }), await tombstone({ ageH: 49 }), await tombstone({ ageH: 48 })];
    const r = await reapUnrestorableTombstones({ ...apply, maxObjects: 2 });
    expect(r.reaped).toBe(2);
    expect(r.capped).toBe(true);
    expect(ids.filter((id) => bucket.has(`prod/backups/${id}.tar.zst`)).length).toBe(1);
  });
});

// ── 2 ────────────────────────────────────────────────────────────────────────

describe('the backup of an archived box that holds its tarball', () => {
  async function archived(o: { tarballAgeMs?: number | null; backupAgeMs?: number; etag?: string }) {
    const id = await sbx('archived');
    await pg!`UPDATE sandboxes SET backup_s3_key = ${`prod/backups/${id}.tar.zst`}, backup_state = 'completed', backup_size_bytes = 100,
                last_backup_at = now() - make_interval(secs => ${(o.backupAgeMs ?? 3 * DAY) / 1000}),
                archive_s3_key = ${`prod/archives/${id}.tar.zst`}, archive_s3_etag = '"t1"', archived_size_bytes = 300,
                snap_refs_rootfs_key = ${`prod/vms/${id}/rootfs.manifest`}
              WHERE id = ${id}`;
    bucket.put(`prod/backups/${id}.tar.zst`, { size: 100, ageMs: o.backupAgeMs ?? 3 * DAY });
    if (o.tarballAgeMs !== null) bucket.put(`prod/archives/${id}.tar.zst`, { size: 300, etag: o.etag ?? '"t1"', ageMs: o.tarballAgeMs ?? 2 * DAY });
    return id;
  }

  dbTest('DRY RUN deletes nothing', async () => {
    const id = await archived({});
    const r = await reapArchivedBackupsBehindTarball(dry);
    expect(r.samples).toContain(`prod/backups/${id}.tar.zst`);
    expect(bucket.mutations()).toBe(0);
  });

  dbTest('APPLY: the stale backup goes, the tarball and its pointer stay', async () => {
    const id = await archived({});
    await reapArchivedBackupsBehindTarball(apply);
    expect(bucket.has(`prod/backups/${id}.tar.zst`)).toBe(false);
    expect(bucket.has(`prod/archives/${id}.tar.zst`)).toBe(true);
    expect(bucket.deleted.some((k) => k.includes('/archives/'))).toBe(false);
    const c = await col(id);
    expect(c.backup_s3_key).toBeNull();
    expect(c.archive_s3_key).toBe(`prod/archives/${id}.tar.zst`);
  });

  dbTest('a tarball OLDER than the last backup, missing, or with another ETag keeps the backup', async () => {
    const older = await archived({ tarballAgeMs: 4 * DAY });
    const missing = await archived({ tarballAgeMs: null });
    const changed = await archived({ etag: '"t2"' });
    const r = await reapArchivedBackupsBehindTarball(apply);
    for (const id of [older, missing, changed]) expect(bucket.has(`prod/backups/${id}.tar.zst`)).toBe(true);
    expect(r.kept['tarball-older-than-backup']).toBeGreaterThanOrEqual(1);
    expect(r.kept['tarball-missing']).toBeGreaterThanOrEqual(1);
    expect(r.kept['tarball-etag-mismatch']).toBeGreaterThanOrEqual(1);
  });
});

// ── 3 ────────────────────────────────────────────────────────────────────────

describe('snapshot generations', () => {
  const g = (ageMs: number, c: string) => `${Date.now() - ageMs}-${c.repeat(32)}`;
  const FILES = ['memory.manifest', 'resume-v2.json', 'rootfs.manifest', 'sidecar.tar'];
  const putGen = (id: string, gen: string, ageMs = 5 * DAY, files = FILES) => {
    for (const f of files) bucket.put(`prod/vms/${id}/generations/${gen}/${f}`, { ageMs });
  };
  const has = (id: string, gen: string) => bucket.has(`prod/vms/${id}/generations/${gen}/rootfs.manifest`);
  const setRefs = (id: string, gen: string) => pg!`UPDATE sandboxes SET snap_refs_generation = ${gen}, snap_refs_bucket = 'test-bucket',
      snap_refs_rootfs_key = ${`prod/vms/${id}/generations/${gen}/rootfs.manifest`},
      snap_refs_mem_key = ${`prod/vms/${id}/generations/${gen}/memory.manifest`},
      snap_refs_sidecar_key = ${`prod/vms/${id}/generations/${gen}/sidecar.tar`},
      snap_refs_descriptor_key = ${`prod/vms/${id}/generations/${gen}/resume-v2.json`} WHERE id = ${id}`;

  dbTest('live row: older generations go; the current one, a newer one, a young one, an in-flight one stay', async () => {
    const id = await sbx('archived');
    const G1 = g(10 * DAY, 'a'), G2 = g(9 * DAY, 'b'), G3 = g(8 * DAY, 'c'), G4 = g(7 * DAY, 'd'), G0 = g(11 * DAY, 'e');
    for (const x of [G0, G1, G2, G3, G4]) putGen(id, x);
    await setRefs(id, G3);
    // A sandbox.start dispatched with G0's refs, still unfinished.
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
              VALUES (${'cmd_lg_' + id}, ${HOST}, ${id}, 'sandbox.start',
                      ${pg!.json({ snapRefs: { rootfsManifestKey: `prod/vms/${id}/generations/${G0}/rootfs.manifest` } })}, 'pending', now(), 1)`;
    const young = g(H, 'f');
    putGen(id, young, H);

    const dr = await reapSnapshotGenerations(dry);
    expect(bucket.mutations()).toBe(0);
    expect(dr.reaped).toBeGreaterThanOrEqual(8);

    await reapSnapshotGenerations(apply);
    expect(has(id, G1)).toBe(false);
    expect(has(id, G2)).toBe(false);
    expect(has(id, G3)).toBe(true);    // current
    expect(has(id, G4)).toBe(true);    // newer than current: never published, or not yet
    expect(has(id, G0)).toBe(true);    // named by an unfinished command
    expect(has(id, young)).toBe(true); // inside the safety window
    expect((await col(id)).snap_refs_generation).toBe(G3);
    await pg!`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
  });

  dbTest('a generation holding an unknown object is kept whole; legacy flat keys are kept', async () => {
    const id = await sbx('archived');
    const G1 = g(10 * DAY, 'a'), G3 = g(8 * DAY, 'c');
    putGen(id, G1); putGen(id, G3);
    bucket.put(`prod/vms/${id}/generations/${G1}/zz-unknown`, { ageMs: 5 * DAY });
    bucket.put(`prod/vms/${id}/rootfs.manifest`, { ageMs: 30 * DAY });
    await setRefs(id, G3);
    const r = await reapSnapshotGenerations(apply);
    expect(has(id, G1)).toBe(true);
    expect(bucket.has(`prod/vms/${id}/rootfs.manifest`)).toBe(true);
    expect(r.kept['unknown-file']).toBeGreaterThanOrEqual(5);
    expect(r.kept['unrecognized-key']).toBeGreaterThanOrEqual(1);
  });

  dbTest('deleted, unrecoverable, past grace: every generation goes and the row stops naming them', async () => {
    const id = await sbx('stopped');
    const G1 = g(10 * DAY, 'a'), G2 = g(9 * DAY, 'b');
    putGen(id, G1); putGen(id, G2);
    await setRefs(id, G2);
    await pg!`UPDATE sandboxes SET deleted_at = now() - interval '2 days', state = 'deleted' WHERE id = ${id}`;
    await reapSnapshotGenerations(apply);
    expect(has(id, G1)).toBe(false);
    expect(has(id, G2)).toBe(false);
    expect((await col(id)).snap_refs_generation).toBeNull();
  });

  dbTest('deleted but recoverable, or in grace: kept', async () => {
    const rec = await sbx('stopped');
    const fresh = await sbx('stopped');
    const G = g(10 * DAY, 'a');
    putGen(rec, G); putGen(fresh, G);
    await pg!`UPDATE sandboxes SET error_message = 'reaped: VM not in host ownedSandboxes for >60s' WHERE id = ${rec}`;
    await pg!`UPDATE sandboxes SET deleted_at = now() - interval '2 days', state = 'deleted' WHERE id = ${rec}`;
    await pg!`UPDATE sandboxes SET deleted_at = now() - interval '1 hour', state = 'deleted' WHERE id = ${fresh}`;
    await reapSnapshotGenerations(apply);
    expect(has(rec, G)).toBe(true);
    expect(has(fresh, G)).toBe(true);
  });

  dbTest('no row: reaped with the ledger\'s proof of a hard delete, kept without it', async () => {
    const gone = await sbx('stopped');
    await pg!`UPDATE sandboxes SET deleted_at = now() - interval '40 days', state = 'deleted' WHERE id = ${gone}`;
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${gone}`;
    await pg!`DELETE FROM sandboxes WHERE id = ${gone}`;
    const stranger = `sbx_test_stranger_${Date.now().toString(36)}`;
    const G = g(10 * DAY, 'a');
    putGen(gone, G); putGen(stranger, G);
    const r = await reapSnapshotGenerations(apply);
    expect(has(gone, G)).toBe(false);
    expect(has(stranger, G)).toBe(true);
    expect(r.kept['no-row-no-ledger']).toBeGreaterThanOrEqual(4);
  });

  dbTest('APPLY persists its cursor in the bucket, a DRY RUN never does', async () => {
    const id = await sbx('archived');
    putGen(id, g(10 * DAY, 'a'));
    await reapSnapshotGenerations(dry);
    expect(bucket.written).toEqual([]);
    await reapSnapshotGenerations(apply);
    expect(bucket.written.some((k) => k.startsWith('prod/gc-state/leak-reap-snapshot-generations-apply'))).toBe(true);
  });
});

// ── 4 ────────────────────────────────────────────────────────────────────────

describe('build contexts', () => {
  const ulidAt = (ms: number) => {
    const A = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    let t = ms, s = '';
    for (let i = 0; i < 10; i++) { s = A[t % 32] + s; t = Math.floor(t / 32); }
    return s + Math.random().toString(36).slice(2, 18).toUpperCase().replace(/[^0-9A-HJKMNP-TV-Z]/g, '0').padEnd(16, '0').slice(0, 16);
  };
  const ctx = (ageMs: number) => {
    const key = `build-contexts/${ulidAt(Date.now() - ageMs)}.tar.gz`;
    bucket.put(key, { ageMs, size: 80e6 });
    return key;
  };

  dbTest('old and unreferenced goes; young, building, or a live app\'s source stays', async () => {
    const old = ctx(20 * DAY);
    const young = ctx(2 * DAY);
    const building = ctx(20 * DAY);
    const appSource = ctx(20 * DAY);
    const deploySource = ctx(20 * DAY);
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
              VALUES (${'cmd_bc_' + Date.now()}, ${HOST}, NULL, 'template.build_from_context',
                      ${pg!.json({ contextS3Key: building })}, 'in_progress', now(), 1)`;
    const appId = `app_test_${Date.now().toString(36)}`;
    await pg!`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${appId}, ${ORG}, ${appId}, ${pg!.json({ kind: 'source', context_s3_key: appSource })}, 8080)`;
    await pg!`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status)
              VALUES (${'dpl_' + appId}, ${appId}, ${ORG}, 1, ${pg!.json({ kind: 'source', context_s3_key: deploySource })}, 'superseded')`;

    const dr = await reapBuildContexts(dry);
    expect(dr.samples).toEqual([old]);
    expect(bucket.mutations()).toBe(0);

    await reapBuildContexts(apply);
    expect(bucket.has(old)).toBe(false);
    for (const k of [young, building, appSource, deploySource]) expect(bucket.has(k)).toBe(true);
  });

  // Presign mints build-contexts/<ulid>-<tag>.tar.gz now (buildContextKey.ts).
  const tagged = (ageMs: number) => {
    const key = mintBuildContextKey(ORG, ulidAt(Date.now() - ageMs));
    bucket.put(key, { ageMs, size: 80e6 });
    return key;
  };

  dbTest('org-tagged keys: old and unreferenced goes; one a build or a patch still names stays', async () => {
    const old = tagged(20 * DAY);
    const building = tagged(20 * DAY);
    const patching = tagged(20 * DAY);
    const appSource = tagged(20 * DAY);
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
              VALUES (${'cmd_bct_' + Date.now()}, ${HOST}, NULL, 'template.build_from_context',
                      ${pg!.json({ contextS3Key: building })}, 'in_progress', now(), 1)`;
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
              VALUES (${'cmd_bcp_' + Date.now()}, ${HOST}, NULL, 'template.patch',
                      ${pg!.json({ files: [{ s3Key: patching, guestPath: '/opt/x' }] })}, 'pending', now(), 1)`;
    const appId = `app_test_t_${Date.now().toString(36)}`;
    await pg!`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${appId}, ${ORG}, ${appId}, ${pg!.json({ kind: 'source', context_s3_key: appSource })}, 8080)`;

    const dr = await reapBuildContexts(dry);
    expect(dr.samples).toContain(old);
    for (const k of [building, patching, appSource]) expect(dr.samples).not.toContain(k);

    await reapBuildContexts(apply);
    expect(bucket.has(old)).toBe(false);
    for (const k of [building, patching, appSource]) expect(bucket.has(k)).toBe(true);
  });
});

// ── 5 ────────────────────────────────────────────────────────────────────────

describe('template dirs with no template', () => {
  dbTest('a row-less old dir goes; a dir with a row, a referenced one, a young one stay', async () => {
    const withRow = await makeTemplate(pg!);
    tpls.push(withRow);
    const referrer = await makeTemplate(pg!);
    tpls.push(referrer);
    const referenced = `tpl_test_referenced_${Date.now().toString(36)}`;
    await pg!`UPDATE templates SET manifest_s3_key = ${`prod/templates/${referenced}/manifest.json`} WHERE id = ${referrer}`;
    const orphan = `tpl_test_orphan_${Date.now().toString(36)}`;
    const youngOrphan = `tpl_test_young_${Date.now().toString(36)}`;
    for (const d of [withRow, referenced, orphan]) bucket.put(`prod/templates/${d}/manifest.json`, { ageMs: 30 * DAY });
    bucket.put(`prod/templates/${orphan}/memory-hot`, { ageMs: 30 * DAY });
    bucket.put(`prod/templates/${youngOrphan}/manifest.json`, { ageMs: DAY });
    const bareKey = `prod/templates/tpl_test_bare_${Date.now().toString(36)}`;   // no dir: not a template dir
    bucket.put(bareKey, { ageMs: 30 * DAY });

    await reapOrphanTemplateDirs(dry);
    expect(bucket.mutations()).toBe(0);

    await reapOrphanTemplateDirs(apply);
    expect(bucket.has(`prod/templates/${orphan}/manifest.json`)).toBe(false);
    expect(bucket.has(`prod/templates/${orphan}/memory-hot`)).toBe(false);
    expect(bucket.has(`prod/templates/${withRow}/manifest.json`)).toBe(true);
    expect(bucket.has(`prod/templates/${referenced}/manifest.json`)).toBe(true);
    expect(bucket.has(`prod/templates/${youngOrphan}/manifest.json`)).toBe(true);
    expect(bucket.has(bareKey)).toBe(true);
  });
});
