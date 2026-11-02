// A drive sub_path mount's sync never waits on its folder's derivation. The
// head read names the commit the mount shows (from) and is answered at once:
// the head's image, an earlier head's image that contains what the mount
// shows, or "deriving" when there is nothing newer yet. Derivations of one
// folder are coalesced (one in flight; the next is for the head as it is when
// that one lands, derived from it), and a derivation landing sends the
// folder's behind mounts their next sync. Driven against a real schema, with
// the gateway's completions called directly.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMergeJobId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
let tpl = '';
const vols: string[] = [];
const sandboxesMade: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);
const SUB = 'proj';

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 3, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
  tpl = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_subimages WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  for (const s of sandboxesMade) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

let seqs = new Map<string, number>();

/** A head commit at seq, made head. */
async function headAt(vol: string, seq: number): Promise<string> {
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${id}, ${vol}, ${orgId}, ${seq}, true, ${seq === 1 ? 'init' : 'merge'}, 'system', ${sha(String(seq % 10))}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${id}, commit_seq = ${seq} WHERE id = ${vol}`;
  seqs.set(id, seq);
  return id;
}

/** A drive volume at seq 1 with the folder's image there, and one running sandbox's mount of the folder at it. */
async function drive(): Promise<{ vol: string; c1: string; mount: string }> {
  const vol = newVolumeId();
  vols.push(vol);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${vol}, ${orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive')`;
  const c1 = await headAt(vol, 1);
  await image(vol, c1);
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId });
  sandboxesMade.push(sbx);
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${vol}, ${orgId}, ${sbx}, ${hostId}, '/data', ${SUB}, 1, ${c1}, ${c1}, 'mounted')`;
  return { vol, c1, mount };
}

/** The folder's image at commit c, as a finished derivation records it. */
async function image(vol: string, c: string) {
  await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes, content_bytes)
           VALUES (${vol}, ${c}, ${SUB}, ${sha('a')}, ${sha('b')}, 1073741824, 4096)`;
}

/** The folder's derivations not finished yet. */
const inFlight = (vol: string) => pg`SELECT id, payload FROM host_commands WHERE op = 'volume.gateway.subimage'
  AND payload->>'volumeId' = ${vol} AND status IN ('pending', 'in_progress') ORDER BY created_at`;

/** The gateway finishing a derivation: the command done and its completion handled. */
async function finish(cmd: { id: string; payload: any }) {
  const { onVolCommandComplete } = await import('./hostApi');
  await pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${cmd.id}`;
  await onVolCommandComplete({ id: cmd.id, op: 'volume.gateway.subimage', hostId, sandboxId: null, payload: cmd.payload },
    { status: 'done', result: { imageSha: sha('a'), indexSha: sha('b'), sizeBytes: 1073741824, contentBytes: 4096 } }, null);
}

/** The host's settled head read for a sync of a mount that shows `from`. */
async function headRead(mount: string, from: string, waitMs = 0) {
  const { hostMountHead } = await import('./hostApi');
  return hostMountHead(hostId, mount, { settled: '1', waitMs: String(waitMs), from });
}

const syncsPending = (mount: string) => pg`SELECT id FROM host_commands WHERE op = 'volume.sync' AND status = 'pending' AND payload->>'mountId' = ${mount}`;

dbTest('under a head that moves on every read, a sync is never told to wait, one derivation runs at a time, and the mount reaches head', async () => {
  const { vol, mount } = await drive();
  let shows = (await pg`SELECT mounted_commit_id AS m FROM volume_mounts WHERE id = ${mount}`)[0]!.m as string;
  let seq = 1;
  let behind = 0, deriving = 0, atHead = 0, maxInFlight = 0, finished = 0;
  const derived: string[] = [];
  for (let i = 0; i < 24; i++) {
    const head = await headAt(vol, ++seq);
    const r = await headRead(mount, shows);
    // Never the 503 a host used to retry for 15 s and then defer.
    expect(r.status).toBe(200);
    const b = r.body as any;
    if (b.deriving) {
      deriving++;
      expect(b.head).toBeUndefined();
    } else {
      expect(b.head.imageSha).toBe(sha('a'));
      if (b.behind) {
        behind++;
        expect(b.headCommitId).toBe(head);
        // Never an image before what the mount shows.
        expect(seqs.get(b.head.commitId)!).toBeGreaterThan(seqs.get(shows)!);
      } else {
        atHead++;
      }
      shows = b.head.commitId; // the host applied it and reports it
      await pg`UPDATE volume_mounts SET mounted_commit_id = ${shows} WHERE id = ${mount}`;
    }
    const fl = await inFlight(vol);
    maxInFlight = Math.max(maxInFlight, fl.length);
    // The gateway finishes a derivation every third head move: slower than
    // the head moves, as on prod.
    if (i % 3 === 2 && fl.length) {
      derived.push(fl[0]!.payload.commit.commitId);
      await pg`DELETE FROM host_commands WHERE op = 'volume.sync' AND payload->>'mountId' = ${mount}`;
      await finish(fl[0]!);
      finished++;
      // The mount is behind the folder's new image: it is sent a sync now,
      // not left to retry on its own.
      expect((await syncsPending(mount)).length).toBe(1);
    }
  }
  expect(maxInFlight).toBe(1);
  // One derivation per landed one, not one per head move.
  const all = await pg`SELECT payload FROM host_commands WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${vol} ORDER BY created_at`;
  expect(all.length).toBeLessThanOrEqual(finished + 1);
  expect(all.length).toBeLessThan(24 / 2);
  // Each derivation after the first is derived from the one before it.
  for (let k = 1; k < all.length; k++) expect(all[k]!.payload.from?.commit?.commitId).toBe(derived[k - 1]);
  expect(behind + atHead).toBeGreaterThan(0);
  console.log(`[measure] 24 head moves: ${all.length} derivations, ${behind} behind, ${atHead} at head, ${deriving} deriving, 0 x 503`);

  // The head stops moving: its derivation lands, and the next read is head.
  for (let k = 0; k < 3; k++) {
    const fl = await inFlight(vol);
    if (!fl.length) {
      await headRead(mount, shows); // asks for the head's image
      continue;
    }
    await finish(fl[0]!);
  }
  const [{ head }] = await pg`SELECT head_commit_id AS head FROM volumes WHERE id = ${vol}`;
  const last = await headRead(mount, shows);
  expect(last.status).toBe(200);
  expect((last.body as any).head.commitId).toBe(head);
  expect((last.body as any).behind).toBeUndefined();
});

dbTest('an earlier image that does not contain the mount\'s own commit is never served', async () => {
  const { vol, c1, mount } = await drive();
  const c2 = await headAt(vol, 2);
  await image(vol, c2);
  // The mount's commit, merged onto head as c3.
  const side = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, on_head, kind, base_id, author_kind, mount_id, sub_path, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${side}, ${vol}, ${orgId}, false, 'side', ${c1}, 'sandbox', ${mount}, ${SUB}, ${sha('5')}, ${sha('e')}, 1073741824, true)`;
  const c3 = await headAt(vol, 3);
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state, result_commit_id, finished_at)
           VALUES (${newMergeJobId()}, ${vol}, ${side}, ${SUB}, 'done', ${c3}, now())`;
  const c4 = await headAt(vol, 4);

  // c2's image is newer than what the mount showed before its commit, but
  // diffed against the commit it would read as removing the mount's writes.
  const r = await headRead(mount, side);
  expect(r.status).toBe(200);
  expect((r.body as any).deriving).toBe(true);
  expect((r.body as any).head).toBeUndefined();

  // The head that took the commit has an image: it serves.
  await image(vol, c3);
  const r2 = await headRead(mount, side);
  expect((r2.body as any).head.commitId).toBe(c3);
  expect((r2.body as any).behind).toBe(true);
  expect((r2.body as any).headCommitId).toBe(c4);
  // Recorded as how far the mount's copies may reach: the image served, not head.
  const [m] = await pg`SELECT synced_head_seq FROM volume_mounts WHERE id = ${mount}`;
  expect(Number(m!.synced_head_seq)).toBe(3);

  // A mount that already shows c3: nothing newer to apply.
  const r3 = await headRead(mount, c3);
  expect((r3.body as any).deriving).toBe(true);
});

dbTest('a follower waits on the folder\'s derivation in flight, then has the head as it is by then derived from it', async () => {
  const { ensureSubimage } = await import('./mounts');
  const { resolveVolume } = await import('./service');
  const { commitById } = await import('./commits');
  const { vol } = await drive();
  const h2 = await headAt(vol, 2);
  const v = (await resolveVolume(orgId, vol))!;
  expect(await ensureSubimage(v, (await commitById(h2))!, SUB, 0, { follow: true })).toBeNull();
  const first = await inFlight(vol);
  expect(first.length).toBe(1);
  const h3 = await headAt(vol, 3);
  const waiter = ensureSubimage(v, (await commitById(h3))!, SUB, 10_000, { follow: true });
  await Bun.sleep(200);
  expect((await inFlight(vol)).length).toBe(1); // coalesced
  const h4 = await headAt(vol, 4);
  await finish(first[0]!);
  // The waiter enqueues the head as it is now (h4), from h2's image.
  let next: any[] = [];
  for (let k = 0; k < 50 && !next.length; k++) {
    await Bun.sleep(50);
    next = await inFlight(vol);
  }
  expect(next.length).toBe(1);
  expect(next[0]!.payload.commit.commitId).toBe(h4);
  expect(next[0]!.payload.from.commit.commitId).toBe(h2);
  await finish(next[0]!);
  const got = await waiter;
  expect(got!.commitId).toBe(h4);
  const all = await pg`SELECT 1 FROM host_commands WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${vol}`;
  expect(all.length).toBe(2); // h3 was never derived on its own
  // A caller that wants exactly h3 (not following head) still gets h3's own.
  expect(await ensureSubimage(v, (await commitById(h3))!, SUB, 0)).toBeNull();
  const own = await inFlight(vol);
  expect(own.map((c) => c.payload.commit.commitId)).toEqual([h3]);
});
