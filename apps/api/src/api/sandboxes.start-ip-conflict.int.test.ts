// /start relocation is a safety boundary, not merely a scheduling preference.
//
// These tests drive the real Hono route against real Postgres. A tiny stand-in
// host agent completes sandbox.fetch_snap; assertions read the production rows
// and command queue. The cases pin the two invariants the incident violated:
//   1. never enqueue start on a host proven unable to restore this sandbox;
//   2. every failed target transfer returns schedule()'s capacity exactly once.

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
let seq = 0;
const hostIds: string[] = [];
const sbxIds: string[] = [];
const volumeIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

// The host-agent side of the same conversation, so a refusal can be delivered
// the way a real host delivers it (POST /:hostId/commands/complete) instead of
// being hand-written into the row it is supposed to produce.
let hostAuth: any;
const hostApp = new Hono<{ Variables: { auth: any } }>();
hostApp.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
hostApp.route('/', hostsRoute);
const reportFailure = (hostId: string, body: any) => {
  hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
  return hostApp.request(`/${hostId}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};

const start = (id: string) => app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
const family = () => `start-ip-${process.pid}-${Date.now().toString(36)}-${seq++}`;

async function host(fam: string, o: { alive?: boolean; s3?: boolean; ramMb?: number } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = ${o.ramMb ?? 262144}, disk_total_gb = 2000,
      gpu_total = 0, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${fam}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      last_heartbeat = ${o.alive === false ? pg!`now() - interval '10 minutes'` : pg!`now()`},
      metadata = jsonb_build_object(
        'cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1,
        's3Configured', ${o.s3 !== false}::boolean,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000)
      )
    WHERE id = ${id}`;
  return id;
}

async function stopped(hostId: string, o: { ip?: string; error?: string | null; cpu?: number; ram?: number; disk?: number } = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  sbxIds.push(id);
  const vsockCid = 700_000 + sbxIds.length;
  const generation = '1786663000123-0123456789abcdef0123456789abcdef';
  const prefix = `snapshots/vms/${id}/generations/${generation}`;
  await pg!`
    UPDATE sandboxes SET
      state = 'stopped', internal_ip = ${o.ip ?? '10.42.1.239'}, error_message = ${o.error ?? null},
      vsock_cid = ${vsockCid},
      cpu = ${o.cpu ?? 1}, ram_mb = ${o.ram ?? 512}, disk_gb = ${o.disk ?? 2},
      stopped_at = now() - interval '1 hour', region = 'test-dc',
      snap_refs_bucket = 'platinum-test',
      snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`},
      snap_refs_rootfs_size = ${2 * 1024 ** 3},
      snap_refs_mem_key = ${`${prefix}/memory.manifest`},
      snap_refs_mem_size = ${512 * 1024 ** 2},
      snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`},
      snap_refs_sidecar_size = 4096,
      snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`},
      snap_refs_descriptor_etag = 'descriptor-etag',
      snap_refs_generation = ${generation},
      snap_refs_uploaded_at = now()
    WHERE id = ${id}`;
  return id;
}

async function neighbour(hostId: string, state: 'running' | 'stopped', ip = '10.42.1.239'): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes SET state = ${state}, internal_ip = ${ip}, cpu = 1, ram_mb = 512, disk_gb = 2 WHERE id = ${id}`;
  if (state === 'running') {
    await pg!`UPDATE hosts SET cpu_allocated = cpu_allocated + 1,
                               ram_allocated_mb = ram_allocated_mb + 512,
                               disk_allocated_gb = disk_allocated_gb + 2
               WHERE id = ${hostId}`;
  }
  return id;
}

async function localVolume(sandboxId: string, hostId: string) {
  const volumeId = `vol_start_local_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const attachmentId = `vatt_start_local_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  volumeIds.push(volumeId);
  await pg!`
    INSERT INTO volumes
      (id, org_id, name, type, size_gb, host_id, backing_path, state, attached_to, mount_path, created_at)
    VALUES
      (${volumeId}, ${ORG}, ${volumeId}, 'local', 1, ${hostId},
       ${`/var/platinum/data/volumes/${volumeId}.ext4`}, 'attached', ${sandboxId}, '/mnt/local', now())`;
  await pg!`
    INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state, attached_at, updated_at)
    VALUES
      (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/mnt/local', '', 'rw', 'attached', now(), now())`;
  return { volumeId, attachmentId };
}

const arm = (hostId: string) => pg!`
  UPDATE hosts SET state = 'ready', proxy_reachable = true, last_heartbeat = now(),
                   metadata = metadata - 'cordoned'
   WHERE id = ${hostId}`;

function fakeFetch(hostId: string, status: 'done' | 'failed') {
  let stopping = false;
  const loop = (async () => {
    while (!stopping) {
      await pg!`UPDATE host_commands
                   SET status = ${status}, finished_at = now(),
                       error_message = ${status === 'failed' ? 'injected fetch failure' : null}
                 WHERE host_id = ${hostId} AND op = 'sandbox.fetch_snap'
                   AND status IN ('pending', 'in_progress')`;
      await Bun.sleep(10);
    }
  })();
  return async () => { stopping = true; await loop; };
}

const row = async (id: string) =>
  (await pg!`SELECT state, host_id, error_message FROM sandboxes WHERE id = ${id}`)[0] as any;

const alloc = async (id: string) =>
  (await pg!`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram,
                    disk_allocated_gb AS disk, gpu_allocated AS gpus
               FROM hosts WHERE id = ${id}`)[0] as any;

const ops = async (hostId: string) =>
  (await pg!`SELECT op FROM host_commands WHERE host_id = ${hostId} ORDER BY created_at`).map((r: any) => r.op as string);

// The fence /start, /resume and migrateSandbox all read to decide whether the
// S3 stop-snap still describes this box (refsFresh / crossHostTransferRefusal).
const snapshotStale = async (id: string) =>
  (await pg!`SELECT snap_refs_uploaded_at < stopped_at AS stale FROM sandboxes WHERE id = ${id}`)[0].stale as boolean;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${id}`;
  }
  for (const id of volumeIds) {
    await pg`DELETE FROM volumes WHERE id = ${id}`;
  }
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

describe('/start stateful relocation', () => {
  dbTest('a live IP holder moves the sandbox and preserves the target booking exactly once', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await stopped(src);
    await neighbour(src, 'running');
    const finish = fakeFetch(tgt, 'done');
    try {
      await arm(tgt);
      const res = await start(id);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id, host_id: tgt, state: 'starting' });
      expect(await row(id)).toMatchObject({ host_id: tgt, state: 'starting' });
      expect(await ops(tgt)).toEqual(expect.arrayContaining(['sandbox.fetch_snap', 'sandbox.start']));
      expect(await ops(src)).not.toContain('sandbox.start');
      expect(await alloc(tgt)).toMatchObject({ cpu: 1, ram: 512, disk: 2, gpus: 0 });
    } finally {
      await finish();
    }
  });

  dbTest('an ordinary stopped sibling stays on the source host', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await stopped(src, { ip: '10.42.1.31' });
    await neighbour(src, 'stopped', '10.42.1.31');
    await arm(tgt);
    const res = await start(id);
    expect(res.status).toBe(200);
    expect(await row(id)).toMatchObject({ host_id: src, state: 'starting' });
    expect(await ops(src)).toContain('sandbox.start');
    expect(await ops(tgt)).not.toContain('sandbox.fetch_snap');
    expect(await alloc(tgt)).toMatchObject({ cpu: 0, ram: 0, disk: 0, gpus: 0 });
  });

  dbTest('a previous explicit host refusal moves the sandbox even if the CP sees no live neighbour', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await stopped(src, {
      error: 'resume sbx: guest IP 10.42.1.178 is already reserved on this host — refusing to double-allocate',
      ip: '10.42.1.178',
    });
    const finish = fakeFetch(tgt, 'done');
    try {
      await arm(tgt);
      expect((await start(id)).status).toBe(200);
      expect(await row(id)).toMatchObject({ host_id: tgt, state: 'starting', error_message: null });
    } finally {
      await finish();
    }
  });

  dbTest('no alternate host returns retryable 503 and never retries the refusing source', async () => {
    const fam = family();
    const src = await host(fam);
    const id = await stopped(src);
    await neighbour(src, 'running');
    const before = await alloc(src);
    const res = await start(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'relocation_unavailable', state: 'stopped' });
    expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped' });
    expect(await alloc(src)).toMatchObject(before);
    expect(await ops(src)).not.toContain('sandbox.start');
  });

  dbTest('a non-S3 target is rejected before capacity is booked', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam, { s3: false });
    const id = await stopped(src);
    await neighbour(src, 'running');
    const srcBefore = await alloc(src);
    const before = await alloc(tgt);
    await arm(tgt);
    const res = await start(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'relocation_unavailable' });
    expect(await alloc(tgt)).toMatchObject(before);
    expect(await alloc(src)).toMatchObject(srcBefore);
    expect(await ops(tgt)).not.toContain('sandbox.fetch_snap');
  });

  dbTest('a target already using the snapshot\'s vsock CID is rejected before booking', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await stopped(src);
    await neighbour(src, 'running');
    const cidOwner = await neighbour(tgt, 'running', '10.42.2.44');
    const [snapshot] = await pg!`SELECT vsock_cid FROM sandboxes WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET vsock_cid = ${snapshot.vsock_cid} WHERE id = ${cidOwner}`;
    const before = await alloc(tgt);
    await arm(tgt);
    const res = await start(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'relocation_unavailable', state: 'stopped' });
    expect(await alloc(tgt)).toMatchObject(before);
    expect(await ops(tgt)).not.toContain('sandbox.fetch_snap');
  });

  dbTest('a failed snapshot fetch releases the target and leaves the source retryable', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await stopped(src, { cpu: 4, ram: 8192, disk: 20 });
    await neighbour(src, 'running');
    const srcBefore = await alloc(src);
    const before = await alloc(tgt);
    const finish = fakeFetch(tgt, 'failed');
    try {
      await arm(tgt);
      const res = await start(id);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'relocation_fetch_failed', state: 'stopped' });
      expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped' });
      expect(await alloc(tgt)).toMatchObject(before);
      expect(await alloc(src)).toMatchObject(srcBefore);
      expect(await ops(tgt)).toContain('sandbox.fetch_snap');
      expect(await ops(tgt)).not.toContain('sandbox.start');
      expect(await ops(src)).not.toContain('sandbox.start');
    } finally {
      await finish();
    }
  });

  dbTest('a dead source host moves to a compatible S3 target', async () => {
    const fam = family();
    const src = await host(fam, { alive: false });
    const tgt = await host(fam);
    const id = await stopped(src);
    const finish = fakeFetch(tgt, 'done');
    try {
      await arm(tgt);
      expect((await start(id)).status).toBe(200);
      expect(await row(id)).toMatchObject({ host_id: tgt, state: 'starting' });
      expect(await ops(src)).not.toContain('sandbox.start');
    } finally {
      await finish();
    }
  });

  dbTest('a dead source with a Local Volume refuses relocation before scheduling', async () => {
    const fam = family();
    const src = await host(fam, { alive: false });
    const tgt = await host(fam);
    const id = await stopped(src);
    const { volumeId, attachmentId } = await localVolume(id, src);
    const sourceBefore = await alloc(src);
    const targetBefore = await alloc(tgt);
    const [volumeBefore] = await pg!`
      SELECT state, host_id, attached_to FROM volumes WHERE id = ${volumeId}`;
    const [attachmentBefore] = await pg!`
      SELECT state, host_id, detached_at FROM volume_attachments WHERE id = ${attachmentId}`;
    const finish = fakeFetch(tgt, 'done');
    try {
      await arm(tgt);
      const res = await start(id);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'local_volume_relocation_unsupported', state: 'stopped' });
      expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped' });
      expect(await alloc(src)).toEqual(sourceBefore);
      expect(await alloc(tgt)).toEqual(targetBefore);
      expect((await pg!`SELECT state, host_id, attached_to FROM volumes WHERE id = ${volumeId}`)[0]).toEqual(volumeBefore);
      expect((await pg!`SELECT state, host_id, detached_at FROM volume_attachments WHERE id = ${attachmentId}`)[0]).toEqual(attachmentBefore);
      expect(await ops(src)).not.toContain('sandbox.start');
      expect(await ops(tgt)).not.toContain('sandbox.fetch_snap');
      expect(await ops(tgt)).not.toContain('sandbox.start');
    } finally {
      await finish();
    }
  });

  dbTest('a dead source with no target RAM stays stopped without any allocation leak', async () => {
    const fam = family();
    const src = await host(fam, { alive: false });
    const tgt = await host(fam, { ramMb: 256 });
    const id = await stopped(src, { ram: 512 });
    const before = await alloc(tgt);
    await arm(tgt);
    const res = await start(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'relocation_unavailable', state: 'stopped' });
    expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped' });
    expect(await alloc(tgt)).toMatchObject(before);
    expect(await alloc(src)).toMatchObject({ cpu: 0, ram: 0, disk: 0, gpus: 0 });
    expect(await ops(src)).not.toContain('sandbox.start');
    expect(await ops(tgt)).not.toContain('sandbox.fetch_snap');
  });
});

// A refusal must leave the box recoverable BY the recovery it is supposed to
// trigger. Prod 2026-08-14: three starts were refused for a duplicate guest IP,
// all three landed back in 'stopped' with the refusal preserved for exactly this
// re-placement — and all three had their snapshot marked stale by the same
// handler, so the re-placement answered 503 and nothing recovered.
//
// Driven through BOTH real routes: the host reports the refusal the way the
// host-agent reports it, and only then does /start run. Asserting on a
// hand-written row would have missed the defect entirely, because the defect is
// what the completion handler writes.
describe('a refused resume survives its own refusal', () => {
  dbTest('the refusal keeps the snapshot valid and the next start re-homes the box', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await stopped(src, { ip: '10.42.1.148' });
    await pg!`UPDATE sandboxes SET state = 'starting' WHERE id = ${id}`;
    const cmd = await makeHostCommand(pg!, { hostId: src, sandboxId: id },
      { op: 'sandbox.start', status: 'in_progress' });
    // reclaimGuestIP's wording, verbatim (hosts/host-agent/cmd/host-agent/pause.go).
    const refusal = `resume ${id}: guest IP 10.42.1.148 is already reserved on this host `
      + '(live hypervisor or in-flight allocation) — refusing to double-allocate';
    const done = await reportFailure(src, {
      commandId: cmd, status: 'failed', errorMessage: refusal,
      sandboxStateUpdate: { sandboxId: id, state: 'failed-start', errorMessage: refusal },
    });
    expect(done.status).toBe(200);

    // The refusal is preserved and the row is startable again...
    expect(await row(id)).toMatchObject({ state: 'stopped', host_id: src });
    expect((await row(id)).error_message).toContain('refusing to double-allocate');
    // ...and the resume it refused did not consume, move or invalidate the
    // memory image the re-placement has to carry.
    expect(await snapshotStale(id)).toBe(false);

    const finish = fakeFetch(tgt, 'done');
    try {
      await arm(tgt);
      const res = await start(id);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id, host_id: tgt, state: 'starting' });
      expect(await row(id)).toMatchObject({ host_id: tgt, state: 'starting', error_message: null });
      expect(await ops(tgt)).toEqual(expect.arrayContaining(['sandbox.fetch_snap', 'sandbox.start']));
    } finally {
      await finish();
    }
  });

  dbTest('a cold boot that never ran still gets its first stopped_at', async () => {
    const fam = family();
    const src = await host(fam);
    const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: src }, { state: 'provisioning' });
    sbxIds.push(id);
    await pg!`UPDATE sandboxes SET state = 'provisioning', stopped_at = NULL WHERE id = ${id}`;
    const cmd = await makeHostCommand(pg!, { hostId: src, sandboxId: id },
      { op: 'sandbox.create', status: 'in_progress' });
    const res = await reportFailure(src, {
      commandId: cmd, status: 'failed', errorMessage: "in-VM agent didn't respond within 30s",
      sandboxStateUpdate: { sandboxId: id, state: 'failed-start', errorMessage: "in-VM agent didn't respond within 30s" },
    });
    expect(res.status).toBe(200);
    // reconcileFailedColdBoots' 10-minute rescan window is keyed on this stamp;
    // a box that never ran has no earlier stop to keep.
    const [r] = await pg!`SELECT state, stopped_at FROM sandboxes WHERE id = ${id}`;
    expect(r.state).toBe('failed-start');
    expect(r.stopped_at).not.toBeNull();
  });
});
