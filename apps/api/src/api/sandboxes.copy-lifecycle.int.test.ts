// A memory fork or clone keeps the source's lifecycle timers.
//
// The memory fork/clone wrote its child row with none of the source's
// lifecycle fields, so the copy got the column defaults: a fork of a box set
// to stop after 30 idle minutes never stopped (auto_stop_minutes 0) and billed
// until someone deleted it, and auto_resume: false came back true.
// The root-volume copy's half is in vol/rootVolumeForkMounts.int.test.ts.
//
// Its metadata stays lineage and network only. Adapters find "their" sandbox
// by the caller's metadata (a thread id, a user id, a purpose tag): a copy
// carrying those keys would make that lookup match two sandboxes. The copy
// has forkedFrom / clonedFrom for cleanup.
//
// Real Postgres, the real fork and clone handlers. The host is a stand-in on
// the command queue: it finishes the fork's snapshot.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeCreditAccount, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { inheritedNetworkMetadata, normalizeNetwork } from './network';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
let cid = 0;

const owner = () => ({ role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', owner()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const POLICY = normalizeNetwork({ network: { denyOut: ['9.9.9.9/32'] } });
const SOURCE_META = {
  team: 'a',
  network: POLICY,
  exposures: { '8080': { public: true, generation: 3 } },
  agent: { ready: true },
  liveResize: { claim: 'c1' },
  last_start: { at: 1 },
  forkedFrom: 'sbx_older',
  snapshotId: 'snap_older',
};

/** A RUNNING source with lifecycle timers, the caller's metadata and control-plane keys, and a snapshot. */
async function source(): Promise<{ id: string; snap: string }> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  const snap = `snap_cl_${id}`;
  await pg!`UPDATE sandboxes SET internal_ip = ${'10.42.9.' + (10 + cid)}, vsock_cid = ${930_000 + cid++}, region = 'test-dc',
              auto_stop_minutes = 30, auto_archive_days = 3, auto_delete_days = 9, auto_resume = false,
              metadata = ${pg!.json(SOURCE_META as any)}
            WHERE id = ${id}`;
  await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, created_at)
            VALUES (${snap}, ${id}, ${`local://${id}/snap`}, 'unsigned-v1', 0, 0, now())`;
  return { id, snap };
}

/** The host's half of a fork: finish the source's snapshot the moment it is queued. */
function completeForkSnapshot(sourceId: string) {
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const [cmd] = await pg!`SELECT id FROM host_commands
                               WHERE sandbox_id = ${sourceId} AND op = 'sandbox.snapshot'
                                 AND status IN ('pending', 'in_progress') LIMIT 1`;
      if (cmd) {
        await pg!`UPDATE host_commands SET status = 'done', finished_at = now(),
                         result = '{"sizeBytes":1024,"path":"local://x"}'::jsonb
                   WHERE id = ${cmd.id}`;
        return;
      }
      await Bun.sleep(10);
    }
  })();
  return async () => { stop = true; await loop; };
}

async function copy(src: string, via: 'fork' | 'clone') {
  const settle = via === 'fork' ? completeForkSnapshot(src) : null;
  try {
    const res = await app.request(`/v1/sandboxes/${src}/${via}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    const body = await res.json() as any;
    expect(res.status, `${via} ${src} -> ${JSON.stringify(body)}`).toBe(201);
    return body;
  } finally {
    await settle?.();
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 500_000_000);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  // cpu_used_pct is load-bearing: reserveCapacity treats a missing one as 100
  // and refuses every copy as "host saturated".
  await pg`UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`copy-lifecycle-${process.pid}`}, region = 'test-dc', secret_policy_v = 0,
      proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${HOST}`;
});

afterAll(async () => {
  if (!pg) return;
  try {
    const ids = ((await pg`SELECT id FROM sandboxes WHERE org_id = ${ORG}`) as any[]).map((r) => r.id);
    if (ids.length) {
      await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${ids}::text[])`;
      await pg`DELETE FROM snapshots WHERE sandbox_id = ANY(${ids}::text[])`;
      await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ANY(${ids}::text[])`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids}::text[])`;
    }
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG} AND parent_id IS NOT NULL`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

for (const via of ['fork', 'clone'] as const) {
  dbTest(`a memory ${via} keeps the source's lifecycle timers and auto_resume`, async () => {
    const { id: src } = await source();
    const out = await copy(src, via);
    const [row] = await pg!`SELECT auto_stop_minutes, auto_archive_days, auto_delete_days, auto_resume
                              FROM sandboxes WHERE id = ${out.id}`;
    // Before: 0 / 0 / 0 / true, the column defaults. A copy of a box that stops
    // after 30 idle minutes never stopped.
    expect(row).toEqual({ auto_stop_minutes: 30, auto_archive_days: 3, auto_delete_days: 9, auto_resume: false });
  });

  dbTest(`a memory ${via} carries lineage and network, not the caller's metadata`, async () => {
    const { id: src, snap } = await source();
    const out = await copy(src, via);
    const [row] = await pg!`SELECT metadata FROM sandboxes WHERE id = ${out.id}`;
    const meta = row.metadata as Record<string, unknown>;
    // Unchanged by the timers: { forkedFrom|clonedFrom, snapshotId, network } and nothing else.
    expect(Object.keys(meta).sort()).toEqual([via === 'fork' ? 'forkedFrom' : 'clonedFrom', 'network', 'snapshotId']);
    expect(meta[via === 'fork' ? 'forkedFrom' : 'clonedFrom']).toBe(src);
    expect(meta.snapshotId).toBe(via === 'fork' ? out.snapshot_id : snap);
    // The lockdown follows the copy.
    expect(meta.network).toEqual(inheritedNetworkMetadata({ metadata: SOURCE_META }).network);
    // A lookup by the caller's keys must still find the source alone.
    expect(meta.team).toBeUndefined();
  });
}
