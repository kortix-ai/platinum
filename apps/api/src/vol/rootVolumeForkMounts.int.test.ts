// A fork or clone of a root-volume sandbox is the same box on a copy of its
// disk: it mounts every volume the source mounts (same path, read_only, pinned
// ref, and the share mode the source ASKED for) and carries its metadata.
// It used to get only the root disk and `{forkedFrom}`, so a box with a shared
// home at /home/dev forked into a box with no home.
//
// Real Postgres, the real fork/clone and create handlers. The only stub is
// forkRootVolume's S3 copy, which hands back a volume made here.
//
// mock.module is process-global in bun; CI runs this file on its own.

import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

let forkResult: { id: string } | null = null;
const actualRootVolume = { ...(await import('./rootVolume')) };
mock.module('./rootVolume', () => ({
  ...actualRootVolume,
  forkRootVolume: async () => {
    if (!forkResult) throw new Error('forkRootVolume stub: no volume prepared');
    return forkResult;
  },
}));

const { sandboxesRoute } = await import('../api/sandboxes');
const { normalizeNetwork, ALL_TRAFFIC } = await import('../api/network');
const { K, setConfig, resetConfig } = await import('../config');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'e'.repeat(64);
let ORG = '', HOST = '', TPL = '';
const vols: string[] = [];

let auth: any = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const keyAuth = (scopes: string[] | null) => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_rvforkmounts', userId: null, scopes });

async function volume(root: boolean): Promise<{ id: string; name: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, mount_path)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 2, 1,
             ${root ? '/' : null})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, name: id.toLowerCase(), head };
}

async function mount(sandbox: string, v: { id: string; head: string }, path: string, o: { readOnly?: boolean; share?: string | null; effective?: string | null; pinned?: string } = {}) {
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation,
             base_commit_id, mounted_commit_id, state, pinned_commit_id, share_requested, share_effective)
           VALUES (${newMountId()}, ${v.id}, ${ORG}, ${sandbox}, ${HOST}, ${path}, '', ${o.readOnly ?? false}, 1, ${v.head}, ${v.head},
             'parked', ${o.pinned ?? null}, ${o.share ?? null}, ${o.effective ?? null})`;
}

const BOX_META = { 'pt.experience': 'box', 'pt.box': 'main', 'pt.home': 'home' };
// Deny everything but one hostname: the policy as the create stores it.
const POLICY = normalizeNetwork({ network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.example.com'] } })!;

/**
 * A stopped Platinum-Experience box: a root volume, a shared home (asked for
 * share "node", running private here), a read-only pinned mount, its box
 * metadata, and control-plane state that belongs to it alone.
 */
async function box() {
  const root = await volume(true);
  const home = await volume(false);
  const ref = await volume(false);
  const R = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({
    ...BOX_META,
    exposures: { '8080': { public: true, generation: 3 } },
    network: { ...POLICY, applied_at: '2026-11-01T00:00:00.000Z' },
    agent: { version: 'x' },
    pool: true,
    forkedFrom: 'sbx_older',
  })} WHERE id = ${R}`;
  await mount(R, root, '/');
  await mount(R, home, '/home/dev', { share: 'node', effective: 'private' });
  await mount(R, ref, '/ref', { readOnly: true, pinned: ref.head });
  return { R, home, ref };
}

async function fork(R: string, via: 'fork' | 'clone', body?: unknown) {
  const res = await app.request(`/v1/sandboxes/${R}/${via}`, {
    method: 'POST',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

const liveMounts = (sandbox: string) => pg`
  SELECT volume_id, mount_path, read_only, sub_path, pinned_commit_id, share_requested
    FROM volume_mounts WHERE sandbox_id = ${sandbox} AND unmounted_at IS NULL ORDER BY mount_path`;

const count = async () => Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n);

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 131072, disk_total_gb = 2048, last_heartbeat = now(),
                            metadata = ${pg.json({ cpu_used_pct: 1, netPolicyV: 2, volChunkV: 1 })},
                            vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg);
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true } }, 'int-test');
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  try {
    await resetConfig(K.ORG_OVERRIDES, 'int-test');
    const sbx = (await pg`SELECT id FROM sandboxes WHERE org_id = ${ORG}`).map((r: any) => r.id);
    for (const v of vols) {
      await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    }
    for (const s of sbx) {
      await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${s}`;
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    }
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG} AND parent_id IS NOT NULL`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    for (const v of vols) {
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

for (const via of ['fork', 'clone'] as const) {
  dbTest(`a ${via} mounts what the source mounts and carries its metadata`, async () => {
    const { R, home, ref } = await box();
    const forkVol = await volume(true);
    forkResult = { id: forkVol.id };
    try {
      auth = keyAuth(null);
      const r = await fork(R, via, { name: `box-${via}-copy` });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.root_volume_id).toBe(forkVol.id);

      const mounts = await liveMounts(r.body.id);
      expect(mounts.map((m: any) => m.mount_path)).toEqual(['/', '/home/dev', '/ref']);
      const [rootM, homeM, refM] = mounts;
      expect(rootM.volume_id).toBe(forkVol.id);
      // The share mode the source ASKED for, not the private one it ran with.
      expect(homeM).toMatchObject({ volume_id: home.id, read_only: false, sub_path: '', share_requested: 'node', pinned_commit_id: null });
      expect(refM).toMatchObject({ volume_id: ref.id, read_only: true, pinned_commit_id: ref.head });

      const [row] = await pg`SELECT name, metadata FROM sandboxes WHERE id = ${r.body.id}`;
      expect(row.name).toBe(`box-${via}-copy`);
      expect(row.metadata).toMatchObject(BOX_META);
      expect(row.metadata[via === 'clone' ? 'clonedFrom' : 'forkedFrom']).toBe(R);
      // The source's own control-plane state is not the copy's. (Its network
      // policy is, applied by the create: see the test below.)
      for (const k of ['exposures', 'agent', 'pool']) expect(row.metadata[k], k).toBeUndefined();
      if (via === 'clone') expect(row.metadata.forkedFrom).toBeUndefined();
    } finally {
      forkResult = null;
    }
  });
}

for (const via of ['fork', 'clone'] as const) {
  dbTest(`a ${via} keeps the source's network policy, on its row and in what the host applies`, async () => {
    // It used to come up with no policy at all: a copy of a deny-all box had
    // open egress. The memory fork/clone always inherited it.
    const { R } = await box();
    const forkVol = await volume(true);
    forkResult = { id: forkVol.id };
    try {
      auth = keyAuth(null);
      const r = await fork(R, via);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const [row] = await pg`SELECT metadata FROM sandboxes WHERE id = ${r.body.id}`;
      const { applied_at: appliedAt, ...policy } = row.metadata.network ?? {};
      expect(policy).toEqual(POLICY);
      expect(appliedAt).not.toBe('2026-11-01T00:00:00.000Z');
      // The boot the host runs carries it, so it is on the TAP before the VM starts.
      const cmds = await pg`SELECT op, payload->'egress' AS egress FROM host_commands
                             WHERE sandbox_id = ${r.body.id} AND payload ? 'egress'`;
      expect(cmds.length, 'a host command with the policy').toBeGreaterThan(0);
      for (const c of cmds) {
        expect(c.egress, c.op).toMatchObject({ mode: 'deny', deny: [ALL_TRAFFIC], domains: ['api.example.com'], proxy: true });
      }
      // And the copy reports it as its own.
      const view = await app.request(`/v1/sandboxes/${r.body.id}/network`);
      expect(view.status).toBe(200);
      const v = await view.json() as any;
      expect(JSON.stringify(v)).toContain('api.example.com');
    } finally {
      forkResult = null;
    }
  });
}

dbTest("a copy starts without the source's restart, heal and heartbeat records", async () => {
  const { R } = await box();
  await pg`UPDATE sandboxes SET metadata = (metadata - 'network') || ${pg.json({
    restart: { id: 'rst_src', reason: 'heal', phase: 'starting', requested_at: '2026-11-14T00:00:00.000Z', attempts: 1 },
    heals: ['2026-11-14T00:00:00.000Z', '2026-11-14T01:00:00.000Z'],
    healExhaustedAt: '2026-11-14T02:00:00.000Z',
    res: { cpuUsageUsec: 123456789, memCurrentBytes: 1024, at: '2026-11-14T02:00:00.000Z' },
  })}::jsonb WHERE id = ${R}`;
  const forkVol = await volume(true);
  forkResult = { id: forkVol.id };
  try {
    auth = keyAuth(null);
    const r = await fork(R, 'fork');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const [row] = await pg`SELECT metadata FROM sandboxes WHERE id = ${r.body.id}`;
    expect(row.metadata).toMatchObject(BOX_META);
    // A restart under way on the copy would be driven by the reconciler, and
    // the source's spent heal budget would keep the copy from being healed.
    for (const k of ['restart', 'heals', 'healExhaustedAt', 'res']) expect(row.metadata[k], k).toBeUndefined();
    // A source with no policy still gives a copy with none.
    expect(row.metadata.network).toBeUndefined();
  } finally {
    forkResult = null;
  }
});

for (const via of ['fork', 'clone'] as const) {
  dbTest(`a ${via} keeps the source's lifecycle timers and auto_resume`, async () => {
    // It used to get the create's defaults (never stop, archive after 7 days,
    // never delete, auto_resume on): a copy of a box that stops after 30 idle
    // minutes ran and billed until someone deleted it.
    const { R } = await box();
    await pg`UPDATE sandboxes SET auto_stop_minutes = 30, auto_archive_days = 3, auto_delete_days = 9, auto_resume = false,
                                  metadata = metadata || ${pg.json({ team: 'a' })}::jsonb
             WHERE id = ${R}`;
    const forkVol = await volume(true);
    forkResult = { id: forkVol.id };
    try {
      auth = keyAuth(null);
      const r = await fork(R, via);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const [row] = await pg`SELECT auto_stop_minutes, auto_archive_days, auto_delete_days, auto_resume, metadata
                               FROM sandboxes WHERE id = ${r.body.id}`;
      const { metadata, ...lifecycle } = row;
      expect(lifecycle).toEqual({ auto_stop_minutes: 30, auto_archive_days: 3, auto_delete_days: 9, auto_resume: false });
      expect(metadata.team).toBe('a');
      expect(metadata[via === 'clone' ? 'clonedFrom' : 'forkedFrom']).toBe(R);
      // network: the copy now inherits the source's policy (tested below), so only exposures stays behind here.
      expect(metadata.exposures).toBeUndefined();
    } finally {
      forkResult = null;
    }
  });
}

dbTest('a timer the create would refuse (written by a compat plane) is fitted, not a failed copy', async () => {
  // setLifecycleTimers writes the columns directly: -1 there is "off" to the
  // reconciler (it acts on > 0), and 400 days is past the create's 365.
  const { R } = await box();
  await pg`UPDATE sandboxes SET auto_stop_minutes = -1, auto_delete_days = 400 WHERE id = ${R}`;
  const forkVol = await volume(true);
  forkResult = { id: forkVol.id };
  try {
    auth = keyAuth(null);
    const r = await fork(R, 'fork');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const [row] = await pg`SELECT auto_stop_minutes, auto_delete_days FROM sandboxes WHERE id = ${r.body.id}`;
    expect(row).toEqual({ auto_stop_minutes: 0, auto_delete_days: 365 });
  } finally {
    forkResult = null;
  }
});

dbTest('a key that may fork but not mount volumes is refused, naming the mounts; volumes: {} forks without them', async () => {
  const { R } = await box();
  const forkVol = await volume(true);
  forkResult = { id: forkVol.id };
  try {
    auth = keyAuth([`sandbox:${R}`]);
    const before = await count();
    const r = await fork(R, 'fork');
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(r.body.code).toBe('insufficient_scope');
    expect(r.body.required).toBe('volumes:write');
    expect(r.body.mounts).toEqual(['/home/dev', '/ref']);
    expect(r.body.error).toContain('/home/dev');
    expect(await count()).toBe(before);

    // Explicitly without the mounts: the fork needs no volumes scope.
    const bare = await fork(R, 'fork', { volumes: {} });
    expect(bare.status, JSON.stringify(bare.body)).toBe(201);
    expect((await liveMounts(bare.body.id)).map((m: any) => m.mount_path)).toEqual(['/']);
  } finally {
    forkResult = null;
  }
});

dbTest('volumes in the body replace the carried mounts; metadata merges but cannot rewrite lineage or reserved keys', async () => {
  const { R } = await box();
  const other = await volume(false);
  const forkVol = await volume(true);
  forkResult = { id: forkVol.id };
  try {
    auth = keyAuth(null);
    const r = await fork(R, 'fork', {
      volumes: { '/work': { volume: other.name } },
      metadata: { 'pt.box': 'second', forkedFrom: 'sbx_forged', pool: true, maintenance: { restartAfter: 1 } },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await liveMounts(r.body.id)).map((m: any) => [m.mount_path, m.volume_id])).toEqual([['/', forkVol.id], ['/work', other.id]]);
    const [row] = await pg`SELECT metadata FROM sandboxes WHERE id = ${r.body.id}`;
    expect(row.metadata['pt.box']).toBe('second');
    expect(row.metadata['pt.experience']).toBe('box');
    expect(row.metadata.forkedFrom).toBe(R);
    expect(row.metadata.pool).toBeUndefined();
    expect(row.metadata.maintenance).toBeUndefined();
  } finally {
    forkResult = null;
  }
});

dbTest('a carried mount of a volume that is now some sandbox\'s root disk is refused, not dropped', async () => {
  const { R, home } = await box();
  // The single-writer rule: the home volume becomes another sandbox's root disk.
  const S = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  await mount(S, home, '/');
  const forkVol = await volume(true);
  forkResult = { id: forkVol.id };
  try {
    auth = keyAuth(null);
    const before = await count();
    const r = await fork(R, 'fork');
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.code).toBe('root_volume_in_use');
    expect(await count()).toBe(before);
  } finally {
    forkResult = null;
    await pg`UPDATE volume_mounts SET unmounted_at = now() WHERE sandbox_id = ${S}`;
  }
});

dbTest('a malformed fork body is a 400 before anything is forked', async () => {
  const { R } = await box();
  auth = keyAuth(null);
  // forkResult is null: reaching forkRootVolume would throw, not 400.
  const r = await fork(R, 'fork', { metadata: 'not-an-object' });
  expect(r.status, JSON.stringify(r.body)).toBe(400);
  expect(r.body.code).toBe('bad_request');
});
