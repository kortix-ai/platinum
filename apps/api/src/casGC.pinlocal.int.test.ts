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

import { expect, beforeAll, afterAll, describe, test } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { liveManifestKeys, localGcHostId } from './casGC';
import { templateHotHours } from './templateHot';
import { setConfig, resetConfig, K } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let hostId = '';
let replicaHostId = '';
let unrelatedHostId = '';
let tplId = '';
let orgId = '';
const sbxIds: string[] = [];
const extraTpls: string[] = [];

/** A chunked template built `builtH` hours ago and last used `usedH` hours ago (null = never). */
async function tplAged(state: string, builtH: number, usedH: number | null): Promise<string> {
  const id = await makeTemplate(pg!, { state });
  extraTpls.push(id);
  await pg!`
    UPDATE templates
       SET manifest_s3_key = ${`templates/${id}/manifest.json`},
           created_at      = now() - make_interval(hours => ${builtH}),
           last_used_at    = CASE WHEN ${usedH}::int IS NULL THEN NULL
                                  ELSE now() - make_interval(hours => ${usedH}::int) END
     WHERE id = ${id}`;
  return id;
}

const tplPin = async (id: string) =>
  (await liveManifestKeys()).find((m) => m.key === `templates/${id}/manifest.json`);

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
  replicaHostId = await makeHost(pg, { state: 'ready' });
  unrelatedHostId = await makeHost(pg, { state: 'ready' });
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
  for (const id of extraTpls) await pg`DELETE FROM templates WHERE id = ${id}`;
  for (const id of [hostId, replicaHostId, unrelatedHostId]) {
    if (id) await pg`DELETE FROM hosts WHERE id = ${id}`;
  }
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

  // The disk IS the chunk cache: on a host cordoned for disk_pressure, a stopped
  // box whose current stop is fully in S3 and that has sat idle for
  // DISK_PRESSURE_UNPIN_IDLE_HOURS no longer pins — the sweep frees its chunks
  // and a resume re-fetches them. Anything short of all four conditions pins.
  async function idleStopped(id: string, o: { idleH: number; pushed: boolean }) {
    await pg!`UPDATE sandboxes
                 SET stopped_at = now() - make_interval(hours => ${o.idleH}),
                     last_activity_at = now() - make_interval(hours => ${o.idleH}),
                     snap_refs_uploaded_at = now() - make_interval(hours => ${o.idleH}) + (CASE WHEN ${o.pushed} THEN interval '1 minute' ELSE interval '-1 minute' END)
               WHERE id = ${id}`;
  }
  const cordon = (on: boolean) => pg!`UPDATE hosts SET metadata = ${on
    ? pg!.json({ cordoned: true, cordonReason: 'disk_pressure' })
    : pg!.json({})} WHERE id = ${hostId}`;

  dbTest('disk_pressure cordon + idle + fully pushed → the chunks are S3-backed cache, no longer pinned', async () => {
    const id = await snapped('stopped');
    await idleStopped(id, { idleH: 3, pushed: true });
    await cordon(true);
    try {
      expect(forSbx(await liveManifestKeys(hostId), id).every((m) => m.pinLocal === false)).toBe(true);
      // still LISTED so the S3 sweep keeps the objects
      expect(forSbx(await liveManifestKeys(hostId), id)).toHaveLength(2);
    } finally { await cordon(false); }
  });

  dbTest('the same box keeps pinning when any condition is missing', async () => {
    const id = await snapped('stopped');
    await idleStopped(id, { idleH: 3, pushed: true });
    expect(forSbx(await liveManifestKeys(hostId), id).every((m) => m.pinLocal === true)).toBe(true); // no cordon
    await cordon(true);
    try {
      await idleStopped(id, { idleH: 1, pushed: true });
      expect(forSbx(await liveManifestKeys(hostId), id).every((m) => m.pinLocal === true)).toBe(true); // not idle long enough
      await idleStopped(id, { idleH: 3, pushed: false });
      expect(forSbx(await liveManifestKeys(hostId), id).every((m) => m.pinLocal === true)).toBe(true); // latest stop not in S3
      await pg!`UPDATE hosts SET metadata = ${pg!.json({ cordoned: true, cordonReason: 'slow_boot' })} WHERE id = ${hostId}`;
      await idleStopped(id, { idleH: 3, pushed: true });
      expect(forSbx(await liveManifestKeys(hostId), id).every((m) => m.pinLocal === true)).toBe(true); // a different cordon
    } finally { await cordon(false); }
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

describe('pinLocal: an identified host pins only snapshots it can serve', () => {
  dbTest('the sandbox current host pins running, stopped, and archiving snapshots', async () => {
    for (const state of ['running', 'stopped', 'archiving']) {
      const id = await snapped(state);
      const mine = forSbx(await liveManifestKeys(hostId), id);
      expect(mine, `${state} current-host manifests`).toHaveLength(2);
      expect(mine.every((m) => m.pinLocal), `${state} must pin on its current host`).toBe(true);
    }
  });

  dbTest('a current-version replica host pins the snapshot', async () => {
    const id = await snapped('stopped');
    await pg!`UPDATE sandboxes SET snap_version = 7 WHERE id = ${id}`;
    await pg!`INSERT INTO sandbox_replicas (sandbox_id, host_id, snap_version)
              VALUES (${id}, ${replicaHostId}, 7)`;
    const mine = forSbx(await liveManifestKeys(replicaHostId), id);
    expect(mine).toHaveLength(2);
    expect(mine.every((m) => m.pinLocal)).toBe(true);
  });

  dbTest('a stale replica row does not pin the current snapshot', async () => {
    const id = await snapped('stopped');
    await pg!`UPDATE sandboxes SET snap_version = 8 WHERE id = ${id}`;
    await pg!`INSERT INTO sandbox_replicas (sandbox_id, host_id, snap_version)
              VALUES (${id}, ${replicaHostId}, 7)`;
    const mine = forSbx(await liveManifestKeys(replicaHostId), id);
    expect(mine).toHaveLength(2);
    expect(mine.every((m) => m.pinLocal === false)).toBe(true);
  });

  dbTest('an unrelated host does not pin running, stopped, or archiving snapshots', async () => {
    for (const state of ['running', 'stopped', 'archiving']) {
      const id = await snapped(state);
      const mine = forSbx(await liveManifestKeys(unrelatedHostId), id);
      expect(mine, `${state} unrelated-host manifests`).toHaveLength(2);
      expect(mine.every((m) => m.pinLocal === false), `${state} must not pin on an unrelated host`).toBe(true);
    }
  });

  dbTest('archived snapshots never pin, even on the current or replica host', async () => {
    const id = await snapped('archived');
    await pg!`UPDATE sandboxes SET snap_version = 9 WHERE id = ${id}`;
    await pg!`INSERT INTO sandbox_replicas (sandbox_id, host_id, snap_version)
              VALUES (${id}, ${replicaHostId}, 9)`;
    for (const requestingHost of [hostId, replicaHostId]) {
      const mine = forSbx(await liveManifestKeys(requestingHost), id);
      expect(mine).toHaveLength(2);
      expect(mine.every((m) => m.pinLocal === false)).toBe(true);
    }
  });

  dbTest('unknown host identity retains the conservative legacy pin set', async () => {
    const ids = await Promise.all(['running', 'stopped', 'archiving'].map((state) => snapped(state)));
    for (const unknown of [undefined, null, '', '   ']) {
      const all = await liveManifestKeys(unknown);
      for (const id of ids) {
        const mine = forSbx(all, id);
        expect(mine).toHaveLength(2);
        expect(mine.every((m) => m.pinLocal)).toBe(true);
      }
    }
  });
});

describe('request host identity is accepted only from authenticated host context', () => {
  test('bound host auth supplies the local GC identity', () => {
    expect(localGcHostId({ role: 'host', hostId: ' host_1 ', hostIdSource: 'binding' })).toBe('host_1');
  });

  test('admin, legacy-name, bootstrap/unbound host, and blank identities stay conservative', () => {
    expect(localGcHostId({ role: 'admin', hostId: 'host_1', hostIdSource: 'binding' })).toBeNull();
    expect(localGcHostId({ role: 'host', hostId: 'host_1', hostIdSource: 'legacy-name' })).toBeNull();
    expect(localGcHostId({ role: 'host' })).toBeNull();
    expect(localGcHostId({ role: 'host', hostId: '   ', hostIdSource: 'binding' })).toBeNull();
    expect(localGcHostId(undefined)).toBeNull();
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
  dbTest('a template manifest carries a null bucket, and a fresh one pins', async () => {
    const mine = (await liveManifestKeys()).find((m) => m.key === `templates/${tplId}/manifest.json`);
    expect(mine).toMatchObject({ bucket: null, kind: 'template', pinLocal: true });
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

// A host keeps a template's chunks only while the template is hot. Prod
// 2026-10-07: pinning every ready template forever held 8.66 TiB of cold
// template chunks across five hosts. Cold ones must stay LISTED: the S3 sweep
// reads this same list, and an omitted template would lose its chunks in S3.
describe('templates are cached on hosts only while hot', () => {
  const cold = templateHotHours() + 24;
  dbTest('used within the window: pinned', async () => {
    expect(await tplPin(await tplAged('ready', 24 * 10, 1))).toMatchObject({ pinLocal: true });
    expect(await tplPin(await tplAged('ready', 24 * 10, templateHotHours() - 1))).toMatchObject({ pinLocal: true });
  });
  // The window is a live config: dialing overcommit.template_hot_hours down
  // unpins a template that was hot under the default, so an operator can shrink
  // the idle-template chunk cache fleet-wide without a deploy (the 2026-10-11
  // libremax ENOSPC was that cache eating the placement guards' headroom).
  dbTest('overcommit.template_hot_hours shrinks the hot window live', async () => {
    const t = await tplAged('ready', 24 * 10, 30);             // last used 30h ago
    expect(await tplPin(t)).toMatchObject({ pinLocal: true }); // hot at the 48h default
    try {
      await setConfig(K.TEMPLATE_HOT_HOURS, 24, 'casGC.pinlocal.int');
      expect(await tplPin(t)).toMatchObject({ pinLocal: false, kind: 'template' }); // cold at 24h
    } finally {
      await resetConfig(K.TEMPLATE_HOT_HOURS, 'casGC.pinlocal.int');
    }
  });
  dbTest('built within the window and never used: pinned (its builder host keeps it)', async () => {
    expect(await tplPin(await tplAged('ready', 2, null))).toMatchObject({ pinLocal: true });
  });
  dbTest('last used before the window: listed for the S3 sweep, not pinned on hosts', async () => {
    expect(await tplPin(await tplAged('ready', 24 * 10, cold))).toMatchObject({ pinLocal: false, kind: 'template' });
  });
  dbTest('built before the window and never used: listed, not pinned', async () => {
    expect(await tplPin(await tplAged('ready', cold, null))).toMatchObject({ pinLocal: false, kind: 'template' });
  });
  dbTest('a build in progress always pins', async () => {
    expect(await tplPin(await tplAged('building', cold, null))).toMatchObject({ pinLocal: true });
  });
});
