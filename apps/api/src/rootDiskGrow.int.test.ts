// A root-volume sandbox's disk grows live (diskGrow.ts, host-agent
// disk_grow.go growRootDisk), against a REAL Postgres and the real sandboxes
// route. The host is simulated: a test answers each sandbox.grow_disk the way
// the agent does.
//
//   - a running box grows now when its device holds the size, and waits for
//     its next start when it booted on a smaller one (GROW_LATER): disk_gb
//     keeps the new size, the reconciler leaves it alone until the box has
//     started again, then sends the grow;
//   - a host without the capability is not asked;
//   - a stopped box takes the size at its next start;
//   - it autogrows by default when nearly full; its own limit wins;
//   - its boot asks vold for a device that holds its plan's root disk cap.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { autoGrowDisks, settleDiskGrow, GROW_LATER, GROW_NOT_LANDED, liveGrowRefusal } from './diskGrow';
import { cfgJson, K, loadConfig, rootDiskCapGb, setConfig } from './config';
import { volMountsForCommand } from './vol/mounts';
import { db } from './db/client';
import { newCommitId, newMountId, newVolumeId } from './vol/paths';

const pg = intPg();
const GIB = 1024 ** 3;
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'f'.repeat(64);
let ORG = '', HOST = '', OLDHOST = '', TPL = '', SBX = '';
const vols: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: 'usr_rootgrow', scopes: ['*'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const resize = async (id: string, body: unknown) => {
  const res = await app.request(`/v1/sandboxes/${id}/resize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
};
const row = async (id = SBX) => (await pg`SELECT disk_gb, state, metadata, started_at::text AS started FROM sandboxes WHERE id = ${id}`)[0] as any;
const growCmds = async (id = SBX) => await pg`SELECT id, status, payload FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.grow_disk' ORDER BY created_at` as any[];

/** Answer the next pending grow of `id` like the agent: done, or failed with `error`. */
function answerNextGrow(id: string, error: string | null, result: Record<string, unknown> = {}) {
  return (async () => {
    for (let i = 0; i < 200; i++) {
      const [c] = await pg`SELECT id, host_id, sandbox_id, payload FROM host_commands
                            WHERE sandbox_id = ${id} AND op = 'sandbox.grow_disk' AND status = 'pending' LIMIT 1` as any[];
      if (c) {
        await pg`UPDATE host_commands SET status = ${error ? 'failed' : 'done'}, error_message = ${error},
                   result = ${error ? null : pg.json(result as any)}, finished_at = now() WHERE id = ${c.id}`;
        await settleDiskGrow({ hostId: c.host_id, sandboxId: c.sandbox_id, payload: c.payload }, error ? 'failed' : 'done', error ?? undefined, error ? null : result);
        return c.id as string;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('no grow command arrived');
  })();
}

async function rootMount(sandboxId: string): Promise<void> {
  const volumeId = newVolumeId();
  const head = newCommitId();
  vols.push(volumeId);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, mount_path, attached_to)
           VALUES (${volumeId}, ${ORG}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 80, ${80 * GIB}, ${FP}, ${HOST}, 2, 1, '/', ${sandboxId})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${volumeId}, ${ORG}, 1, true, 'init', 'system', ${sha('a')}, ${sha('b')}, ${80 * GIB}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volumeId}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state, base_commit_id, mounted_commit_id)
           VALUES (${newMountId()}, ${volumeId}, ${ORG}, ${sandboxId}, ${HOST}, '/', 'mounted', ${head}, ${head})`;
}

async function freshBox(state = 'running', hostId = HOST): Promise<string> {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId }, { state, diskGb: 80 });
  await pg`UPDATE sandboxes SET started_at = now() - interval '1 hour',
             metadata = jsonb_build_object('vmDisk', jsonb_build_object('usedPct', 50, 'totalBytes', ${78 * GIB}::bigint))
           WHERE id = ${id}`;
  await rootMount(id);
  return id;
}

/** Put the org on the enterprise tier (100 GB per sandbox, so a 500 GB root disk cap), merged into the live overrides. */
async function setOrgOverride(orgId: string, entry: Record<string, unknown> | null): Promise<void> {
  await loadConfig();
  const current = { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}) };
  if (entry === null) delete current[orgId]; else current[orgId] = entry;
  await setConfig(K.ORG_OVERRIDES, current, 'rootDiskGrow.int.test');
}

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  await setOrgOverride(ORG, { tier: 'enterprise', rootVolume: true });
  await makeCreditAccount(pg, ORG, 1_000_000_000);
  HOST = await makeHost(pg, { state: 'ready' });
  OLDHOST = await makeHost(pg, { state: 'ready' });
  for (const h of [HOST, OLDHOST]) {
    await pg`UPDATE hosts SET cpu_total = 512, ram_total_mb = 1048576, disk_total_gb = 100000 WHERE id = ${h}`;
  }
  await pg`UPDATE hosts SET metadata = ${pg.json({ rootDiskGrowV: 1, cpu_used_pct: 5, mem_used_pct: 5 })} WHERE id = ${HOST}`;
  await pg`UPDATE hosts SET metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 5 })} WHERE id = ${OLDHOST}`;
  TPL = await makeTemplate(pg);
  SBX = await freshBox();
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  try {
    await setOrgOverride(ORG, null);
    await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`;
    for (const v of vols) {
      await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OLDHOST})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM hosts WHERE id IN (${HOST}, ${OLDHOST})`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('a root disk may be five times its plan cap, never past limits.root_disk_max_gb', () => {
  expect(rootDiskCapGb(ORG)).toBe(500);
});

dbTest('a running root disk grows live when its device holds the size', async () => {
  const answered = answerNextGrow(SBX, null, { diskGb: 120, fsBytes: 120 * GIB, root: true });
  const r = await resize(SBX, { disk_gb: 120 });
  await answered;
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.body).toMatchObject({ disk_gb: 120, applies_at: 'now', fs_bytes: 120 * GIB });
  const s = await row();
  expect(s.disk_gb).toBe(120);
  expect(s.metadata.diskGrow).toMatchObject({ from: 80, to: 120, by: 'api' });
  const cmds = await growCmds();
  expect(cmds.length).toBe(1);
  expect(cmds[0].payload).toMatchObject({ sandboxId: SBX, diskGb: 120 });
});

dbTest('one booted on a smaller device keeps the size and grows after its next start', async () => {
  const id = await freshBox();
  const answered = answerNextGrow(id, `${GROW_LATER}the root disk started on a 80 GB device; it grows to 200 GB at its next start`);
  const r = await resize(id, { disk_gb: 200 });
  await answered;
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.body).toMatchObject({ disk_gb: 200, applies_at: 'next_start' });
  expect(r.body.message).toContain('at its next start');
  let s = await row(id);
  expect(s.disk_gb).toBe(200);
  expect(s.metadata.diskGrow.waitStart).toBe(s.started);
  expect(s.metadata.diskGrow.unsupported).toBeUndefined();
  // Not asked again while it runs on the same boot, however long it waits.
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{diskGrow,at}', '"2000-01-01T00:00:00Z"') WHERE id = ${id}`;
  await autoGrowDisks();
  expect((await growCmds(id)).length).toBe(1);
  // Started again: the reconciler sends the grow, which now lands.
  await pg`UPDATE sandboxes SET started_at = now() WHERE id = ${id}`;
  await autoGrowDisks();
  const cmds = await growCmds(id);
  expect(cmds.length).toBe(2);
  expect(cmds[1]).toMatchObject({ status: 'pending', payload: { diskGb: 200 } });
  s = await row(id);
  expect(s.disk_gb).toBe(200);
});

dbTest('a host whose agent cannot grow a root disk is not asked', async () => {
  const id = await freshBox('running', OLDHOST);
  const r = await resize(id, { disk_gb: 120 });
  expect(r.status, JSON.stringify(r.body)).toBe(409);
  expect(r.body.code).toBe('sandbox_not_resizable');
  expect((await row(id)).disk_gb).toBe(80);
  expect((await growCmds(id)).length).toBe(0);
  // Nor by the autogrow, however full.
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{vmDisk,usedPct}', '97') WHERE id = ${id}`;
  await autoGrowDisks();
  expect((await growCmds(id)).length).toBe(0);
});

dbTest('a stopped root disk takes the size at its next start', async () => {
  const id = await freshBox('stopped');
  const r = await resize(id, { disk_gb: 300 });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.body).toMatchObject({ disk_gb: 300, applies_at: 'next_start' });
  const s = await row(id);
  expect(s.disk_gb).toBe(300);
  expect(s.metadata.diskGrow).toMatchObject({ from: 80, to: 300, tries: 0 });
  // Its next start: running on a host that grows root disks, the reconciler sends it.
  await pg`UPDATE sandboxes SET state = 'running', host_id = ${HOST}, started_at = now() WHERE id = ${id}`;
  await autoGrowDisks();
  const cmds = await growCmds(id);
  expect(cmds.length).toBe(1);
  expect(cmds[0].payload).toMatchObject({ diskGb: 300 });
});

dbTest('a root disk past its plan cap, or past 100 GB for an ordinary disk, is refused', async () => {
  const cap = rootDiskCapGb(ORG);
  const id = await freshBox('stopped');
  const r = await resize(id, { disk_gb: cap + 1 });
  expect(r.status, JSON.stringify(r.body)).toBe(400);
  expect(r.body.code).toBe('spec_over_tier_cap');
  const plain = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped', diskGb: 10 });
  const p = await resize(plain, { disk_gb: 101 });
  expect(p.status, JSON.stringify(p.body)).toBe(400);
  expect(p.body.code).toBe('spec_over_tier_cap');
});

dbTest('a nearly full root disk autogrows by default; its own limit wins', async () => {
  const id = await freshBox();
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{vmDisk,usedPct}', '95') WHERE id = ${id}`;
  await autoGrowDisks();
  let cmds = await growCmds(id);
  expect(cmds.length).toBe(1);
  expect(cmds[0].payload).toMatchObject({ diskGb: Math.min(120, rootDiskCapGb(ORG)) });
  expect((await row(id)).metadata.diskGrow).toMatchObject({ by: 'auto', from: 80 });

  const off = await freshBox();
  const r = await resize(off, { disk_autogrow_max_gb: 0 });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.body).toMatchObject({ disk_autogrow_max_gb: 0, disk_gb: 80 });
  expect((await row(off)).metadata.diskAutogrow).toEqual({ maxGb: 0 });
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{vmDisk,usedPct}', '95') WHERE id = ${off}`;
  await autoGrowDisks();
  expect((await growCmds(off)).length).toBe(0);
});

dbTest('a box at its cap does not grow; one below it grows by itself to the cap, step by step', async () => {
  const cap = rootDiskCapGb(ORG);
  const atCap = await freshBox();
  await pg`UPDATE sandboxes SET disk_gb = ${cap},
             metadata = jsonb_build_object('vmDisk', jsonb_build_object('usedPct', 97, 'totalBytes', ${cap * GIB}::bigint, 'availBytes', ${3 * GIB}::bigint))
           WHERE id = ${atCap}`;
  await autoGrowDisks();
  expect((await growCmds(atCap)).length, 'a disk at its root cap has nowhere to grow (alert-cron guest_disk_full pages it)').toBe(0);

  // A new PTXP box starts below the cap (ptxp-api spec::DEFAULT_SIZE, 100 GB) and grows into it.
  const small = await freshBox();
  await pg`UPDATE sandboxes SET disk_gb = 100,
             metadata = jsonb_build_object('vmDisk', jsonb_build_object('usedPct', 91, 'totalBytes', ${100 * GIB}::bigint, 'availBytes', ${9 * GIB}::bigint))
           WHERE id = ${small}`;
  await autoGrowDisks();
  const cmds = await growCmds(small);
  expect(cmds.length).toBe(1);
  expect(cmds[0].payload).toMatchObject({ diskGb: Math.min(150, cap) });
  expect((await row(small)).disk_gb).toBe(Math.min(150, cap));
});

dbTest('autogrow reads how full the disk is from its bytes when the reported percent is behind', async () => {
  const id = await freshBox();
  // usedPct says 63 while total minus available says 95: the bytes are what ENOSPC is judged on.
  await pg`UPDATE sandboxes SET metadata = jsonb_build_object('vmDisk', jsonb_build_object(
             'usedPct', 63, 'totalBytes', ${80 * GIB}::bigint, 'availBytes', ${4 * GIB}::bigint))
           WHERE id = ${id}`;
  await autoGrowDisks();
  const cmds = await growCmds(id);
  expect(cmds.length).toBe(1);
  expect(cmds[0].payload).toMatchObject({ diskGb: Math.min(120, rootDiskCapGb(ORG)) });
});

dbTest('a box booted on a filesystem bigger than its disk_gb grows past that filesystem, not to it', async () => {
  const id = await freshBox();
  // A fork of a box that had grown to 225 GB, booted asking for 100.
  await pg`UPDATE sandboxes SET disk_gb = 100,
             metadata = jsonb_build_object('vmDisk', jsonb_build_object('usedPct', 92, 'totalBytes', ${225 * GIB}::bigint, 'availBytes', ${18 * GIB}::bigint))
           WHERE id = ${id}`;
  await autoGrowDisks();
  const cmds = await growCmds(id);
  expect(cmds.length).toBe(1);
  expect(cmds[0].payload).toMatchObject({ diskGb: Math.min(338, rootDiskCapGb(ORG)) });
});

dbTest("a root disk's boot asks for a device that holds its plan's root disk cap", async () => {
  const id = await freshBox('starting');
  const { volMounts } = await volMountsForCommand(db, id, HOST, 'sandbox.create', true);
  const root = (volMounts ?? []).find((m: any) => m.root) as any;
  expect(root).toBeTruthy();
  expect(root.deviceBytes).toBe(Math.max(rootDiskCapGb(ORG), 80) * GIB);
  // disk_gb past the cap (an operator's override) is held too.
  await pg`UPDATE sandboxes SET disk_gb = ${rootDiskCapGb(ORG) + 7} WHERE id = ${id}`;
  const again = await volMountsForCommand(db, id, HOST, 'sandbox.create', true);
  expect((again.volMounts ?? []).find((m: any) => m.root)).toMatchObject({ deviceBytes: (rootDiskCapGb(ORG) + 7) * GIB });
});

dbTest('64 GB of RAM only for a root-volume box (its stop saves no memory image), within its plan', async () => {
  const plain = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped', diskGb: 10 });
  const p = await resize(plain, { ram_mb: 65536 });
  expect(p.status, JSON.stringify(p.body)).toBe(400);
  expect(p.body).toMatchObject({ code: 'spec_over_tier_cap', field: 'ram_mb', cap: 32768 });
  const id = await freshBox('stopped');
  // enterprise: 32 GB per sandbox, so the plan refuses until the org's own cap is raised.
  const r = await resize(id, { ram_mb: 65536 });
  expect(r.status, JSON.stringify(r.body)).toBe(400);
  expect(r.body).toMatchObject({ code: 'spec_over_tier_cap', cap: 32768 });
  await setOrgOverride(ORG, { tier: 'enterprise', rootVolume: true, maxCpu: 16, maxRamMb: 65536 });
  const ok = await resize(id, { cpu: 16, ram_mb: 65536 });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  expect(ok.body).toMatchObject({ cpu: 16, ram_mb: 65536, applies_at: 'next_start' });
  await setOrgOverride(ORG, { tier: 'enterprise', rootVolume: true });
});

// Prod 2026-11-13, sbx_01M75RS2JJEA60MJQJJ2EXPK2S (a PTXP machine at 96%): three autogrow sends were
// all answered {"deferred":"busy"} (its root volume's commit was still merging), the host never tried,
// and the reconciler counted each as a try that "did not land": the box was marked unsupported and
// could never grow again, by hand or by itself.
dbTest('a grow the host deferred spends no try: the reconciler sends it again until it lands', async () => {
  const id = await freshBox();
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{vmDisk}', ${pg.json({ usedPct: 96, totalBytes: 78 * GIB, availBytes: 3 * GIB })}) WHERE id = ${id}`;
  let answered = answerNextGrow(id, null, { deferred: 'busy' });
  await autoGrowDisks();
  await answered;
  let s = await row(id);
  expect(s.disk_gb).toBeGreaterThan(80);
  const target = s.disk_gb;
  for (let i = 0; i < 4; i++) { // more deferrals than GROW_MAX_TRIES
    await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{diskGrow,at}', '"2000-01-01T00:00:00Z"') WHERE id = ${id}`;
    answered = answerNextGrow(id, null, { deferred: 'busy' });
    await autoGrowDisks();
    await answered;
  }
  s = await row(id);
  expect(s.disk_gb).toBe(target);                                 // not undone
  expect(s.metadata.diskGrow.unsupported).toBeUndefined();
  expect(s.metadata.diskGrow).toMatchObject({ tries: 0, deferred: 5 });
  // The VM is free on the next send: the grow lands.
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{diskGrow,at}', '"2000-01-01T00:00:00Z"') WHERE id = ${id}`;
  answered = answerNextGrow(id, null, { diskGb: target, fsBytes: target * GIB, root: true });
  await autoGrowDisks();
  await answered;
  expect((await growCmds(id)).length).toBe(6);
  s = await row(id);
  expect(s.disk_gb).toBe(target);
  expect(s.metadata.diskGrow.unsupported).toBeUndefined();
});

dbTest('past GROW_MAX_DEFERRALS a deferral counts as a try again', async () => {
  const id = await freshBox();
  await pg`UPDATE sandboxes SET disk_gb = 120, metadata = metadata || ${pg.json({ diskGrow: { from: 80, to: 120, by: 'auto', at: '2000-01-01T00:00:00Z', tries: 2, deferred: 36 } })} WHERE id = ${id}`;
  const [c] = await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status)
                         VALUES (${'cmd_' + id.slice(4)}, ${HOST}, ${id}, 'sandbox.grow_disk', ${pg.json({ sandboxId: id, diskGb: 120 })}, 'done') RETURNING host_id, sandbox_id, payload` as any[];
  await settleDiskGrow({ hostId: c.host_id, sandboxId: c.sandbox_id, payload: c.payload }, 'done', undefined, { deferred: 'busy' });
  const s = await row(id);
  expect(s.metadata.diskGrow).toMatchObject({ tries: 2, deferred: 36 }); // no refund
});

// The boxes already marked by deferrals heal without a hand write: the mark is no refusal for /resize,
// and the reconciler grows a full box again a day after it.
dbTest('a box marked "did not land" may grow again: /resize at once, autogrow a day later', async () => {
  const mark = { from: 80, to: 120, by: 'auto', at: new Date(Date.now() - 2 * 3600_000).toISOString(), tries: 3, unsupported: `${GROW_NOT_LANDED} after 3 tries` };
  expect(liveGrowRefusal({ diskGrow: mark })).toBeNull();
  expect(liveGrowRefusal({ diskGrow: { ...mark, unsupported: "the guest's agent cannot grow ext4" } })).toBe("the guest's agent cannot grow ext4");

  const manual = await freshBox();
  await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ diskGrow: mark })} WHERE id = ${manual}`;
  const answered = answerNextGrow(manual, null, { diskGb: 100, fsBytes: 100 * GIB, root: true });
  const r = await resize(manual, { disk_gb: 100 });
  await answered;
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect((await row(manual)).metadata.diskGrow.unsupported).toBeUndefined();

  const auto = await freshBox();
  await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ diskGrow: mark, vmDisk: { usedPct: 96, totalBytes: 78 * GIB, availBytes: 3 * GIB } })} WHERE id = ${auto}`;
  await autoGrowDisks();
  expect((await growCmds(auto)).length).toBe(0);                    // two hours after the mark: not yet
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{diskGrow,at}', ${JSON.stringify(new Date(Date.now() - 25 * 3600_000).toISOString())}::jsonb) WHERE id = ${auto}`;
  await autoGrowDisks();
  const cmds = await growCmds(auto);
  expect(cmds.length).toBe(1);
  const s = await row(auto);
  expect(s.disk_gb).toBeGreaterThan(80);
  expect(s.metadata.diskGrow.unsupported).toBeUndefined();
});
