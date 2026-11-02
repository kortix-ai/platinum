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
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { hostsRoute, keepableJailDirs } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
let seq = 0;
const hostIds: string[] = [];
const sbxIds: string[] = [];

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

async function host(fam: string, o: { full?: boolean; cpuFeatures?: Record<string, number>; kernel?: string } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = ${o.full ? 1 : 64}, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${fam}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object(
        'cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true, 'runnerKinds', jsonb_build_array('microvm', 'isolate'),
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
  SELECT state, host_id, relocation_origin_host_id AS origin, error_message, snap_refs_mem_key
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
    const [ev] = await pg!`SELECT kind, severity FROM host_events WHERE sandbox_id = ${id} AND kind = 'resume_returned_to_origin'`;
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
