// Warm capture per org (config.ts snapshotWarmCaptureEnabled; host-agent snapshot_warm.go). A user snapshot's
// sandbox.snapshot says whether the host captures its warm image (warmCapture), and every create from the snapshot
// (from-snapshot, clone, fork) says whether the host may restore it (warmRestore). Both answers are the SNAPSHOT's
// org's: its snapshotWarmCapture override (true/false), else flags.snapshot_warm_capture. An org without the opt-in
// says no on every command, so an agent that follows the commands never builds or uses warm/ for it, whatever the flag.
//
// Real Postgres, the real routes. The host is a stand-in on the command queue: it finishes a sandbox.snapshot the
// moment it is queued.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeCreditAccount } from '../test/factories';
import { cfgJson, K, loadConfig, setConfig, __setConfigValueForTest } from '../config';
import { init as initSnapshotSig } from '../snapshotSig';
import { sandboxesRoute } from './sandboxes';

const pg: ReturnType<typeof postgres> | null = DB_READY ? intPg() : null;
// ON: the org's override true; OFF: its override false; NONE: no override (the flag decides).
const ORGS = { ON: '', OFF: '', NONE: '' };
type Who = keyof typeof ORGS;
let TPL = '', HOST = '';
let cid = 0;
const ASK = 2048, BURST = 8192;

let AUTH: Record<string, unknown> = {};
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', AUTH); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
const as = (who: Who) => { AUTH = { role: 'user', orgId: ORGS[who], orgRole: 'owner', apiKeyId: null, userId: null }; };
const asOperator = (of: Who) => { AUTH = { role: 'admin', orgId: ORGS[of], orgRole: 'owner', apiKeyId: null, userId: null }; };
const post = (path: string, body: unknown) => app.request(`/v1/sandboxes${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

async function setOverrides(entries: Record<string, Record<string, unknown> | null>): Promise<void> {
  await loadConfig();
  const current = { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}) };
  for (const [org, entry] of Object.entries(entries)) {
    if (entry === null) delete current[org]; else current[org] = entry;
  }
  await setConfig(K.ORG_OVERRIDES, current, 'sandboxes.snapshotWarmCaptureOrg.int.test');
}

async function readyHost() {
  await pg!`UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`warm-org-${process.pid}`}, region = 'test-dc', secret_policy_v = 0,
      proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true, 'cpuBurstV', 1,
        'durableSnapshotsV', 1, 'diskCloneRamV', 1,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${HOST}`;
}

// A running source of `who`'s org: a plain guest of ASK, or a burst RAM one (BURST for an ask of ASK).
async function source(who: Who, burst = false): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORGS[who], templateId: TPL, hostId: HOST }, { state: 'running' });
  await pg!`UPDATE sandboxes SET ram_mb = ${ASK}, burst_ram_mb = ${burst ? BURST : null}, internal_ip = ${'10.45.9.' + (10 + (cid % 200))},
                   vsock_cid = ${960_000 + cid++}, region = 'test-dc' WHERE id = ${id}`;
  return id;
}

async function userSnapshot(sandboxId: string): Promise<string> {
  const id = `snap_wco_${sandboxId.slice(-10)}_${cid++}`;
  await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, durable, host_id, created_at)
            VALUES (${id}, ${sandboxId}, ${`local://${sandboxId}/${id}`}, 'unsigned-v1', 1, 1, 'user', false, ${HOST}, now())`;
  return id;
}

/** The host's half of a snapshot: finish the source's sandbox.snapshot the moment it is queued. */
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

/** POST /:id/snapshot of a source of `who`'s org: its sandbox.snapshot's payload. */
async function snapshotPayload(who: Who, burst = false): Promise<Record<string, unknown>> {
  await readyHost();
  const src = await source(who, burst);
  as(who);
  const done = finishSnapshot(src);
  let res: Response;
  try { res = await post(`/${src}/snapshot`, {}); } finally { await done(); }
  expect(res.status, `${who}: ${await res.clone().text()}`).toBeLessThan(300);
  const [cmd] = await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${src} AND op = 'sandbox.snapshot'`;
  return cmd.payload ?? {};
}

/** A copy of a source of `snapOf`'s org by `route`: its sandbox.clone's payload. */
async function clonePayload(route: 'from-snapshot' | 'clone' | 'fork', snapOf: Who, caller: () => void = () => as(snapOf)) {
  await readyHost();
  const src = await source(snapOf);
  caller();
  let res: Response;
  if (route === 'fork') {
    const done = finishSnapshot(src);
    try { res = await post(`/${src}/fork`, {}); } finally { await done(); }
  } else {
    const snap = await userSnapshot(src);
    res = route === 'clone' ? await post(`/${src}/clone`, { snapshot_id: snap }) : await post('/from-snapshot', { snapshot_id: snap });
  }
  const body = await res.json() as any;
  expect(res.status, `${route} of ${snapOf}'s snapshot: ${JSON.stringify(body)}`).toBeLessThan(300);
  const [cmd] = await pg!`SELECT op, payload FROM host_commands WHERE sandbox_id = ${body.id}`;
  expect(cmd.op).toBe('sandbox.clone');
  return cmd.payload ?? {};
}

const BIG = { maxTotalRamMb: 10_000_000, maxTotalCpu: 10_000, maxTotalDiskGb: 100_000 };

beforeAll(async () => {
  if (!DB_READY) return;
  initSnapshotSig();
  for (const who of Object.keys(ORGS) as Who[]) {
    ORGS[who] = await makeOrg(pg!);
    await makeCreditAccount(pg!, ORGS[who], 500_000_000);
  }
  TPL = await makeTemplate(pg!);
  HOST = await makeHost(pg!, { state: 'ready' });
  await setOverrides({
    [ORGS.ON]: { ...BIG, snapshotWarmCapture: true },
    [ORGS.OFF]: { ...BIG, snapshotWarmCapture: false },
    [ORGS.NONE]: { ...BIG },
  });
});

afterAll(async () => {
  __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, undefined);
  if (!pg) return;
  await setOverrides({ [ORGS.ON]: null, [ORGS.OFF]: null, [ORGS.NONE]: null }).catch(() => {});
  const ids = ((await pg`SELECT id FROM sandboxes WHERE org_id = ANY(${Object.values(ORGS)}::text[])`) as any[]).map((r) => r.id);
  if (ids.length) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${ids}::text[])`;
    await pg`DELETE FROM snapshots WHERE sandbox_id = ANY(${ids}::text[])`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids}::text[])`;
  }
});

async function withFlag<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
  __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, on);
  try { return await fn(); } finally { __setConfigValueForTest(K.SNAPSHOT_WARM_CAPTURE, undefined); }
}

dbTest('a user snapshot\'s command says whether it is warm-captured: its org\'s override, else the flag', async () => {
  const seen: Record<string, unknown> = {};
  for (const flag of [false, true]) {
    for (const who of ['ON', 'OFF', 'NONE'] as const) {
      seen[`flag ${flag ? 'on' : 'off'}, org ${who}`] = await withFlag(flag, async () => (await snapshotPayload(who)).warmCapture);
    }
  }
  expect(seen).toEqual({
    'flag off, org ON': true, 'flag off, org OFF': false, 'flag off, org NONE': false,
    'flag on, org ON': true, 'flag on, org OFF': false, 'flag on, org NONE': true,
  });
});

// copyRamMb: the RAM a capture of a burst RAM source boots at. Named for an org with it on, and while the flag is on
// for every org, since an agent that predates warmCapture captures by the flag alone.
dbTest('a burst RAM source names its copies\' RAM for an org with it on, and while the flag is on', async () => {
  const seen: Record<string, unknown> = {};
  for (const [label, who, flag] of [['ON, flag off', 'ON', false], ['NONE, flag off', 'NONE', false], ['OFF, flag on', 'OFF', true]] as const) {
    const p = await withFlag(flag, () => snapshotPayload(who, true));
    seen[label] = { warmCapture: p.warmCapture, copyRamMb: p.copyRamMb };
  }
  expect(seen).toEqual({
    'ON, flag off': { warmCapture: true, copyRamMb: ASK },
    'NONE, flag off': { warmCapture: false, copyRamMb: undefined },
    'OFF, flag on': { warmCapture: false, copyRamMb: ASK },
  });
});

// A fork's own snapshot is never warm-captured (no user snapshot): its copy says no, whatever the org and the flag.
dbTest('a fork\'s copy never asks for a warm restore', async () => {
  const seen: Record<string, unknown> = {};
  for (const flag of [false, true]) {
    for (const who of ['ON', 'NONE'] as const) {
      seen[`flag ${flag ? 'on' : 'off'}, org ${who}`] = await withFlag(flag, async () => (await clonePayload('fork', who)).warmRestore);
    }
  }
  expect(seen).toEqual({ 'flag off, org ON': false, 'flag off, org NONE': false, 'flag on, org ON': false, 'flag on, org NONE': false });
});

for (const route of ['from-snapshot', 'clone'] as const) {
  dbTest(`a ${route}'s command says whether it may restore warm: its snapshot's org's override, else the flag`, async () => {
    const seen: Record<string, unknown> = {};
    for (const flag of [false, true]) {
      for (const who of ['ON', 'OFF', 'NONE'] as const) {
        seen[`flag ${flag ? 'on' : 'off'}, org ${who}`] = await withFlag(flag, async () => (await clonePayload(route, who)).warmRestore);
      }
    }
    expect(seen).toEqual({
      'flag off, org ON': true, 'flag off, org OFF': false, 'flag off, org NONE': false,
      'flag on, org ON': true, 'flag on, org OFF': false, 'flag on, org NONE': true,
    });
  });
}

dbTest('an operator\'s create from another org\'s snapshot follows the snapshot\'s org, not the operator\'s', async () => {
  const seen = await withFlag(false, async () => ({
    'operator of ON, snapshot of NONE': (await clonePayload('from-snapshot', 'NONE', () => asOperator('ON'))).warmRestore,
    'operator of NONE, snapshot of ON': (await clonePayload('from-snapshot', 'ON', () => asOperator('NONE'))).warmRestore,
  }));
  expect(seen).toEqual({ 'operator of ON, snapshot of NONE': false, 'operator of NONE, snapshot of ON': true });
});
