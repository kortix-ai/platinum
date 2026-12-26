// A disk copy of a burst RAM sandbox (api/sandboxes.ts diskCopyRam): a clone, a fork or a create from a snapshot of a
// guest of burst_ram_mb above the ram_mb it asked for cold-boots the snapshot's disk, so it boots at the RAM its source
// asked for: its row has no burst_ram_mb, its host is booked at the ask, and its sandbox.clone names the ask (ramMb).
// Only on a host whose agent boots a disk copy at that RAM (metadata.diskCloneRamV); on any other host the copy boots
// at the snapshot's RAM and is booked and counted at it, as before. A source without burst RAM changes nothing.
//
// Real Postgres, the real routes. The host is a stand-in on the command queue: it finishes a fork's sandbox.snapshot
// the moment it is queued.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeCreditAccount } from '../test/factories';
import { cfgJson, K, loadConfig, setConfig, __setConfigValueForTest } from '../config';
import { init as initSnapshotSig } from '../snapshotSig';
import { sandboxesRoute } from './sandboxes';

const pg: ReturnType<typeof postgres> | null = DB_READY ? intPg() : null;
let ORG = '', TPL = '', NEW = '', OLD = '';
let cid = 0;
const ASK = 2048, BURST = 8192;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
const post = (path: string, body: unknown) => app.request(`/v1/sandboxes${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

async function setOrgOverride(orgId: string, entry: Record<string, unknown> | null): Promise<void> {
  await loadConfig();
  const current = { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}) };
  if (entry === null) delete current[orgId]; else current[orgId] = entry;
  await setConfig(K.ORG_OVERRIDES, current, 'sandboxes.burstRamCopy.int.test');
}

// A ready host with room, booked at nothing; `diskCloneRam`: its agent boots a disk copy at the command's RAM.
async function readyHost(id: string, diskCloneRam: boolean) {
  await pg!`UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`burst-ram-copy-${process.pid}`}, region = 'test-dc', secret_policy_v = 0,
      proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true, 'cpuBurstV', 1, 'durableSnapshotsV', 1,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
        || CASE WHEN ${diskCloneRam} THEN jsonb_build_object('diskCloneRamV', 1) ELSE '{}'::jsonb END
    WHERE id = ${id}`;
}

// A running source on `host`: a guest of BURST for an ask of ASK (a burst RAM create), or a plain one of ASK.
async function source(host: string, burst: boolean): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: host }, { state: 'running' });
  await pg!`UPDATE sandboxes SET ram_mb = ${ASK}, burst_ram_mb = ${burst ? BURST : null}, internal_ip = ${'10.44.9.' + (10 + cid)},
                   vsock_cid = ${950_000 + cid++}, region = 'test-dc' WHERE id = ${id}`;
  return id;
}

async function userSnapshot(sandboxId: string, host: string): Promise<string> {
  const id = `snap_brc_${sandboxId.slice(-10)}_${cid++}`;
  await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, durable, host_id, created_at)
            VALUES (${id}, ${sandboxId}, ${`local://${sandboxId}/${id}`}, 'unsigned-v1', 1, 1, 'user', false, ${host}, now())`;
  return id;
}

/** The host's half of a fork: finish the source's sandbox.snapshot the moment it is queued. */
function finishSnapshot(sandboxId: string) {
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const [cmd] = await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.snapshot'
                                 AND status IN ('pending', 'in_progress') LIMIT 1`;
      if (cmd) {
        await pg!`UPDATE host_commands SET status = 'done', finished_at = now(),
                         result = '{"sizeBytes":2048,"uniqueBytes":2048,"path":"local://x","manifestHash":"00"}'::jsonb
                   WHERE id = ${cmd.id}`;
        return;
      }
      await Bun.sleep(10);
    }
  })();
  return async () => { stop = true; await loop; };
}

async function copy(route: 'from-snapshot' | 'clone' | 'fork', src: string, host: string) {
  if (route === 'fork') {
    const done = finishSnapshot(src);
    try { return await post(`/${src}/fork`, {}); } finally { await done(); }
  }
  const snap = await userSnapshot(src, host);
  return route === 'clone' ? post(`/${src}/clone`, { snapshot_id: snap }) : post('/from-snapshot', { snapshot_id: snap });
}

beforeAll(async () => {
  if (!DB_READY) return;
  initSnapshotSig();   // a server-boot concern; an ephemeral key in tests
  ORG = await makeOrg(pg!);
  await makeCreditAccount(pg!, ORG, 500_000_000);
  TPL = await makeTemplate(pg!);
  NEW = await makeHost(pg!, { state: 'ready' });
  OLD = await makeHost(pg!, { state: 'ready' });
  await setOrgOverride(ORG, { sandboxBurstRamMb: BURST, maxTotalRamMb: 10_000_000, maxTotalCpu: 10_000, maxTotalDiskGb: 100_000 });
});

afterAll(async () => {
  __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, undefined);
  if (!pg) return;
  await setOrgOverride(ORG, null).catch(() => {});
  const ids = ((await pg`SELECT id FROM sandboxes WHERE org_id = ${ORG}`) as any[]).map((r) => r.id);
  if (ids.length) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${ids}::text[])`;
    await pg`DELETE FROM snapshots WHERE sandbox_id = ANY(${ids}::text[])`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids}::text[])`;
  }
});

for (const route of ['from-snapshot', 'clone', 'fork'] as const) {
  dbTest(`a ${route} of a burst RAM sandbox boots at the RAM its source asked for on a host that can, at its burst RAM on one that cannot`, async () => {
    const seen: Record<string, unknown> = {};
    for (const [label, host, burst] of [
      ['burst source, host boots a disk copy at its RAM', NEW, true],
      ['burst source, older agent', OLD, true],
      ['plain source', NEW, false],
    ] as const) {
      await readyHost(NEW, true);
      await readyHost(OLD, false);
      const src = await source(host, burst);
      const res = await copy(route, src, host);
      const body = await res.json() as any;
      expect(res.status, `${route} ${label}: ${JSON.stringify(body)}`).toBe(201);
      const [row] = await pg!`SELECT host_id, ram_mb, burst_ram_mb FROM sandboxes WHERE id = ${body.id}`;
      const [cmd] = await pg!`SELECT op, payload FROM host_commands WHERE sandbox_id = ${body.id}`;
      const [h] = await pg!`SELECT ram_allocated_mb::int AS r FROM hosts WHERE id = ${host}`;
      seen[label] = { host: row.host_id === host, op: cmd.op, row: [row.ram_mb, row.burst_ram_mb], payloadRamMb: cmd.payload?.ramMb, booked: h.r };
    }
    expect(seen).toEqual({
      'burst source, host boots a disk copy at its RAM': { host: true, op: 'sandbox.clone', row: [ASK, null], payloadRamMb: ASK, booked: ASK },
      'burst source, older agent': { host: true, op: 'sandbox.clone', row: [ASK, BURST], payloadRamMb: undefined, booked: BURST },
      'plain source': { host: true, op: 'sandbox.clone', row: [ASK, null], payloadRamMb: undefined, booked: ASK },
    });
  });
}

// flags.snapshot_warm_capture: the host captures a user snapshot's warm image at the RAM a create from it will boot
// at, and the image restores at that RAM only (host-agent snapshot_warm.go warmCaptureRam, warmImageFits). For a burst
// RAM source that is the RAM it asked for (diskCopyRam above), which its sandbox.snapshot names as copyRamMb; for
// every other snapshot, and with the flag off, the command is what it was.
dbTest('a user snapshot names the RAM its copies boot at (copyRamMb) with flags.snapshot_warm_capture on, and only then', async () => {
  const seen: Record<string, unknown> = {};
  try {
    for (const [label, host, burst, flag] of [
      ['flag on, burst source, host boots a disk copy at its RAM', NEW, true, true],
      ['flag on, burst source, older agent', OLD, true, true],
      ['flag on, plain source', NEW, false, true],
      ['flag off, burst source', NEW, true, false],
    ] as const) {
      __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, flag);
      await readyHost(NEW, true);
      await readyHost(OLD, false);
      const src = await source(host, burst);
      const done = finishSnapshot(src);
      let res: Response;
      try { res = await post(`/${src}/snapshot`, {}); } finally { await done(); }
      expect(res.status, `${label}: ${await res.clone().text()}`).toBeLessThan(300);
      const [cmd] = await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${src} AND op = 'sandbox.snapshot'`;
      seen[label] = { kind: cmd.payload?.snapshotKind, copyRamMb: cmd.payload?.copyRamMb, named: 'copyRamMb' in (cmd.payload ?? {}) };
    }
  } finally {
    __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, undefined);
  }
  expect(seen).toEqual({
    'flag on, burst source, host boots a disk copy at its RAM': { kind: 'user', copyRamMb: ASK, named: true },
    'flag on, burst source, older agent': { kind: 'user', copyRamMb: undefined, named: false },
    'flag on, plain source': { kind: 'user', copyRamMb: undefined, named: false },
    'flag off, burst source': { kind: 'user', copyRamMb: undefined, named: false },
  });
});
