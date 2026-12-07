// /start of a stopped box whose OWN host is full.
//
// Prod 2026-10-16: 89% of the remaining /start 503s were one host at 239/240 vCPU
// allocated (measured CPU 46%) holding ~1,261 stopped boxes; clients ignored
// Retry-After and ~3,400 resumes a day gave up while peers sat at 60-70%. A box
// with a pushed, generation-bound S3 stop-snap now re-places through the same
// stateful path a guest-IP conflict takes (startCapacityRelocation.ts).
//
// A private volume mount pins the box only while its source host may hold data
// nowhere else (privateMountsPinningSource): one parked clean after the stop's
// final commit, and reported so by the host, moves with it and remounts at head.
//
// Drives the real Hono route against real Postgres; a stand-in host agent
// completes sandbox.fetch_snap. Every case also pins the bookkeeping: a refused
// source books nothing, the target is booked exactly once, and an early source
// booking is given back on every early return.

import { afterAll, beforeAll, describe, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, patchOrgOverride, resetConfig, setConfig } from '../config';
import { newCommitId, newMountId, newVolumeId } from '../vol/paths';
import { sandboxesRoute } from './sandboxes';
import * as pinReads from '../vol/startPins';
import * as resident from '../startAdmission';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
let seq = 0;
const hostIds: string[] = [];
const sbxIds: string[] = [];
const volIds: string[] = [];
const BY = 'start-capacity-relocate.int';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const start = (id: string) => app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
const family = () => `start-cap-${process.pid}-${Date.now().toString(36)}-${seq++}`;

/** A 64-vCPU host. `full` gives it ONE vCPU (every box here needs 2): a capacity
 *  refusal no allocation recount can undo. A pre-booked cpu_allocated would be
 *  "fixed" by the scheduler's capacity reconcile, which recounts from real rows. */
async function host(fam: string, o: { full?: boolean; volFp?: string; ramMb?: number } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = ${o.full ? 1 : 64}, ram_total_mb = ${o.ramMb ?? 262144}, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${fam}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
      vol_v = ${o.volFp ? 1 : 0}, vol_config_fingerprint = ${o.volFp ?? null},
      metadata = jsonb_build_object(
        'cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true, 'volChunkV', 1, 'runnerKinds', jsonb_build_array('microvm', 'isolate'),
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000)
      )
    WHERE id = ${id}`;
  return id;
}

/** A stopped box with a pushed, generation-bound S3 stop-snap (unless `noRefs`/`staleRefs`). */
async function stopped(hostId: string, o: { noRefs?: boolean; staleRefs?: boolean; cpu?: number } = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  sbxIds.push(id);
  const generation = '1786663000123-0123456789abcdef0123456789abcdef';
  const prefix = `snapshots/vms/${id}/generations/${generation}`;
  await pg!`
    UPDATE sandboxes SET
      state = 'stopped', internal_ip = ${`10.42.7.${(sbxIds.length % 200) + 10}`}, error_message = NULL,
      vsock_cid = ${710_000 + sbxIds.length}, cpu = ${o.cpu ?? 2}, ram_mb = 1024, disk_gb = 4,
      stopped_at = now() - interval '1 hour', region = 'test-dc'
    WHERE id = ${id}`;
  if (!o.noRefs) {
    await pg!`
      UPDATE sandboxes SET
        snap_refs_bucket = 'platinum-test',
        snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = ${2 * 1024 ** 3},
        snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = ${1024 ** 3},
        snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 4096,
        snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'descriptor-etag',
        snap_refs_generation = ${generation},
        -- stale = pushed BEFORE the current stop: it does not hold this stop's memory
        snap_refs_uploaded_at = ${o.staleRefs ? pg!`now() - interval '2 hours'` : pg!`now()`}
      WHERE id = ${id}`;
  }
  return id;
}

function fakeFetch(hostId: string) {
  let stopping = false;
  const loop = (async () => {
    while (!stopping) {
      await pg!`UPDATE host_commands SET status = 'done', finished_at = now()
                 WHERE host_id = ${hostId} AND op = 'sandbox.fetch_snap' AND status IN ('pending', 'in_progress')`;
      await Bun.sleep(10);
    }
  })();
  return async () => { stopping = true; await loop; };
}

const row = async (id: string) => (await pg!`SELECT state, host_id FROM sandboxes WHERE id = ${id}`)[0] as any;
const alloc = async (id: string) =>
  (await pg!`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk FROM hosts WHERE id = ${id}`)[0] as any;
const ops = async (hostId: string) =>
  (await pg!`SELECT op FROM host_commands WHERE host_id = ${hostId} ORDER BY created_at`).map((r: any) => r.op as string);

/** The plain capacity answer, with nothing booked and nothing enqueued anywhere. */
async function expectPlainCapacity503(res: Response, id: string, src: string, others: string[], before: Record<string, any>) {
  expect(res.status).toBe(503);
  expect(res.headers.get('retry-after')).toBe('10');
  expect(await res.json()).toMatchObject({ code: 'capacity', state: 'stopped' });
  expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped' });
  for (const h of [src, ...others]) {
    expect(await alloc(h)).toEqual(before[h]);
    expect(await ops(h)).not.toContain('sandbox.start');
    expect(await ops(h)).not.toContain('sandbox.fetch_snap');
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  // Cells are started here: since 2026-11-18 that answers to the org's Workers
  // switch, as create does.
  await patchOrgOverride(ORG, { set: { cell: true } }, BY);
});

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.START_RELOCATE_ON_CAPACITY, BY).catch(() => {});
  await resetConfig(K.ORG_MAX_TOTAL_CPU, BY).catch(() => {});
  // Starting a mounted box can open a volume billing interval asynchronously.
  // Remove this suite's intervals before their volumes/org, not ambient data.
  if (ORG) await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  for (const v of volIds) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  for (const id of sbxIds) await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`;
    await pg`DELETE FROM host_events WHERE host_id = ${id}`;
    await pg`DELETE FROM hosts WHERE id = ${id}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await patchOrgOverride(ORG, { unset: ['cell'] }, BY).catch(() => {});
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

/** A stopped cell of a fresh Worker, and a running sibling of it on `siblingHost`. */
async function stoppedCell(src: string, siblingHost: string): Promise<string> {
  const worker = `shop-${seq++}`;
  const id = await stopped(src);
  await pg!`UPDATE sandboxes SET runtime = 'cell', worker = ${worker} WHERE id = ${id}`;
  const sib = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: siblingHost }, { state: 'running', runtime: 'cell' });
  sbxIds.push(sib);
  await pg!`UPDATE sandboxes SET worker = ${worker} WHERE id = ${sib}`;
  return id;
}

// A Worker's cells share a host (workerFleetHost.ts): a relocated cell on any
// other host could reach none of its siblings' Durable Objects, KV or D1.
describe('/start of a cell when the source host is full', () => {
  dbTest('its Worker runs on the source: it waits for room there, never splits the Worker onto a host with room', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await stoppedCell(src, src);
    const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
    const finish = fakeFetch(tgt);
    try {
      const res = await start(id);
      expect(res.status, await res.clone().text()).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'capacity', state: 'stopped' });
      expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped' });
      for (const h of [src, tgt]) {
        expect(await alloc(h)).toEqual(before[h]);
        expect(await ops(h)).not.toContain('sandbox.fetch_snap');
      }
    } finally { await finish(); }
  });

  dbTest('its Worker runs on a third host that is full too: it waits, never lands on the host with room', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const fleet = await host(fam, { full: true });
    const other = await host(fam);
    const id = await stoppedCell(src, fleet);
    const finish = fakeFetch(other);
    try {
      const res = await start(id);
      expect(res.status, await res.clone().text()).toBe(503);
      expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped' });
      expect(await ops(other)).not.toContain('sandbox.fetch_snap');
      expect(await alloc(other)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
    } finally { await finish(); }
  });

  dbTest('its Worker runs on a third host: it relocates THERE, though the lottery favours another', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const fleet = await host(fam, { ramMb: 65536 });      // a quarter of the other's free RAM: 1/16 of its lottery weight
    const other = await host(fam);
    const id = await stoppedCell(src, fleet);
    const finish = fakeFetch(fleet);
    try {
      const res = await start(id);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await row(id)).toMatchObject({ host_id: fleet, state: 'starting' });
      expect(await ops(other)).not.toContain('sandbox.fetch_snap');
      expect(await alloc(other)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
    } finally { await finish(); }
  });
});

// A disk rebalance or a drain moves STOPPED sandboxes between hosts with no
// thought for Workers. A cell it moved away starts back where its Worker runs.
describe('/start of a cell that was moved off its Worker\'s host', () => {
  dbTest('its own host has room, but the Worker runs elsewhere: it starts THERE, and books nothing on its own', async () => {
    const fam = family();
    const src = await host(fam);
    const fleet = await host(fam);
    const id = await stoppedCell(src, fleet);
    const srcBefore = await alloc(src);
    const finish = fakeFetch(fleet);
    try {
      const res = await start(id);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await row(id)).toMatchObject({ host_id: fleet, state: 'starting' });
      expect(await ops(fleet)).toEqual(expect.arrayContaining(['sandbox.fetch_snap', 'sandbox.start']));
      expect(await ops(src)).not.toContain('sandbox.start');
      expect(await alloc(src)).toEqual(srcBefore);
    } finally { await finish(); }
  });
});

describe('/start when the source host is full', () => {
  dbTest('relocates through the S3 stop-snap; the source books nothing, the target exactly once', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await stopped(src);
    const srcBefore = await alloc(src);
    const finish = fakeFetch(tgt);
    try {
      const res = await start(id);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id, host_id: tgt, state: 'starting' });
      expect(await row(id)).toMatchObject({ host_id: tgt, state: 'starting' });
      expect(await ops(tgt)).toEqual(expect.arrayContaining(['sandbox.fetch_snap', 'sandbox.start']));
      expect(await ops(src)).not.toContain('sandbox.start');
      expect(await alloc(src)).toEqual(srcBefore);
      expect(await alloc(tgt)).toMatchObject({ cpu: 2, ram: 1024, disk: 4 });
    } finally { await finish(); }
  });

  dbTest('a relocation never reuses reads prepared for the source, however quick it is', async () => {
    // A real fetch outlasts the freshness window, which would hide this. With the
    // clock held inside it, only rowMoved keeps the start off the host it left.
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await stopped(src);
    const finish = fakeFetch(tgt);
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      expect((await start(id)).status).toBe(200);
      expect(await ops(tgt)).toContain('sandbox.start');
      expect(await ops(src)).not.toContain('sandbox.start');
    } finally { clock.mockRestore(); await finish(); }
  });

  dbTest('a source WITH room keeps the resume local and books it exactly once', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await stopped(src);
    const res = await start(id);
    expect(res.status).toBe(200);
    expect(await row(id)).toMatchObject({ host_id: src, state: 'starting' });
    expect(await ops(src)).toContain('sandbox.start');
    expect(await ops(tgt)).not.toContain('sandbox.fetch_snap');
    expect(await alloc(src)).toMatchObject({ cpu: 2, ram: 1024, disk: 4 });   // once, not twice
    expect(await alloc(tgt)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
  });

  dbTest('no pushed snapshot: the same capacity 503 as before, nothing booked', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await stopped(src, { noRefs: true });
    const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
    await expectPlainCapacity503(await start(id), id, src, [tgt], before);
  });

  dbTest('a snapshot pushed before the current stop is not relocated (it lacks this stop\'s memory)', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await stopped(src, { staleRefs: true });
    const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
    await expectPlainCapacity503(await start(id), id, src, [tgt], before);
  });

  dbTest('a box already started on resume_flap_host_cap hosts in 10 min stays put', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await stopped(src);
    // Three distinct hosts in the last 10 minutes = the default cap (3).
    for (const h of [src, tgt, await host(fam)]) {
      await makeHostCommand(pg!, { hostId: h, sandboxId: id }, { op: 'sandbox.start', status: 'done' });
    }
    const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
    const res = await start(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'capacity', state: 'stopped' });
    expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped' });
    expect(await ops(tgt)).not.toContain('sandbox.fetch_snap');
    expect(await alloc(src)).toEqual(before[src]);
    expect(await alloc(tgt)).toEqual(before[tgt]);
  });

  // A private mount pins the box only while its data may live on the source
  // alone (vol/startPins.ts privateMountsPinningSource). Prod 2026-11-02:
  // 258 starts refused on full hosts in one day, 0 relocated, while every live
  // private mount of every stopped box (1,176 on 816 boxes) was parked clean.
  const volFp = (fam: string) => Bun.hash(fam).toString(16).padStart(16, '0').repeat(4).slice(0, 64);   // 64 hex
  async function privateMount(src: string, id: string, fp: string,
    o: { state?: string; dirty?: number; unsaved?: boolean; parkedJustNow?: boolean } = {}): Promise<string> {
    const v = newVolumeId();
    volIds.push(v);
    await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq, storage_config_fingerprint)
              VALUES (${v}, ${ORG}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 2, 1, ${fp})`;
    const c1 = newCommitId();
    await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, merged_from, author_kind, image_sha, index_sha, size_bytes, s3_written)
              VALUES (${c1}, ${v}, ${ORG}, 1, true, 'init', ${pg!.json([])}, 'system', ${'a'.repeat(64)}, ${'e'.repeat(64)}, 1, true)`;
    await pg!`UPDATE volumes SET head_commit_id = ${c1} WHERE id = ${v}`;   // a real volume has a head to remount at
    const mid = newMountId();
    await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, read_only, generation, mounted_commit_id,
                                         state, dirty_bytes, unsaved_since, updated_at)
              VALUES (${mid}, ${v}, ${ORG}, ${id}, ${src}, '/data', false, 1, ${c1}, ${o.state ?? 'parked'}, ${o.dirty ?? 0},
                      ${o.unsaved ? pg!`now() - interval '3 minutes'` : null},
                      ${o.parkedJustNow ? pg!`now()` : pg!`now() - interval '2 minutes'`})`;
    return mid;
  }
  /** The source host's newest heartbeat, with its list of unflushed mounts (null: an agent that sends none). */
  const heartbeat = (hostId: string, unflushed: unknown[] | null) => unflushed === null
    ? pg!`UPDATE hosts SET last_heartbeat = now(), metadata = metadata - 'volUnflushed' WHERE id = ${hostId}`
    : pg!`UPDATE hosts SET last_heartbeat = now(), metadata = metadata || jsonb_build_object('volUnflushed', ${pg!.json(unflushed as any)}::jsonb) WHERE id = ${hostId}`;
  const mountRow = async (mid: string) => (await pg!`SELECT state, host_id FROM volume_mounts WHERE id = ${mid}`)[0] as any;

  dbTest('mounted resident booking finishes while fresh pins are pending, and is consumed once', async () => {
    const fam = family(), fp = volFp(fam), src = await host(fam, { volFp: fp });
    const id = await stopped(src); await privateMount(src, id, fp); await heartbeat(src, []);
    const realPins = pinReads.startMountPins, realReserve = resident.reserveResidentStart;
    let release!: () => void, booked!: () => void;
    const gate = new Promise<void>(r => { release = r; }), booking = new Promise<void>(r => { booked = r; });
    let calls = 0;
    const pins = spyOn(pinReads, 'startMountPins').mockImplementation(async (...a) => { await gate; return realPins(...a); });
    const reserve = spyOn(resident, 'reserveResidentStart').mockImplementation(async (...a) => { calls++; const got = await realReserve(...a); booked(); return got; });
    const request = start(id);
    try {
      await Promise.race([booking, Bun.sleep(1500).then(() => { throw new Error('booking waited for pins'); })]);
      expect(await alloc(src)).toMatchObject({ cpu: 2, ram: 1024, disk: 4 });
      expect(await ops(src)).not.toContain('sandbox.start');
      release(); expect((await request).status).toBe(200); expect(calls).toBe(1);
      expect(await alloc(src)).toMatchObject({ cpu: 2, ram: 1024, disk: 4 });
    } finally { release(); await request; pins.mockRestore(); reserve.mockRestore(); }
  });

  dbTest('a dirty private mount still starts locally and consumes the joined booking once', async () => {
    const fam = family(), fp = volFp(fam), src = await host(fam, { volFp: fp });
    const id = await stopped(src); await privateMount(src, id, fp, { dirty: 4096 }); await heartbeat(src, []);
    const realReserve = resident.reserveResidentStart; let calls = 0;
    const reserve = spyOn(resident, 'reserveResidentStart').mockImplementation(async (...a) => { calls++; return realReserve(...a); });
    try {
      expect((await start(id)).status).toBe(200); expect(calls).toBe(1);
      expect(await row(id)).toMatchObject({ host_id: src });
      expect(await alloc(src)).toMatchObject({ cpu: 2, ram: 1024, disk: 4 });
      expect(await ops(src)).toContain('sandbox.start');
      expect(await ops(src)).not.toContain('sandbox.fetch_snap');
    } finally { reserve.mockRestore(); }
  });

  dbTest('pin failure drains a delayed successful booking and gives every resource back', async () => {
    const fam = family(), fp = volFp(fam), src = await host(fam, { volFp: fp });
    const id = await stopped(src); await privateMount(src, id, fp); await heartbeat(src, []);
    const realReserve = resident.reserveResidentStart;
    let done = false;
    const pins = spyOn(pinReads, 'startMountPins').mockRejectedValue(new Error('pins unavailable'));
    const reserve = spyOn(resident, 'reserveResidentStart').mockImplementation(async (...a) => { await Bun.sleep(40); const got = await realReserve(...a); done = true; return got; });
    try {
      expect((await start(id)).status).toBe(500); expect(done).toBe(true);
      expect(await alloc(src)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
      expect(await ops(src)).not.toContain('sandbox.start');
    } finally { pins.mockRestore(); reserve.mockRestore(); }
  });

  dbTest('a booking error drains the fresh pin read without enqueueing or allocating', async () => {
    const fam = family(), fp = volFp(fam), src = await host(fam, { volFp: fp });
    const id = await stopped(src); await privateMount(src, id, fp); await heartbeat(src, []);
    const realPins = pinReads.startMountPins;
    let done = false;
    const pins = spyOn(pinReads, 'startMountPins').mockImplementation(async (...a) => {
      await Bun.sleep(40); const got = await realPins(...a); done = true; return got;
    });
    const reserve = spyOn(resident, 'reserveResidentStart').mockRejectedValue(new Error('booking unavailable'));
    try {
      expect((await start(id)).status).toBe(500); expect(done).toBe(true);
      expect(await alloc(src)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
      expect(await ops(src)).not.toContain('sandbox.start');
    } finally { pins.mockRestore(); reserve.mockRestore(); }
  });

  dbTest('losing the claim during the joined booking gives capacity back without enqueue', async () => {
    const fam = family(), fp = volFp(fam), src = await host(fam, { volFp: fp });
    const id = await stopped(src); await privateMount(src, id, fp); await heartbeat(src, []);
    const realReserve = resident.reserveResidentStart;
    const reserve = spyOn(resident, 'reserveResidentStart').mockImplementation(async (...a) => {
      const got = await realReserve(...a);
      await pg!`UPDATE sandboxes SET state = 'stopped', lifecycle_claimed_at = NULL WHERE id = ${id}`;
      return got;
    });
    try {
      expect((await start(id)).status).toBe(404);
      expect(await alloc(src)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
      expect(await ops(src)).not.toContain('sandbox.start');
      expect(await row(id)).toMatchObject({ state: 'stopped' });
    } finally { reserve.mockRestore(); }
  });

  dbTest('a refused booking refreshes zero pins before relocation and observes a new dirty report', async () => {
    const fam = family(), fp = volFp(fam), src = await host(fam, { full: true, volFp: fp }), tgt = await host(fam, { volFp: fp });
    const id = await stopped(src), mid = await privateMount(src, id, fp); await heartbeat(src, []);
    const realPins = pinReads.startMountPins, realReserve = resident.reserveResidentStart;
    let first!: () => void; const firstRead = new Promise<void>(r => { first = r; }); let calls = 0;
    const pins = spyOn(pinReads, 'startMountPins').mockImplementation(async (...a) => { calls++; const got = await realPins(...a); first(); return got; });
    const reserve = spyOn(resident, 'reserveResidentStart').mockImplementation(async (...a) => {
      await firstRead; await pg!`UPDATE volume_mounts SET dirty_bytes = 4096 WHERE id = ${mid}`;
      return realReserve(...a);
    });
    try {
      const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
      await expectPlainCapacity503(await start(id), id, src, [tgt], before); expect(calls).toBe(2);
    } finally { pins.mockRestore(); reserve.mockRestore(); }
  });

  dbTest('mounted org-pool refusal returns the joined source booking without enqueue', async () => {
    const fam = family(), fp = volFp(fam), src = await host(fam, { volFp: fp });
    const id = await stopped(src); await privateMount(src, id, fp); await heartbeat(src, []);
    await setConfig(K.ORG_MAX_TOTAL_CPU, 1, BY);
    try {
      expect((await start(id)).status).toBe(429);
      expect(await alloc(src)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
      expect(await row(id)).toMatchObject({ state: 'stopped' }); expect(await ops(src)).not.toContain('sandbox.start');
    } finally { await resetConfig(K.ORG_MAX_TOTAL_CPU, BY); }
  });

  dbTest('a private mount parked clean and reported saved relocates with its box; the mount follows to the target', async () => {
    const fam = family();
    const fp = volFp(fam);
    const src = await host(fam, { full: true, volFp: fp });
    const tgt = await host(fam, { volFp: fp });
    const id = await stopped(src);
    const mid = await privateMount(src, id, fp);
    await heartbeat(src, []);
    const finish = fakeFetch(tgt);
    try {
      const res = await start(id);
      expect(res.status).toBe(200);
      expect(await row(id)).toMatchObject({ host_id: tgt, state: 'starting' });
      expect(await ops(tgt)).toEqual(expect.arrayContaining(['sandbox.fetch_snap', 'sandbox.start']));
      expect(await ops(src)).not.toContain('sandbox.start');
      expect(await alloc(tgt)).toMatchObject({ cpu: 2, ram: 1024, disk: 4 });
      // The start on the target remounts it at head there (volMountsForCommand).
      expect(await mountRow(mid)).toMatchObject({ host_id: tgt, state: 'pending' });
      const [startCmd] = await pg!`SELECT payload->'volMounts' AS vm FROM host_commands WHERE host_id = ${tgt} AND op = 'sandbox.start'`;
      expect((startCmd as any).vm.map((m: any) => m.mountId ?? m.mount_id ?? m.id)).toContain(mid);
    } finally { await finish(); }
  });

  for (const [why, o, list] of [
    ['an unflushed mount (its last commit failed: the data is on the source alone)', { state: 'unflushed', dirty: 4096 }, (m: string) => [{ mountId: m, dirtyBytes: 4096 }]],
    ['a parked mount that still counts dirty bytes', { dirty: 4096 }, () => []],
    ['a parked mount with an unsaved write', { unsaved: true }, () => []],
    ['a mount the source host lists as unflushed, whatever its row says', {}, (m: string) => [{ mountId: m }]],
    ['a mount on a host that sends no unflushed list (it cannot be proven saved)', {}, () => null],
    ['a mount on a host whose unflushed list is full (it may have dropped entries)', {}, () => Array.from({ length: 256 }, (_, i) => ({ mountId: `vm_full_${i}` }))],
  ] as const) {
    dbTest(`pinned to a full source: ${why}`, async () => {
      const fam = family();
      const fp = volFp(fam);
      const src = await host(fam, { full: true, volFp: fp });
      const tgt = await host(fam, { volFp: fp });
      const id = await stopped(src);
      const mid = await privateMount(src, id, fp, o as any);
      await heartbeat(src, (list as any)(mid));
      const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
      await expectPlainCapacity503(await start(id), id, src, [tgt], before);
      expect((await mountRow(mid)).host_id).toBe(src);
    });
  }

  dbTest('pinned to a full source: a parked mount its host has not reported on since it parked', async () => {
    const fam = family();
    const fp = volFp(fam);
    const src = await host(fam, { full: true, volFp: fp });
    const tgt = await host(fam, { volFp: fp });
    const id = await stopped(src);
    await heartbeat(src, []);
    // Parked after that heartbeat: a failed final commit would not be on any list yet.
    const mid = await privateMount(src, id, fp, { parkedJustNow: true });
    const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
    await expectPlainCapacity503(await start(id), id, src, [tgt], before);
    expect((await mountRow(mid)).host_id).toBe(src);
  });

  dbTest('full here AND everywhere else: the capacity 503 clients already handle, nothing booked', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam, { full: true });
    const id = await stopped(src);
    const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
    await expectPlainCapacity503(await start(id), id, src, [tgt], before);
  });

  dbTest('switched off (placement.start_relocate_on_capacity=false): the plain capacity 503', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await stopped(src);
    await setConfig(K.START_RELOCATE_ON_CAPACITY, false, BY);
    try {
      const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
      await expectPlainCapacity503(await start(id), id, src, [tgt], before);
    } finally {
      await resetConfig(K.START_RELOCATE_ON_CAPACITY, BY);
    }
  });

  dbTest('an org pool refusal after the early source booking gives the source back', async () => {
    const fam = family();
    const src = await host(fam);
    const id = await stopped(src, { cpu: 2 });
    await setConfig(K.ORG_MAX_TOTAL_CPU, 1, BY);
    try {
      const res = await start(id);
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ code: 'pool_exceeded' });
      expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped' });
      expect(await alloc(src)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
      expect(await ops(src)).not.toContain('sandbox.start');
    } finally {
      await resetConfig(K.ORG_MAX_TOTAL_CPU, BY);
    }
  });
});
