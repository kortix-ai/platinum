// /start of a box whose previous VMM is WEDGED on its own host (wedgedSandbox.ts).
//
// Prod 2026-10-16 (Ubuntu 6.8.0-88): cloud-hypervisor processes that survive
// SIGKILL forever (UFFD release vs KVM async PF) keep their sandbox's IP, tap and
// disk held on the host; 38 /starts of two such boxes hit the CP's 5-min timeout
// in 24 h. The host now lists them in hosts.metadata.wedgedSandboxes, and /start
// relocates through the S3 stop-snap or refuses with host_wedged_for_sandbox.
//
// Drives the real Hono route against real Postgres; a stand-in host agent
// completes sandbox.fetch_snap. Every refusal also pins that nothing was booked
// and no start was queued on the wedged host.

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, resetConfig, setConfig } from '../config';
import { newCommitId, newMountId, newVolumeId } from '../vol/paths';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
let seq = 0;
const hostIds: string[] = [];
const sbxIds: string[] = [];
const volIds: string[] = [];
const BY = 'start-wedged-vmm.int';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const start = (id: string) => app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
const family = () => `start-wedged-${process.pid}-${Date.now().toString(36)}-${seq++}`;

/** A 64-vCPU host. `full` gives it ONE vCPU (every box here needs 2): a capacity
 *  refusal no allocation recount can undo. A pre-booked cpu_allocated would be
 *  "fixed" by the scheduler's capacity reconcile, which recounts from real rows. */
async function host(fam: string, o: { full?: boolean; volFp?: string } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = ${o.full ? 1 : 64}, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${fam}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
      vol_v = ${o.volFp ? 1 : 0}, vol_config_fingerprint = ${o.volFp ?? null},
      metadata = jsonb_build_object('volChunkV', 3, 
        'cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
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
      state = 'stopped', internal_ip = ${`10.42.8.${(sbxIds.length % 200) + 10}`}, error_message = NULL,
      vsock_cid = ${720_000 + sbxIds.length}, cpu = ${o.cpu ?? 2}, ram_mb = 1024, disk_gb = 4,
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

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.START_RELOCATE_ON_CAPACITY, BY).catch(() => {});
  await resetConfig(K.ORG_MAX_TOTAL_CPU, BY).catch(() => {});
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


/** Mark sandbox ids as wedged on a host, the way its heartbeat reports them. */
const wedge = (hostId: string, ...ids: string[]) =>
  pg!`UPDATE hosts SET metadata = metadata || jsonb_build_object('wedgedSandboxes', ${pg!.json(ids)}::jsonb) WHERE id = ${hostId}`;

/** host_wedged_for_sandbox, nothing booked anywhere, no start or fetch queued anywhere. */
async function expectWedgedRefusal(res: Response, id: string, src: string, others: string[], before: Record<string, any>) {
  expect(res.status).toBe(503);
  expect(res.headers.get('retry-after')).toBe('300');
  expect(await res.json()).toMatchObject({ code: 'host_wedged_for_sandbox', state: 'stopped', retry_after: 300 });
  expect(await row(id)).toMatchObject({ host_id: src, state: 'stopped' });
  for (const h of [src, ...others]) {
    expect(await alloc(h)).toEqual(before[h]);
    expect(await ops(h)).not.toContain('sandbox.start');
    expect(await ops(h)).not.toContain('sandbox.fetch_snap');
  }
}

describe('/start when the source host reports this box\'s VMM wedged', () => {
  dbTest('relocates through the S3 stop-snap even though the source has room; the source books nothing', async () => {
    const fam = family();
    const src = await host(fam);           // room: only the wedge forces the move
    const tgt = await host(fam);
    const id = await stopped(src);
    await wedge(src, id);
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

  dbTest('a disk-only stop (no S3 snapshot) is refused at once, not queued behind the wedged stop', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await stopped(src, { noRefs: true });
    await wedge(src, id);
    const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
    await expectWedgedRefusal(await start(id), id, src, [tgt], before);
  });

  dbTest('a snapshot from before the current stop is refused (it lacks this stop\'s memory)', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await stopped(src, { staleRefs: true });
    await wedge(src, id);
    const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
    await expectWedgedRefusal(await start(id), id, src, [tgt], before);
  });

  dbTest('a box with a volume mount is refused, never relocated', async () => {
    const fam = family();
    const fp = Bun.hash(fam).toString(16).padStart(16, '0').repeat(4).slice(0, 64);
    const src = await host(fam, { volFp: fp });
    const tgt = await host(fam, { volFp: fp });
    const id = await stopped(src);
    const v = newVolumeId();
    volIds.push(v);
    await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq, storage_config_fingerprint)
              VALUES (${v}, ${ORG}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 2, 1, ${fp})`;
    const c1 = newCommitId();
    await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, merged_from, author_kind, image_sha, index_sha, size_bytes, s3_written)
              VALUES (${c1}, ${v}, ${ORG}, 1, true, 'init', ${pg!.json([])}, 'system', ${'a'.repeat(64)}, ${'e'.repeat(64)}, 1, true)`;
    await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, read_only, generation, mounted_commit_id, state)
              VALUES (${newMountId()}, ${v}, ${ORG}, ${id}, ${src}, '/data', false, 1, ${c1}, 'parked')`;
    await wedge(src, id);
    const before = { [src]: await alloc(src), [tgt]: await alloc(tgt) };
    await expectWedgedRefusal(await start(id), id, src, [tgt], before);
  });

  dbTest('a NEIGHBOUR wedged on the same host changes nothing: the resume stays local', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await stopped(src);
    await wedge(src, 'sbx_someone_else');
    const res = await start(id);
    expect(res.status).toBe(200);
    expect(await row(id)).toMatchObject({ host_id: src, state: 'starting' });
    expect(await ops(src)).toContain('sandbox.start');
    expect(await ops(tgt)).not.toContain('sandbox.fetch_snap');
  });
});
