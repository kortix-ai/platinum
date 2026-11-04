// A BOOT'S MOUNT LIST IS READ IN ONE STATEMENT, AND IT IS THE SAME LIST.
//
// Prod 2026-11-04: Kortix creates with one mount spent 173-227 ms in enq_vol
// (hostCommandPolicy commandRow -> vol/mounts.ts volMountsForCommand) against
// five reads of under a millisecond each. Inside the spawn transaction each
// statement its pooled connection had not prepared went out as Parse+Describe
// and waited a round trip before it was bound, the next one queued behind it;
// connections live ~4 minutes and a mount create is rare on any one, so the
// five were cold on nearly every create. At a 14 ms round trip: 176 ms cold,
// 22 ms warm. bootReads sends them as one statement.
//
// Run:
//   DATABASE_URL=... bun test src/vol/bootReads.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { volumeCommits, volumeMounts, volumes } from '../db/schema';
import { newCommitId, newMountId, newVolumeId } from './paths';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', SBX = '';
const VOLS: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 14 WHERE id = ${HOST}`;
  const tpl = await makeTemplate(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId: HOST }, { createdBy: 'usr_bootreads' });
  // Three mounts: a plain one, a folder drive whose image exists at the head and
  // at an older commit it served, and one with every optional column set
  // (timestamps, bigints, jsonb), so the JSON round trip of each type is checked.
  for (const [i, kind] of (['plain', 'folder', 'full'] as const).entries()) {
    const vol = newVolumeId(); const c1 = newCommitId(); const c2 = newCommitId();
    VOLS.push(vol);
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode)
             VALUES (${vol}, ${ORG}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'c'.repeat(64)}, ${HOST}, ${i === 2 ? 2 : 1}, 2, ${i === 1 ? 'drive' : 'git'})`;
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, sub_path, image_sha, index_sha, size_bytes, s3_written, stats, created_at)
             VALUES (${c1}, ${vol}, ${ORG}, 1, true, 'init', 'system', '', ${sha('1')}, ${sha('2')}, 1073741824, true, '{}'::jsonb, now() - interval '1 hour'),
                    (${c2}, ${vol}, ${ORG}, 2, true, 'fast', 'system', '', ${sha('3')}, ${sha('4')}, 9007199254740, true,
                     ${pg.json({ uploadedBytes: 123456789012, durationMs: 42 })}, now() - interval '1 minute')`;
    await pg`UPDATE volumes SET head_commit_id = ${c2} WHERE id = ${vol}`;
    const sub = kind === 'folder' ? '/media' : '';
    if (sub) {
      await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
               VALUES (${vol}, ${c2}, ${sub}, ${sha('5')}, ${sha('6')}, 1048576), (${vol}, ${c1}, ${sub}, ${sha('7')}, ${sha('8')}, 2097152),
                      (${vol}, ${c1}, '/other', ${sha('9')}, ${sha('a')}, 4096)`;
    }
    const m = newMountId();
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${m}, ${vol}, ${ORG}, ${SBX}, ${HOST}, ${'/mnt/' + kind}, ${sub}, 3, ${c1}, ${kind === 'folder' ? c1 : c2}, 'pending')`;
    if (kind === 'full') {
      await pg`UPDATE volume_mounts SET synced_head_seq = 9007199254740, drive_log_read_seq = 77, unsaved_since = now() - interval '3 seconds',
                      last_commit_id = ${c2}, last_commit_at = now() - interval '2 seconds', dirty_bytes = 4294967296, retry_at = now() + interval '1 minute',
                      attempts = 2, error_code = 'x', error_detail = ${pg.json({ why: 'test', n: [1, 2] })}, read_only = true WHERE id = ${m}`;
    }
  }
  // A mount that has ended is not part of the boot.
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, unmounted_at)
           SELECT ${newMountId()}, id, org_id, ${SBX}, ${HOST}, '/mnt/old', 1, head_commit_id, head_commit_id, 'unmounted', now() FROM volumes WHERE id = ${VOLS[0]!}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_subimages WHERE volume_id IN ${pg(VOLS)}`;
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

const byId = <T extends { id: string }>(a: T[]) => [...a].sort((x, y) => x.id.localeCompare(y.id));

dbTest('bootReads returns exactly what drizzle\'s own selects return, every column type included', async () => {
  const { bootReads } = await import('./mounts');
  const { db } = await import('../db/client');
  const got = await bootReads(db as any, SBX, HOST);
  // The mount rows: the live ones, as `select().from(volumeMounts)` maps them.
  const want = await db.select().from(volumeMounts).where(and(eq(volumeMounts.sandboxId, SBX), isNull(volumeMounts.unmountedAt)));
  expect(want.length).toBe(3);
  expect(byId(got.rows)).toEqual(byId(want));
  expect(got.rows.map((r) => r.mountPath)).toEqual(['/mnt/folder', '/mnt/full', '/mnt/plain']);
  const full = got.rows.find((r) => r.mountPath === '/mnt/full')!;
  expect(full.unsavedSince).toBeInstanceOf(Date);
  expect(full.syncedHeadSeq).toBe(9007199254740);
  expect(full.errorDetail).toEqual({ why: 'test', n: [1, 2] });
  // Each volume with its head commit row.
  const vs = await db.select({ id: volumes.id, syncMode: volumes.syncMode, volFormat: volumes.volFormat, headCommitId: volumes.headCommitId, head: volumeCommits })
    .from(volumes).leftJoin(volumeCommits, eq(volumeCommits.id, volumes.headCommitId)).where(inArray(volumes.id, VOLS));
  expect(got.modes.size).toBe(3);
  for (const v of vs) expect(got.modes.get(v.id)).toEqual({ syncMode: v.syncMode, volFormat: v.volFormat, headCommitId: v.headCommitId, head: v.head });
  // The host's capability and the sandbox's disk and org.
  expect(got.volV).toBe(14);
  expect(got.sbx).toEqual({ disk_gb: expect.any(Number), org_id: ORG });
  // The folder drive's images at its head and at the commit it served last, nothing else.
  expect(got.subimages.size).toBe(2);
  expect([...got.subimages.values()].map((r) => r.sizeBytes).sort()).toEqual([1048576, 2097152]);
  // A sandbox without mounts, and a host that does not exist.
  const none = await bootReads(db as any, 'sbx_missing_bootreads', 'host_missing_bootreads');
  expect(none).toEqual({ rows: [], volV: 0, modes: new Map(), sbx: undefined, subimages: new Map() });
});

dbTest('a create\'s mount list reads its mounts, volumes, host, sandbox and folder images in ONE statement', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const seen: string[] = [];
  let on = false;
  const client = postgres(process.env.DATABASE_URL!, { max: 1, debug: (_c, q) => { if (on) seen.push(q.replace(/\s+/g, ' ').slice(0, 60)); } });
  try {
    const d = drizzle(client);
    const out = await d.transaction(async (tx: any) => {
      on = true;
      const r = await volMountsForCommand(tx, SBX, HOST, 'sandbox.create', true);
      on = false;
      return r;
    });
    // The plain mount and the folder drive. The third has retry_at set: a held
    // optional mount, attached later by the retry loop, never in a boot's list
    // (isHeld), as before.
    // In mount_path order (the live (sandbox_id, mount_path) index's), whatever order they were made in.
    expect(out.volMounts!.map((m: any) => m.mountPath)).toEqual(['/mnt/folder', '/mnt/plain']);
    expect(out.hasRw).toBe(true);
    // One statement for the boot's reads, and one for the folder drive's served
    // commit (it is not the head, so it was not read with the volume). The five
    // reads were five statements: six in all.
    expect(seen, seen.join('\n')).toHaveLength(2);
    expect(seen[0]!.trim()).toMatch(/^SELECT \(SELECT COALESCE\(json_agg\(to_jsonb\(m\)/);
  } finally {
    await client.end();
  }
});
