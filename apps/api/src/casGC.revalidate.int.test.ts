// Phase 4 must be able to tell a NEW reference from one it already folded in.
//
// THE FAILURE THIS PREVENTS
// The sweep re-asks the DB before every batch so a chunk that became referenced
// mid-run is not moved. That re-ask is only as good as its "is this new?" test.
// Comparing manifest KEYS alone looks sufficient, because current agents write
// generation-unique snap keys (vms/<id>/generations/<gen>/rootfs.manifest) — a
// new snapshot is a new key.
//
// It is not sufficient, and it fails in the data-loss direction. The fleet rolls
// independently, so an older agent can republish a snapshot at a key this sweep
// already read, with a DIFFERENT chunk list. A key diff sees nothing new, phase
// 4 keeps its stale judgement, and the chunks that snapshot just started
// referencing are moved out from under it.
//
// `snap_refs_uploaded_at` is stamped on every snap-refs publish, so it catches
// the same-key case regardless of which agent wrote it. These tests assert the
// signal is real (it moves on republish) and that the reference itself is
// readable in the same query the sweep uses.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const sbxIds: string[] = [];

/** The snap half of liveManifestKeys()'s predicate, including the new column. */
async function liveSnapRefs(): Promise<{ key: string; publishedAt: number | null }[]> {
  const rows = await pg!`
    SELECT snap_refs_rootfs_key AS rootfs, snap_refs_mem_key AS mem,
           snap_refs_uploaded_at AS published_at
      FROM sandboxes
     WHERE deleted_at IS NULL
       AND (snap_refs_rootfs_key IS NOT NULL OR snap_refs_mem_key IS NOT NULL)
       AND id = ANY(${sbxIds}::text[])`;
  const out: { key: string; publishedAt: number | null }[] = [];
  for (const r of rows as any[]) {
    const at = r.published_at ? new Date(r.published_at).getTime() : NaN;
    const publishedAt = Number.isFinite(at) ? at : null;
    if (r.rootfs) out.push({ key: r.rootfs, publishedAt });
    if (r.mem) out.push({ key: r.mem, publishedAt });
  }
  return out;
}

async function sandbox(): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST });
  sbxIds.push(id);
  return id;
}

/** What the host-agent's snap-refs POST does: set the keys, stamp the time. */
async function publish(id: string, rootfsKey: string, at: string): Promise<void> {
  await pg!`UPDATE sandboxes
               SET snap_refs_rootfs_key = ${rootfsKey}, snap_refs_uploaded_at = ${at}::timestamptz
             WHERE id = ${id}`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (HOST) await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('a re-published snapshot is visible to the revalidation', () => {
  dbTest('THE FAILURE: the same key republished carries a NEWER timestamp', async () => {
    // The case a key diff cannot see. Nothing about the key changed; the chunk
    // list behind it did.
    const id = await sandbox();
    await publish(id, 'prod/vms/x/rootfs.manifest', '2026-08-10T04:00:00Z');
    const before = (await liveSnapRefs()).find((m) => m.key === 'prod/vms/x/rootfs.manifest');
    expect(before?.publishedAt).toBe(Date.parse('2026-08-10T04:00:00Z'));

    await publish(id, 'prod/vms/x/rootfs.manifest', '2026-08-10T07:30:00Z');
    const after = (await liveSnapRefs()).find((m) => m.key === 'prod/vms/x/rootfs.manifest');
    expect(after?.publishedAt).toBe(Date.parse('2026-08-10T07:30:00Z'));
    // Same key, so a key-set diff would have reported "nothing new" and left
    // phase 4 moving chunks this snapshot had just started referencing.
    expect(after?.key).toBe(before!.key);
    expect(after!.publishedAt!).toBeGreaterThan(before!.publishedAt!);
  });

  dbTest('an untouched row keeps the timestamp it was ingested at', async () => {
    // The other half: if this drifted, every batch would re-read every manifest
    // in the fleet and the sweep would never finish.
    const id = await sandbox();
    await publish(id, 'prod/vms/y/rootfs.manifest', '2026-08-10T04:00:00Z');
    const first = (await liveSnapRefs()).find((m) => m.key === 'prod/vms/y/rootfs.manifest');
    const second = (await liveSnapRefs()).find((m) => m.key === 'prod/vms/y/rootfs.manifest');
    expect(second?.publishedAt).toBe(first!.publishedAt!);
  });

  dbTest('a NULL publish time is not treated as unchanged', async () => {
    // Reads back as null, which the sweep's closure treats as "cannot prove it
    // is unchanged" and re-reads. Over-reading costs one GET; under-reading
    // deletes data.
    const id = await sandbox();
    await pg!`UPDATE sandboxes
                 SET snap_refs_rootfs_key = 'prod/vms/z/rootfs.manifest', snap_refs_uploaded_at = NULL
               WHERE id = ${id}`;
    const m = (await liveSnapRefs()).find((r) => r.key === 'prod/vms/z/rootfs.manifest');
    expect(m).toBeTruthy();
    expect(m!.publishedAt).toBeNull();
  });
});
