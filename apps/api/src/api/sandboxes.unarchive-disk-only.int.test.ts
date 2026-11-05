// A DISK-ONLY archive (archiveMemoryDrop.ts dropped its guest-RAM image)
// unarchives and cold-boots, through the real /start, /resume and the real
// host command completion route.
//
// The host is a stand-in that answers each command the way host-agent does:
// sandbox.unarchive completes with no state update (unarchive_disk_only.go has
// written a disk-only stop by then), and sandbox.start reports the box running
// with ramRestored false, the result a cold boot of a disk-only stop gives
// (snapshotStartCompletionResult). What this file pins is the control plane's
// half: the refs it hands the host, and that nothing in between asks for RAM.
//
// The row has NO tarball, the case that makes this load-bearing: before the
// change /start took such a row down the plain start path, which had no memory
// refs to send and no local jail to start (the host fails "read stop-meta").
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
let seq = 0;
const hostIds: string[] = [];
const sbxIds: string[] = [];
const GIB = 1024 ** 3;

let hostAuth: any = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', hostAuth ?? { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.route('/internal/hosts', hostsRoute);

async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', unarchiveRefsV: 2 });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
      gpu_total = 0, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`unarchive-disk-only-${process.pid}-${seq++}`}, region = 'test-dc',
      secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object(
        'cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000)
      )
    WHERE id = ${id}`;
  return id;
}

/** An archived box whose memory image was dropped: disk-only refs, no tarball. */
async function diskOnlyArchive(hostId: string): Promise<{ id: string; gen: string; base: string }> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'archived' });
  sbxIds.push(id);
  const gen = `${Date.now()}-${randomBytes(16).toString('hex')}`;
  const base = `prod/vms/${id}/generations/${gen}`;
  await pg!`
    UPDATE sandboxes SET
      state = 'archived', internal_ip = ${`10.42.7.${(sbxIds.length % 200) + 10}`},
      vsock_cid = ${830_000 + sbxIds.length}, cpu = 2, ram_mb = 1024, disk_gb = 2, region = 'test-dc',
      started_at = now() - interval '40 days', stopped_at = now() - interval '30 days',
      archived_at = now() - interval '30 days',
      snap_refs_bucket = 'platinum-test', snap_refs_generation = ${gen},
      snap_refs_rootfs_key = ${`${base}/rootfs.manifest`}, snap_refs_rootfs_size = ${8 * GIB},
      snap_refs_mem_key = NULL, snap_refs_mem_size = NULL,
      snap_refs_sidecar_key = ${`${base}/sidecar.tar`}, snap_refs_sidecar_size = 4096,
      snap_refs_descriptor_key = ${`${base}/resume-v2.json`}, snap_refs_descriptor_etag = '"etag"',
      snap_refs_uploaded_at = now() - interval '30 days' + interval '1 minute',
      snap_refs_mem_dropped_key = ${`${base}/memory.manifest`}, snap_refs_mem_dropped_size = ${4 * GIB},
      snap_refs_mem_dropped_gen = ${gen}, snap_refs_mem_dropped_at = now() - interval '23 days',
      archive_s3_key = NULL
    WHERE id = ${id}`;
  return { id, gen, base };
}

const complete = async (hostId: string, body: any): Promise<Response> => {
  hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
  try {
    return await app.request(`/internal/hosts/${hostId}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  } finally {
    hostAuth = null;
  }
};

/**
 * The host stand-in. Answers the box's commands as host-agent would and keeps
 * every payload it was handed.
 */
function standInHost(hostId: string, id: string) {
  const seen: Array<{ op: string; payload: any }> = [];
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const cmds = await pg!`SELECT id, op, payload FROM host_commands
                              WHERE sandbox_id = ${id} AND status IN ('pending', 'in_progress')
                              ORDER BY created_at`;
      for (const cmd of cmds as any[]) {
        if (seen.some((s) => (s as any).id === cmd.id)) continue;
        seen.push({ id: cmd.id, op: cmd.op, payload: cmd.payload } as any);
        if (cmd.op === 'sandbox.unarchive') {
          const r = await complete(hostId, { commandId: cmd.id, status: 'done', result: { ok: true } });
          if (r.status !== 200) throw new Error(`unarchive completion answered ${r.status}`);
        } else if (cmd.op === 'sandbox.start') {
          const r = await complete(hostId, {
            commandId: cmd.id, status: 'done',
            result: { ok: true, ramRestored: false, restore: 'disk_only' },
            sandboxStateUpdate: { sandboxId: id, state: 'running', internalIp: '10.42.7.250' },
          });
          if (r.status !== 200) throw new Error(`start completion answered ${r.status}`);
        }
      }
      await Bun.sleep(5);
    }
  })();
  return async () => { stop = true; await loop; return seen; };
}

const state = async (id: string) =>
  ((await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0] as any).state as string;

async function untilState(id: string, want: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && (await state(id)) !== want) await Bun.sleep(20);
  return state(id);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM host_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`;
    await pg`DELETE FROM host_events WHERE host_id = ${id}`;
    await pg`DELETE FROM hosts WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

function assertDiskOnlyUnarchive(payload: any, box: { id: string; gen: string; base: string }) {
  expect(payload.sandboxId).toBe(box.id);
  expect(payload.s3Key).toBeUndefined();            // no tarball: the refs are the only copy
  const refs = payload.snapRefs;
  expect(refs.diskOnly).toBe(true);
  expect(refs).not.toHaveProperty('memManifestKey'); // nothing for the host to restore RAM from
  expect(refs).not.toHaveProperty('memSizeBytes');
  expect(refs.generation).toBe(box.gen);
  expect(refs.rootfsManifestKey).toBe(`${box.base}/rootfs.manifest`);
  expect(refs.sidecarS3Key).toBe(`${box.base}/sidecar.tar`);
  expect(refs.descriptorKey).toBe(`${box.base}/resume-v2.json`);
  // The box's shape, for an archived stop-meta that predates it.
  expect(payload.cpu).toBe(2);
  expect(payload.ramMb).toBe(1024);
  expect(Number(payload.vsockCid)).toBeGreaterThan(0);
}

describe('a disk-only archive unarchives and cold-boots', () => {
  dbTest('POST /start: unarchive with disk-only refs, then a start that asks for no RAM, then running', async () => {
    const h = await host();
    const box = await diskOnlyArchive(h);
    const settle = standInHost(h, box.id);
    const res = await app.request(`/v1/sandboxes/${box.id}/start`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await untilState(box.id, 'running')).toBe('running');
    const seen = await settle();

    // Before the change: ['sandbox.start'] alone, with nothing to start from.
    expect(seen.map((s) => s.op)).toEqual(['sandbox.unarchive', 'sandbox.start']);
    assertDiskOnlyUnarchive(seen[0].payload, box);
    // The start finds the disk-only stop the unarchive wrote: no memory refs.
    const start = seen[1].payload;
    expect(start.snapRefs?.memManifestKey).toBeUndefined();
  });

  dbTest('POST /resume (the SDK and the edge\'s auto-resume): the same restore', async () => {
    const h = await host();
    const box = await diskOnlyArchive(h);
    const settle = standInHost(h, box.id);
    const res = await app.request(`/v1/sandboxes/${box.id}/resume`, { method: 'POST' });
    expect([200, 202]).toContain(res.status);
    expect(await untilState(box.id, 'running')).toBe('running');
    const seen = await settle();
    expect(seen.map((s) => s.op)).toEqual(['sandbox.unarchive', 'sandbox.start']);
    assertDiskOnlyUnarchive(seen[0].payload, box);
    expect(seen[1].payload.snapRefs?.memManifestKey).toBeUndefined();
  });

  dbTest('a box whose refs are disk-only for ANOTHER generation is not restored from them', async () => {
    // A later stop published a new generation: the drop marker is void, and the
    // refs (no memory key) are merely incomplete. No disk-only refs go out.
    const h = await host();
    const box = await diskOnlyArchive(h);
    await pg!`UPDATE sandboxes SET snap_refs_mem_dropped_gen = ${`${Date.now() - 1}-${'0'.repeat(32)}`} WHERE id = ${box.id}`;
    const settle = standInHost(h, box.id);
    await app.request(`/v1/sandboxes/${box.id}/resume`, { method: 'POST' });
    await Bun.sleep(200);
    const seen = await settle();
    const unarchive = seen.find((s) => s.op === 'sandbox.unarchive');
    expect(unarchive?.payload?.snapRefs).toBeUndefined();
  });
});
