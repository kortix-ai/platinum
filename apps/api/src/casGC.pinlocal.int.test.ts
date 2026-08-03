// Which manifests a HOST must keep chunks on disk for.
//
// THE LEAK (measured on prod node-1, 2026-08-03):
//
//   Archiving a sandbox chunks its files, uploads them to S3, and deletes the
//   VM dir — that is how a host is supposed to get its disk back. But
//   cacheLocal() also leaves every uploaded chunk in /var/platinum/data/
//   cas-chunks, and the live-manifest set pinned archived rows forever, so the
//   host sweep could never reclaim them. Net effect: archiving freed a VM dir
//   and deposited the same bytes into cas-chunks. Reclaim ≈ 0.
//
//   Audited on node-1: 2,023,977 chunks / 1976 GiB resident for nothing but
//   archived rows, against 1555 GiB legitimately pinned — 1.93 TiB of a
//   6.78 TiB disk, at 83% full.
//
// The fix is one boolean, and it is dangerous in BOTH directions, so every
// state is pinned here against real Postgres:
//
//   pin too much → the leak comes back
//   pin too little → a live sandbox's chunks are swept off the host
//
// The S3 sweep must keep protecting archived entries regardless: there S3 is
// the backing store and a wrong delete is permanent loss.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { liveManifestKeys } from './casGC';

let pg: ReturnType<typeof postgres> | null = null;
let hostId = '';
let tplId = '';
let orgId = '';
const sbxIds: string[] = [];

/** A sandbox in `state` carrying S3 stop-snap pointers, as a stop/archive leaves it. */
async function snapped(state: string, o: { rootfs?: boolean; mem?: boolean } = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes
       SET snap_refs_bucket     = 'pt-prod',
           snap_refs_rootfs_key = ${o.rootfs === false ? null : `snaps/${id}/rootfs.manifest.json`},
           snap_refs_mem_key    = ${o.mem === false ? null : `snaps/${id}/mem.manifest.json`}
     WHERE id = ${id}`;
  return id;
}

const forSbx = (all: Awaited<ReturnType<typeof liveManifestKeys>>, id: string) =>
  all.filter((m) => m.key.includes(`/${id}/`));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  hostId = await makeHost(pg, { state: 'ready' });
  tplId = await makeTemplate(pg);
  orgId = await makeOrg(pg);
  // makeTemplate leaves manifest_s3_key null, which excludes it from the live
  // set. A ready template with a manifest is the normal production shape and
  // the thing the template assertions below are about.
  await pg`UPDATE templates SET manifest_s3_key = ${`templates/${tplId}/manifest.json`}, state = 'ready'
            WHERE id = ${tplId}`;
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`;
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) await cleanupOrg(pg, orgId);
  await pg.end();
});

describe('pinLocal: only archived sandboxes stop pinning host chunks', () => {
  dbTest('THE LEAK: an archived sandbox no longer pins chunks on the host', async () => {
    const id = await snapped('archived');
    const mine = forSbx(await liveManifestKeys(), id);
    expect(mine).toHaveLength(2); // rootfs + mem still LISTED (S3 sweep needs them)
    expect(mine.every((m) => m.pinLocal === false)).toBe(true);
  });

  dbTest('a stopped sandbox still pins — its files are on this disk', async () => {
    const id = await snapped('stopped');
    const mine = forSbx(await liveManifestKeys(), id);
    expect(mine).toHaveLength(2);
    expect(mine.every((m) => m.pinLocal === true)).toBe(true);
  });

  dbTest('a running sandbox still pins', async () => {
    const id = await snapped('running');
    expect(forSbx(await liveManifestKeys(), id).every((m) => m.pinLocal === true)).toBe(true);
  });

  dbTest("'archiving' is mid-upload and MUST stay pinned", async () => {
    // The dangerous near-miss: matching a LIKE 'archiv%' or treating archiving
    // as archived would let the sweep delete chunks that are still being
    // uploaded to S3.
    const id = await snapped('archiving');
    expect(forSbx(await liveManifestKeys(), id).every((m) => m.pinLocal === true)).toBe(true);
  });

  dbTest('every non-archived state pins, exhaustively', async () => {
    const states = ['running', 'stopped', 'stopping', 'starting', 'archiving', 'failed-start'];
    const ids = [];
    for (const s of states) ids.push([s, await snapped(s)] as const);
    const all = await liveManifestKeys();
    for (const [s, id] of ids) {
      const mine = forSbx(all, id);
      expect(mine.length, `${s} should list 2 manifests`).toBe(2);
      expect(mine.every((m) => m.pinLocal), `${s} must pin locally`).toBe(true);
    }
  });
});

describe('the archived rows stay in the list — the S3 sweep still needs them', () => {
  dbTest('archived manifests are LISTED, not omitted', async () => {
    // Dropping them from the list entirely would be the catastrophic version of
    // this fix: the S3 sweep computes its live set from this same function, so
    // an omitted archived manifest means its chunks get deleted from S3 and the
    // sandbox becomes permanently unrestorable.
    const id = await snapped('archived');
    const all = await liveManifestKeys();
    const keys = forSbx(all, id).map((m) => m.key);
    expect(keys).toContain(`snaps/${id}/rootfs.manifest.json`);
    expect(keys).toContain(`snaps/${id}/mem.manifest.json`);
  });

  dbTest('a deleted sandbox drops out of the list entirely, archived or not', async () => {
    const id = await snapped('archived');
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
    expect(forSbx(await liveManifestKeys(), id)).toHaveLength(0);
  });
});

describe('shape', () => {
  dbTest('template manifests always pin and carry a null bucket', async () => {
    const all = await liveManifestKeys();
    const tpls = all.filter((m) => m.bucket === null);
    expect(tpls.length).toBeGreaterThan(0);
    expect(tpls.every((m) => m.pinLocal === true)).toBe(true);
  });

  dbTest('a half-snapped sandbox lists only the pointer it has', async () => {
    const id = await snapped('archived', { mem: false });
    const mine = forSbx(await liveManifestKeys(), id);
    expect(mine).toHaveLength(1);
    expect(mine[0].key).toContain('rootfs');
    expect(mine[0].pinLocal).toBe(false);
  });

  dbTest('pinLocal is a real boolean on every entry — never null/undefined', async () => {
    // gc.go decodes this as *bool where nil means PIN. A null here would be
    // read as "pin", which is safe, but undefined-vs-false confusion is exactly
    // how this class of bug returns. Assert the wire shape is strict.
    await snapped('archived');
    await snapped('running');
    const all = await liveManifestKeys();
    expect(all.length).toBeGreaterThan(0);
    for (const m of all) expect(typeof m.pinLocal).toBe('boolean');
    // And it survives JSON, which is how the host actually receives it.
    const wire = JSON.parse(JSON.stringify({ manifests: all }));
    for (const m of wire.manifests) expect(typeof m.pinLocal).toBe('boolean');
  });
});
