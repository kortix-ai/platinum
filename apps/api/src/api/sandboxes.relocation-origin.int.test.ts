// A memory resume re-placed onto another host never loses the copy it left.
//
// Rig 2026-11-02: a stopped box with a volume on jang (kernel 6.8.0-88), jang
// full, its /start re-placed onto allen-metal (6.8.0-139, same CPU model). CH
// died in VmRestore on a CPUID mismatch (RDSEED, which the newer kernel no longer
// offers), the box ended failed-start "guest not ready post-resume", pinned to
// the host that had refused it, and jang's copy was already gone: the first
// heartbeat after the host_id flip no longer kept it.
//
// Pinned here, against the real routes and real Postgres:
//   - the flip records the origin, and the origin's heartbeat keep-set keeps the
//     directory until the target reports the box running;
//   - a start that fails on the target puts the box back on the origin, stopped,
//     with its memory refs, and sends no cleanup anywhere;
//   - running on the target releases the origin (a fenced delete_dir), once;
//   - a target whose kernel lacks a CPU feature the image was taken with is
//     never chosen, and with no other host the answer is the retryable capacity
//     503 with the box untouched.

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from '../vol/paths';
import { sandboxesRoute } from './sandboxes';
import { hostsRoute, keepableJailDirs } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
let seq = 0;
const hostIds: string[] = [];
const sbxIds: string[] = [];
const volIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  const hostId = c.req.header('x-test-host-id');
  c.set('auth', hostId
    ? { role: 'host', hostId, apiKeyId: 'key_reloc_origin', orgId: 'org_admin' }
    : { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.route('/h', hostsRoute);

const start = (id: string) => app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
const family = () => `reloc-origin-${process.pid}-${Date.now().toString(36)}-${seq++}`;

// The two rig hosts' leaf-7 EBX: the newer kernel lacks bit 18 (RDSEED).
const OLD_KERNEL = { '0x1.0.ecx': 0xf6d83203, '0x7.0.eax': 1, '0x7.0.ebx': 0xf1bf07ab, '0x80000001.0.ecx': 0x75c237ff };
const NEW_KERNEL = { ...OLD_KERNEL, '0x7.0.ebx': 0xf1bb07ab };

async function host(fam: string, o: { full?: boolean; cpuFeatures?: Record<string, number>; kernel?: string; volFp?: string } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = ${o.full ? 1 : 64}, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${fam}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
      vol_v = ${o.volFp ? 1 : 0}, vol_config_fingerprint = ${o.volFp ?? null},
      metadata = jsonb_build_object(
        'cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true, 'volChunkV', 1, 'runnerKinds', jsonb_build_array('microvm', 'isolate'),
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000)
      ) || ${pg!.json(o.cpuFeatures ? { cpuFeatures: o.cpuFeatures, kernelRelease: o.kernel ?? 'test' } : {})}::jsonb
    WHERE id = ${id}`;
  return id;
}

/** A stopped box with a pushed, generation-bound S3 stop-snap. */
async function stopped(hostId: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  sbxIds.push(id);
  const generation = '1786663000123-0123456789abcdef0123456789abcdef';
  const prefix = `snapshots/vms/${id}/generations/${generation}`;
  await pg!`
    UPDATE sandboxes SET
      state = 'stopped', internal_ip = ${`10.42.9.${(sbxIds.length % 200) + 10}`}, error_message = NULL,
      vsock_cid = ${720_000 + sbxIds.length}, cpu = 2, ram_mb = 1024, disk_gb = 4,
      stopped_at = now() - interval '1 hour', region = 'test-dc',
      snap_capture_token = ${`cmd_stop_${id}`},
      snap_refs_bucket = 'platinum-test',
      snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = ${2 * 1024 ** 3},
      snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = ${1024 ** 3},
      snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 4096,
      snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'descriptor-etag',
      snap_refs_generation = ${generation}, snap_refs_uploaded_at = now()
    WHERE id = ${id}`;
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

const row = async (id: string) => (await pg!`
  SELECT state, host_id, relocation_origin_host_id AS origin, error_message, snap_refs_mem_key, stop_cpu_features, stop_kernel_release
    FROM sandboxes WHERE id = ${id}`)[0] as any;
const ops = async (hostId: string) =>
  (await pg!`SELECT op FROM host_commands WHERE host_id = ${hostId} ORDER BY created_at`).map((r: any) => r.op as string);

/** The target host completes this box's sandbox.start, as its agent would. */
async function completeStart(hostId: string, id: string, ok: boolean): Promise<void> {
  const [cmd] = await pg!`SELECT id FROM host_commands WHERE host_id = ${hostId} AND sandbox_id = ${id} AND op = 'sandbox.start'
                           ORDER BY created_at DESC LIMIT 1`;
  expect(cmd).toBeDefined();
  await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${cmd!.id}`;
  const err = 'guest not ready post-resume';
  const res = await app.request(`/h/${hostId}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': hostId },
    body: JSON.stringify(ok
      ? { commandId: cmd!.id, status: 'done', sandboxStateUpdate: { sandboxId: id, state: 'running', internalIp: '10.42.9.99' } }
      : { commandId: cmd!.id, status: 'failed', errorMessage: err, sandboxStateUpdate: { sandboxId: id, state: 'failed-start', errorMessage: err } }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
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
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

/** /start of a box on a full source, re-placed onto `tgt`. */
async function relocate(src: string, tgt: string): Promise<string> {
  const id = await stopped(src);
  const finish = fakeFetch(tgt);
  try {
    const res = await start(id);
    expect(res.status, await res.clone().text()).toBe(200);
  } finally { await finish(); }
  expect(await row(id)).toMatchObject({ host_id: tgt, state: 'starting', origin: src });
  return id;
}

describe('a relocated memory resume keeps the copy it left', () => {
  dbTest('until the target runs it, the origin keeps the directory and nothing is cleaned up', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await relocate(src, tgt);
    expect(await keepableJailDirs([id], src)).toContain(id);
    expect(await ops(src)).not.toContain('sandbox.delete_dir');
  });

  dbTest('THE RIG CASE: a restore that fails on the target puts the box back on its origin, stopped, with its memory image', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await relocate(src, tgt);
    await completeStart(tgt, id, false);
    const r = await row(id);
    expect(r).toMatchObject({ host_id: src, state: 'stopped', origin: null });
    expect(r.snap_refs_mem_key).toContain('/memory.manifest');
    expect(r.error_message).toContain(`resume on ${tgt} failed`);
    // Its own host keeps it as any stopped box; the target's fetched copy does not.
    expect(await keepableJailDirs([id], src)).toContain(id);
    expect(await keepableJailDirs([id], tgt)).not.toContain(id);
    for (const h of [src, tgt]) expect(await ops(h)).not.toContain('sandbox.delete_dir');
    // recordHostEvent is fire-and-forget by design: the row lands after the
    // completion has answered, so poll for it (staging deploy 41947675640 read
    // it too early and found nothing).
    let ev: any;
    for (let i = 0; i < 80 && !ev; i++) {
      [ev] = await pg!`SELECT kind, severity FROM host_events WHERE sandbox_id = ${id} AND kind = 'resume_returned_to_origin'` as any[];
      if (!ev) await new Promise((r) => setTimeout(r, 25));
    }
    expect(ev).toMatchObject({ severity: 'warn' });
  });

  // The rig's exact order: CH dies in VmRestore, the agent's CH watcher posts a
  // synthetic death first, and the start's own failure then reads as stale.
  dbTest('a CH death reported while the relocated start restores sends it back too, and the late start failure changes nothing', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await relocate(src, tgt);
    const died = await app.request(`/h/${tgt}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-host-id': tgt },
      body: JSON.stringify({ commandId: `synthetic-death-${id}`, status: 'failed',
        sandboxStateUpdate: { sandboxId: id, state: 'failed-start', errorMessage: 'host-agent: CH process exited' } }),
    });
    expect(died.status).toBe(200);
    expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped', origin: null });
    await completeStart(tgt, id, false);
    expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped', origin: null });
    for (const h of [src, tgt]) expect(await ops(h)).not.toContain('sandbox.delete_dir');
  });

  dbTest('running on the target releases the origin with a fenced cleanup, once', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await relocate(src, tgt);
    await completeStart(tgt, id, true);
    expect(await row(id)).toMatchObject({ host_id: tgt, state: 'running', origin: null });
    expect(await keepableJailDirs([id], src)).not.toContain(id);
    const cleanups = await pg!`SELECT payload FROM host_commands WHERE host_id = ${src} AND op = 'sandbox.delete_dir'`;
    expect(cleanups).toHaveLength(1);
    expect(cleanups[0]!.payload).toMatchObject({ sandboxId: id, expectedCaptureToken: `cmd_stop_${id}` });
    const { releaseRelocationOrigin } = await import('../relocationOrigin');
    expect(await releaseRelocationOrigin(id, tgt)).toBeNull();   // a duplicate report: nothing more
  });

  dbTest('a deleted box is not sent back', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await relocate(src, tgt);
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
    const { returnToRelocationOrigin } = await import('../relocationOrigin');
    await pg!`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${id}`;
    expect(await returnToRelocationOrigin(id, tgt, 'x')).toBeNull();
    expect(await row(id)).toMatchObject({ host_id: tgt });
    expect(await keepableJailDirs([id], src)).not.toContain(id);
  });
});

describe('a relocated memory resume lands only where the kernel offers what the image needs', () => {
  dbTest('the target lacking RDSEED is passed over for one that has it', async () => {
    const fam = family();
    const src = await host(fam, { full: true, cpuFeatures: OLD_KERNEL, kernel: '6.8.0-88-generic' });
    const lacking = await host(fam, { cpuFeatures: NEW_KERNEL, kernel: '6.8.0-139-generic' });
    const same = await host(fam, { cpuFeatures: OLD_KERNEL, kernel: '6.8.0-88-generic' });
    // Make the lacking host the scheduler's favourite on every other count.
    await pg!`UPDATE hosts SET ram_total_mb = 524288 WHERE id = ${lacking}`;
    for (let i = 0; i < 4; i++) {
      const id = await stopped(src);
      const finish = fakeFetch(same);
      try {
        const res = await start(id);
        expect(res.status, await res.clone().text()).toBe(200);
      } finally { await finish(); }
      expect(await row(id)).toMatchObject({ host_id: same, origin: src });
    }
    expect(await ops(lacking)).toEqual([]);
  });

  dbTest('with only a lacking target, the box waits on its own host: capacity 503, nothing fetched', async () => {
    const fam = family();
    const src = await host(fam, { full: true, cpuFeatures: OLD_KERNEL });
    const lacking = await host(fam, { cpuFeatures: NEW_KERNEL });
    const id = await stopped(src);
    const res = await start(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'capacity', state: 'stopped' });
    expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped', origin: null });
    expect(await ops(lacking)).toEqual([]);
  });

  dbTest('a newer-kernel image may go to the older kernel (a superset), and an unreporting host is not judged', async () => {
    const fam = family();
    const src = await host(fam, { full: true, cpuFeatures: NEW_KERNEL });
    const tgt = await host(fam, { cpuFeatures: OLD_KERNEL });
    await relocate(src, tgt);
    const src2 = await host(fam, { full: true, cpuFeatures: OLD_KERNEL });
    const silent = await host(fam);
    await pg!`UPDATE hosts SET state = 'draining' WHERE id = ${tgt}`;
    await relocate(src2, silent);
  });

  dbTest('the heartbeat stores what the host reports, and drops a malformed report without failing the beat', async () => {
    const fam = family();
    const h = await host(fam);
    const beat = (body: unknown) => app.request(`/h/${h}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-host-id': h }, body: JSON.stringify(body),
    });
    expect((await beat({ cpuFeatures: NEW_KERNEL, kernelRelease: '6.8.0-139-generic' })).status).toBe(200);
    let [md] = await pg!`SELECT metadata FROM hosts WHERE id = ${h}`;
    expect(md!.metadata).toMatchObject({ cpuFeatures: NEW_KERNEL, kernelRelease: '6.8.0-139-generic' });
    expect((await beat({ cpuFeatures: { '0x7.0.ebx': -1 } })).status).toBe(200);
    [md] = await pg!`SELECT metadata FROM hosts WHERE id = ${h}`;
    expect(md!.metadata.cpuFeatures).toEqual(NEW_KERNEL);
  });
});

describe('the incident case and its edges', () => {
  const volFp = (fam: string) => Bun.hash(fam).toString(16).padStart(16, '0').repeat(4).slice(0, 64);
  /** A private volume mount parked clean after the box's stop, which lets the box relocate. */
  async function parkedMount(src: string, id: string, fp: string): Promise<string> {
    const v = newVolumeId();
    volIds.push(v);
    await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq, storage_config_fingerprint)
              VALUES (${v}, ${ORG}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 2, 1, ${fp})`;
    const c1 = newCommitId();
    await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, merged_from, author_kind, image_sha, index_sha, size_bytes, s3_written)
              VALUES (${c1}, ${v}, ${ORG}, 1, true, 'init', ${pg!.json([])}, 'system', ${'a'.repeat(64)}, ${'e'.repeat(64)}, 1, true)`;
    await pg!`UPDATE volumes SET head_commit_id = ${c1} WHERE id = ${v}`;
    const mid = newMountId();
    await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, read_only, generation, mounted_commit_id, state, dirty_bytes, updated_at)
              VALUES (${mid}, ${v}, ${ORG}, ${id}, ${src}, '/data', false, 1, ${c1}, 'parked', 0, now() - interval '2 minutes')`;
    await pg!`UPDATE hosts SET last_heartbeat = now(), metadata = metadata || jsonb_build_object('volUnflushed', '[]'::jsonb) WHERE id = ${src}`;
    return mid;
  }

  // Rig 2026-11-02: a box WITH A VOLUME, stopped on a full host, re-placed for its
  // start, the restore refused on the target. It comes back to its origin with its
  // memory image, and its next start there (room made) resumes it with the volume.
  dbTest('THE INCIDENT: a box with a volume mount comes back to its origin and starts there with its volume', async () => {
    const fam = family();
    const fp = volFp(fam);
    const src = await host(fam, { full: true, volFp: fp });
    const tgt = await host(fam, { volFp: fp });
    const id = await stopped(src);
    const mid = await parkedMount(src, id, fp);
    await relocate(src, tgt);
    // (relocate() made a box of its own; this case drives `id`.)
    const finish = fakeFetch(tgt);
    try {
      const res = await start(id);
      expect(res.status, await res.clone().text()).toBe(200);
    } finally { await finish(); }
    expect(await row(id)).toMatchObject({ host_id: tgt, origin: src });
    await completeStart(tgt, id, false);
    expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped', origin: null });
    expect(await keepableJailDirs([id], src)).toContain(id);
    // Room on the origin again: the next start resumes there, the mount with it.
    await pg!`UPDATE hosts SET cpu_total = 64 WHERE id = ${src}`;
    const again = await start(id);
    expect(again.status, await again.clone().text()).toBe(200);
    expect(await row(id)).toMatchObject({ host_id: src, state: 'starting' });
    const [cmd] = await pg!`SELECT payload->'volMounts' AS vm FROM host_commands WHERE host_id = ${src} AND sandbox_id = ${id} AND op = 'sandbox.start'`;
    expect(((cmd as any)?.vm ?? []).map((m: any) => m.mountId ?? m.mount_id ?? m.id)).toContain(mid);
    expect((await pg!`SELECT host_id FROM volume_mounts WHERE id = ${mid}`)[0]).toMatchObject({ host_id: src });
  });

  dbTest('an origin that is not ready is not returned to: the box stays stopped where it failed', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await relocate(src, tgt);
    await pg!`UPDATE hosts SET metadata = metadata || '{"cordoned":"true"}'::jsonb WHERE id = ${src}`;
    await completeStart(tgt, id, false);
    expect(await row(id)).toMatchObject({ host_id: tgt, state: 'stopped', origin: null });
    expect(await keepableJailDirs([id], src)).not.toContain(id);
  });

  dbTest('a stop records the CPU it ran on, and placement goes by that record, not the host\'s later report', async () => {
    const fam = family();
    const src = await host(fam, { cpuFeatures: OLD_KERNEL, kernel: '6.8.0-88-generic' });
    const id = await stopped(src);
    await pg!`UPDATE sandboxes SET state = 'stopping' WHERE id = ${id}`;
    const [{ id: stopCmd }] = await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at, acked_at)
      VALUES (${`cmd_relstop_${id}`}, ${src}, ${id}, 'sandbox.stop', ${pg!.json({ sandboxId: id })}, 'in_progress', now(), now()) RETURNING id`;
    const res = await app.request(`/h/${src}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-host-id': src },
      body: JSON.stringify({ commandId: stopCmd, status: 'done', sandboxStateUpdate: { sandboxId: id, state: 'stopped', snapCaptureToken: stopCmd } }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await row(id)).toMatchObject({ state: 'stopped', stop_cpu_features: OLD_KERNEL, stop_kernel_release: '6.8.0-88-generic' });
    // The source upgrades its kernel and is full; a peer on the new kernel lacks RDSEED.
    await pg!`UPDATE hosts SET cpu_total = 1, metadata = metadata || ${pg!.json({ cpuFeatures: NEW_KERNEL, kernelRelease: '6.8.0-139-generic' })}::jsonb WHERE id = ${src}`;
    const lacking = await host(fam, { cpuFeatures: NEW_KERNEL });
    const r = await start(id);
    expect(r.status).toBe(503);
    expect(await ops(lacking)).toEqual([]);
  });

  dbTest('a box on a host that cannot restore its image leaves it, though that host has room', async () => {
    const fam = family();
    const lacking = await host(fam, { cpuFeatures: NEW_KERNEL });
    const able = await host(fam, { cpuFeatures: OLD_KERNEL });
    const id = await stopped(lacking);
    await pg!`UPDATE sandboxes SET stop_cpu_features = ${pg!.json(OLD_KERNEL)} WHERE id = ${id}`;
    const [sourceBefore] = await pg!`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id = ${lacking}`;
    const finish = fakeFetch(able);
    try {
      const res = await start(id);
      expect(res.status, await res.clone().text()).toBe(200);
    } finally { await finish(); }
    expect(await row(id)).toMatchObject({ host_id: able, origin: lacking });
    expect(await ops(lacking)).not.toContain('sandbox.start');
    expect(await ops(able)).toContain('sandbox.start');
    // Skipping a source that cannot restore must not strand a capacity booking
    // there, whether the resident handoff is atomic or takes the late path.
    const [sourceAfter] = await pg!`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id = ${lacking}`;
    expect(sourceAfter).toEqual(sourceBefore);
  });

  dbTest('running by any op releases the origin (a resize boot), and a delete clears it', async () => {
    const fam = family();
    const src = await host(fam, { full: true });
    const tgt = await host(fam);
    const id = await relocate(src, tgt);
    const [{ id: rb }] = await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at, acked_at)
      VALUES (${`cmd_relrb_${id}`}, ${tgt}, ${id}, 'sandbox.resize_boot', ${pg!.json({ sandboxId: id })}, 'in_progress', now(), now()) RETURNING id`;
    const res = await app.request(`/h/${tgt}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-host-id': tgt },
      body: JSON.stringify({ commandId: rb, status: 'done', sandboxStateUpdate: { sandboxId: id, state: 'running', internalIp: '10.42.9.98' } }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await row(id)).toMatchObject({ host_id: tgt, state: 'running', origin: null });
    expect(await ops(src)).toContain('sandbox.delete_dir');

    const id2 = await relocate(src, tgt);
    await pg!`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${id2}`;
    const [{ id: del }] = await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at, acked_at)
      VALUES (${`cmd_reldel_${id2}`}, ${tgt}, ${id2}, 'sandbox.delete', ${pg!.json({ sandboxId: id2 })}, 'in_progress', now(), now()) RETURNING id`;
    const d = await app.request(`/h/${tgt}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-host-id': tgt },
      body: JSON.stringify({ commandId: del, status: 'done', sandboxStateUpdate: { sandboxId: id2, state: 'deleted' } }),
    });
    expect(d.status, await d.clone().text()).toBe(200);
    expect((await row(id2)).origin).toBeNull();
  });

  /** `hostId` completes `op` for box `id` with `update`, as its agent would. */
  async function complete(hostId: string, id: string, op: string, update: Record<string, unknown>, tag: string): Promise<string> {
    const [{ id: cmd }] = await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at, acked_at)
      VALUES (${`cmd_${tag}_${id}`}, ${hostId}, ${id}, ${op}, ${pg!.json({ sandboxId: id })}, 'in_progress', now(), now()) RETURNING id`;
    const res = await app.request(`/h/${hostId}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-host-id': hostId },
      body: JSON.stringify({ commandId: cmd, status: 'done', sandboxStateUpdate: { sandboxId: id, ...update } }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return cmd;
  }

  // A cold move (restore_from_backup) runs the box on a host whose kernel lacks
  // what its LAST memory image needed. That image is used: the record goes with
  // it, and a later start of the box (stopped without a new capture) starts in
  // place, as before, instead of a forced relocation with no refs to move it.
  dbTest('a cold restore elsewhere clears the CPU record: the next start starts in place, not a 503', async () => {
    const fam = family();
    const a = await host(fam, { cpuFeatures: OLD_KERNEL });
    const b = await host(fam, { cpuFeatures: NEW_KERNEL });
    const id = await stopped(a);
    await pg!`UPDATE sandboxes SET state = 'stopping' WHERE id = ${id}`;
    await complete(a, id, 'sandbox.stop', { state: 'stopped', snapCaptureToken: `cmd_capstop_${id}` }, 'capstop');
    expect((await row(id)).stop_cpu_features).toEqual(OLD_KERNEL);
    // restore_from_backup re-homes it, cold, onto b, and it runs there.
    await pg!`UPDATE sandboxes SET host_id = ${b}, state = 'restoring' WHERE id = ${id}`;
    await complete(b, id, 'sandbox.restore_from_backup', { state: 'running', internalIp: '10.42.9.97' }, 'rfb');
    expect(await row(id)).toMatchObject({ host_id: b, state: 'running', stop_cpu_features: null, stop_kernel_release: null });
    // It goes down without a completed stop (no new capture), and is started again.
    await pg!`UPDATE sandboxes SET state = 'stopped', stopped_at = now() WHERE id = ${id}`;
    const res = await start(id);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await row(id)).toMatchObject({ host_id: b, state: 'starting' });
    expect(await ops(b)).toContain('sandbox.start');
  });

  dbTest('a stop reply with no capture (already stopped) does not stamp; a disk-only stop clears the record', async () => {
    const fam = family();
    const a = await host(fam, { cpuFeatures: OLD_KERNEL });
    const id = await stopped(a);
    await pg!`UPDATE sandboxes SET state = 'stopping' WHERE id = ${id}`;
    await complete(a, id, 'sandbox.stop', { state: 'stopped' }, 'nocap');
    expect((await row(id)).stop_cpu_features).toBeNull();
    await pg!`UPDATE sandboxes SET state = 'stopping', stop_cpu_features = ${pg!.json(OLD_KERNEL)} WHERE id = ${id}`;
    const [{ id: cmd }] = await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at, acked_at)
      VALUES (${`cmd_diskonly_${id}`}, ${a}, ${id}, 'sandbox.stop', ${pg!.json({ sandboxId: id })}, 'in_progress', now(), now()) RETURNING id`;
    const res = await app.request(`/h/${a}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-host-id': a },
      body: JSON.stringify({ commandId: cmd, status: 'done', result: { memorySaved: false },
        sandboxStateUpdate: { sandboxId: id, state: 'stopped', snapCaptureToken: cmd } }),
    });
    expect(res.status).toBe(200);
    expect((await row(id)).stop_cpu_features).toBeNull();
  });

  dbTest('leaving a host that cannot restore the image is bounded by the host-hop cap', async () => {
    const fam = family();
    const lacking = await host(fam, { cpuFeatures: NEW_KERNEL });
    const able = await host(fam, { cpuFeatures: OLD_KERNEL });
    const id = await stopped(lacking);
    await pg!`UPDATE sandboxes SET stop_cpu_features = ${pg!.json(OLD_KERNEL)} WHERE id = ${id}`;
    for (const h of [lacking, able, await host(fam)]) {
      await makeHostCommand(pg!, { hostId: h, sandboxId: id }, { op: 'sandbox.start', status: 'done' });
    }
    const res = await start(id);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await row(id)).toMatchObject({ host_id: lacking, state: 'starting' });
    expect(await ops(able)).not.toContain('sandbox.fetch_snap');
  });
});
