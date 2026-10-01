// A sandbox.start completion is recorded by lifecycle ownership, not by whether
// the row's S3 snapshot refs still match the command payload.
//
// The stop upload is asynchronous. A start issued right after a stop carries the
// capture token of that stop and (before this was fenced at enqueue) the refs of
// the PREVIOUS generation; the upload can also land while the start runs. In
// both cases the host resumes its local capture correctly, and the completion
// must land: running + internal_ip. What the host reports it resumed is compared
// with the row's stop epoch and a mismatch is recorded, never used to drop the
// report. Stale completions (a later stop, delete, newer start, other host) are
// still fenced.
//
// The route half pins the enqueue side: /start and /resume only hand refs to the
// host when their upload landed at or after the current stop.

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute, resumedSnapshotIdentity } from './hosts';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let otherHostId = '';
let templateId = '';
let hostAuth: any;
// Unique per box on the shared host (sandboxes_host_vsock_cid_uniq): a random
// pick collided often enough to fail CI.
let cidSeq = 0;

const hostApp = new Hono<{ Variables: { auth: any } }>();
hostApp.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
hostApp.route('/', hostsRoute);

const userApp = new Hono<{ Variables: { auth: any } }>();
userApp.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
userApp.route('/v1/sandboxes', sandboxesRoute);

const olderToken = 'cmd_01KZQFF8GS00000000000000T1';
const currentToken = 'cmd_01KZQFF8GS00000000000000T2';
const olderGeneration = '1786663000123-0123456789abcdef0123456789abcdef';
const newerGeneration = '1786663999123-fedcba9876543210fedcba9876543210';

function refsFor(sandboxId: string, generation: string, captureToken: string) {
  const prefix = `test/vms/${sandboxId}/generations/${generation}`;
  return {
    rootfsManifestKey: `${prefix}/rootfs.manifest`, rootfsSizeBytes: 4096,
    memManifestKey: `${prefix}/memory.manifest`, memSizeBytes: 8192,
    sidecarS3Key: `${prefix}/sidecar.tar`, sidecarSizeBytes: 1024,
    s3Bucket: 'test-snapshot-bucket', descriptorKey: `${prefix}/resume-v2.json`,
    descriptorETag: 'descriptor-etag', generation, captureToken,
  };
}

async function setRefs(sandboxId: string, generation: string, uploadedAt: 'now' | 'before-stop') {
  const refs = refsFor(sandboxId, generation, 'unused');
  await pg!`UPDATE sandboxes SET
    snap_refs_generation = ${generation},
    snap_refs_rootfs_key = ${refs.rootfsManifestKey}, snap_refs_rootfs_size = ${refs.rootfsSizeBytes},
    snap_refs_mem_key = ${refs.memManifestKey}, snap_refs_mem_size = ${refs.memSizeBytes},
    snap_refs_sidecar_key = ${refs.sidecarS3Key}, snap_refs_sidecar_size = ${refs.sidecarSizeBytes},
    snap_refs_bucket = ${refs.s3Bucket}, snap_refs_descriptor_key = ${refs.descriptorKey},
    snap_refs_descriptor_etag = ${refs.descriptorETag},
    snap_refs_uploaded_at = ${uploadedAt === 'now' ? pg!`now()` : pg!`stopped_at - interval '10 minutes'`}
    WHERE id = ${sandboxId}`;
}

/**
 * The A1 shape: stopped (token T2) just now, refs still name generation G1 that
 * was uploaded under T1 ten minutes before this stop. The start command carries
 * exactly what the pre-fix /start put in it: {G1, T2}.
 */
async function seedStaleByTimeStart(o: { withRefsInPayload?: boolean } = {}) {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'starting' });
  await pg!`UPDATE sandboxes SET stopped_at = now(), snap_capture_token = ${currentToken},
    internal_ip = NULL, error_message = NULL WHERE id = ${sandboxId}`;
  await setRefs(sandboxId, olderGeneration, 'before-stop');
  const commandId = await makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.start', status: 'in_progress', maxAttempts: 1,
  });
  const payload = o.withRefsInPayload === false
    ? { sandboxId }
    : { sandboxId, snapRefs: refsFor(sandboxId, olderGeneration, currentToken) };
  await pg!`UPDATE host_commands SET payload = ${pg!.json(payload)},
    picked_at = now(), acked_at = now() WHERE id = ${commandId}`;
  return { sandboxId, commandId };
}

const complete = (asHost: string, body: any) => {
  hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: asHost, scopes: ['host:*'] };
  return hostApp.request(`/${asHost}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};

const running = (sandboxId: string, commandId: string, result?: unknown) => complete(hostId, {
  commandId, status: 'done', ...(result === undefined ? {} : { result }),
  sandboxStateUpdate: { sandboxId, state: 'running', internalIp: '10.42.7.9' },
});

// A staging host agent (the only kind the control plane replays a failed fetch
// for) marks the completion; these cases exercise the fences behind that gate.
const failed = (sandboxId: string, commandId: string, errorMessage: string) => complete(hostId, {
  commandId, status: 'failed', errorMessage, result: { snapshotRestoreStaged: true },
  sandboxStateUpdate: { sandboxId, state: 'failed-start', errorMessage },
});

const row = async (id: string) => (await pg!`
  SELECT state, internal_ip, error_message, stopped_at, deleted_at FROM sandboxes WHERE id = ${id}`)[0] as any;

const commands = async (id: string) => await pg!`
  SELECT id, op, status, attempts FROM host_commands WHERE sandbox_id = ${id} ORDER BY created_at` as any[];

// recordHostEvent is fire-and-forget; give it a bounded moment to land.
async function epochEvents(sandboxId: string, expectAtLeastOne: boolean) {
  const deadline = Date.now() + (expectAtLeastOne ? 3000 : 400);
  let rows: any[] = [];
  while (Date.now() < deadline) {
    rows = await pg!`SELECT severity, context FROM host_events
      WHERE sandbox_id = ${sandboxId} AND kind = 'snapshot_epoch_mismatch'` as any[];
    if (expectAtLeastOne && rows.length) break;
    await Bun.sleep(50);
  }
  return rows;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${orgId} WHERE id = ${templateId}`;
  hostId = await makeHost(pg, { state: 'ready' });
  otherHostId = await makeHost(pg, { state: 'ready' });
  for (const h of [hostId, otherHostId]) {
    await pg`UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`completion-${process.pid}`}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true)
      WHERE id = ${h}`;
  }
});

afterAll(async () => {
  if (!pg) return;
  for (const h of [hostId, otherHostId]) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM host_events WHERE host_id = ${h}`;
  }
  const ids = (await pg`SELECT id FROM sandboxes WHERE org_id = ${orgId}` as any[]).map((r) => r.id);
  for (const id of ids) await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${otherHostId})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${otherHostId})`;
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
                            last_heartbeat = now() WHERE id IN (${hostId}, ${otherHostId})`;
});

describe('sandbox.start completion: lifecycle ownership', () => {
  dbTest('refs stale by time: the running completion of an in-place start is recorded with its address', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    const res = await running(sandboxId, commandId,
      { ok: true, resumedCaptureToken: currentToken, resumedGeneration: '', resumedFrom: 'local' });
    expect(res.status).toBe(200);
    expect((await res.json() as any).duplicate).toBeUndefined();
    expect(await row(sandboxId)).toMatchObject({ state: 'running', internal_ip: '10.42.7.9' });
    expect((await commands(sandboxId))[0].status).toBe('done');
    expect(await epochEvents(sandboxId, false)).toHaveLength(0);
  });

  dbTest('the stop upload landing mid-start does not drop the completion', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await setRefs(sandboxId, newerGeneration, 'now');
    const res = await running(sandboxId, commandId,
      { ok: true, resumedCaptureToken: currentToken, resumedGeneration: '', resumedFrom: 'local' });
    expect(res.status).toBe(200);
    expect(await row(sandboxId)).toMatchObject({ state: 'running', internal_ip: '10.42.7.9' });
    expect(await epochEvents(sandboxId, false)).toHaveLength(0);
  });

  dbTest('a resumed capture from another stop epoch is recorded AND reported, never dropped', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await running(sandboxId, commandId,
      { ok: true, resumedCaptureToken: olderToken, resumedGeneration: olderGeneration, resumedFrom: 'fetched' });
    expect(await row(sandboxId)).toMatchObject({ state: 'running', internal_ip: '10.42.7.9' });
    const events = await epochEvents(sandboxId, true);
    expect(events).toHaveLength(1);
    expect(events[0].severity).toBe('error');
    expect(events[0].context).toMatchObject({
      commandId, reported: olderToken, expected: currentToken,
      generation: olderGeneration, resumedFrom: 'fetched',
    });
  });

  dbTest('a row with no stop epoch (stopped by an older host or control plane) stays silent', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart({ withRefsInPayload: false });
    await pg!`UPDATE sandboxes SET snap_capture_token = NULL WHERE id = ${sandboxId}`;
    await running(sandboxId, commandId, { ok: true, resumedCaptureToken: currentToken, resumedFrom: 'local' });
    expect(await row(sandboxId)).toMatchObject({ state: 'running' });
    expect(await epochEvents(sandboxId, false)).toHaveLength(0);
  });

  dbTest('a malformed resumed identity is ignored: still recorded, no event', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await running(sandboxId, commandId, {
      ok: true, resumedCaptureToken: `cmd_${'X'.repeat(200)}`, resumedGeneration: 'not-a-generation',
      resumedFrom: 'somewhere',
    });
    expect(await row(sandboxId)).toMatchObject({ state: 'running', internal_ip: '10.42.7.9' });
    expect(await epochEvents(sandboxId, false)).toHaveLength(0);
    expect(resumedSnapshotIdentity({ resumedCaptureToken: "cmd_'; DROP" })).toBeNull();
    expect(resumedSnapshotIdentity(['local'])).toBeNull();
    expect(resumedSnapshotIdentity({ resumedCaptureToken: currentToken, resumedFrom: 'legacy' }))
      .toEqual({ captureToken: currentToken, generation: '', from: 'legacy' });
  });

  dbTest('an older host completion without a result is recorded', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await running(sandboxId, commandId);
    expect(await row(sandboxId)).toMatchObject({ state: 'running', internal_ip: '10.42.7.9' });
  });

  dbTest('a start without snapshot refs is recorded by the same ownership rule', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart({ withRefsInPayload: false });
    await running(sandboxId, commandId);
    expect(await row(sandboxId)).toMatchObject({ state: 'running', internal_ip: '10.42.7.9' });
  });
});

describe('sandbox.start completion: stale reports stay fenced', () => {
  dbTest('a later stop: the old start cannot flip the row back to running', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sandboxId}`;
    await running(sandboxId, commandId,
      { ok: true, resumedCaptureToken: olderToken, resumedFrom: 'local' });
    expect(await row(sandboxId)).toMatchObject({ state: 'stopped', internal_ip: null });
    expect(await epochEvents(sandboxId, false)).toHaveLength(0);
  });

  dbTest('a newer start: the superseded command changes nothing, including its failure', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    const newer = await makeHostCommand(pg!, { hostId, sandboxId }, {
      op: 'sandbox.start', status: 'pending', maxAttempts: 1, createdAt: new Date(Date.now() + 1000),
    });
    await running(sandboxId, commandId);
    expect(await row(sandboxId)).toMatchObject({ state: 'starting', internal_ip: null });
    await pg!`UPDATE host_commands SET finished_at = NULL, status = 'in_progress' WHERE id = ${commandId}`;
    await failed(sandboxId, commandId, 'resume sbx: guest readiness timeout');
    expect(await row(sandboxId)).toMatchObject({ state: 'starting', error_message: null });
    expect((await pg!`SELECT status FROM host_commands WHERE id = ${newer}` as any[])[0].status).toBe('pending');
  });

  dbTest('a delete tombstone is never overwritten by a late running report', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart({ withRefsInPayload: false });
    await pg!`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${sandboxId}`;
    await running(sandboxId, commandId);
    expect(await row(sandboxId)).toMatchObject({ state: 'stopping' });
  });

  dbTest('a report from a host the sandbox no longer lives on is ignored', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await pg!`UPDATE sandboxes SET host_id = ${otherHostId} WHERE id = ${sandboxId}`;
    await running(sandboxId, commandId);
    expect(await row(sandboxId)).toMatchObject({ state: 'starting', internal_ip: null });
  });

  dbTest('a completion naming a different sandbox than its command is ignored', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    const { sandboxId: bystander } = await seedStaleByTimeStart();
    await running(bystander, commandId);
    expect(await row(bystander)).toMatchObject({ state: 'starting', internal_ip: null });
    expect(await row(sandboxId)).toMatchObject({ state: 'starting' });
  });
});

// 2026-09-25: the reconciler failed 17 prod starts while each was still in
// flight (platinum#1284). The host finished every one; its running report was
// dropped because the row no longer read 'starting', and the next heartbeat
// reaped the VM it had just booted. A verdict the host disproves loses.
describe('sandbox.start completion: a control-plane verdict the host disproves', () => {
  /** The reconciler's stuck-start write, landing after the start was issued. */
  const reconcilerFails = async (sandboxId: string) => {
    await Bun.sleep(5);
    await pg!`UPDATE sandboxes SET state = 'failed-start',
      error_message = COALESCE(error_message, 'reconcile: stuck starting, guest dead'), stopped_at = NOW()
      WHERE id = ${sandboxId} AND state IN ('starting','resuming')`;
  };

  dbTest('a failed-start stamped while the start ran is overturned by the host\'s running report', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await reconcilerFails(sandboxId);
    const res = await running(sandboxId, commandId);
    expect(res.status).toBe(200);
    expect(await row(sandboxId)).toMatchObject({ state: 'running', internal_ip: '10.42.7.9', error_message: null });
  });

  dbTest('a failed-start from before this start was issued is not overturned by it', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await pg!`UPDATE sandboxes SET state = 'failed-start', error_message = 'an older failure',
      stopped_at = (SELECT created_at FROM host_commands WHERE id = ${commandId}) - INTERVAL '1 minute'
      WHERE id = ${sandboxId}`;
    await running(sandboxId, commandId);
    expect(await row(sandboxId)).toMatchObject({ state: 'failed-start', error_message: 'an older failure' });
  });

  dbTest('the host reporting the start failed leaves the verdict standing', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await reconcilerFails(sandboxId);
    await failed(sandboxId, commandId, 'resume sbx: guest readiness timeout');
    expect((await row(sandboxId)).state).toBe('failed-start');
  });
});

describe('sandbox.start failure: the owned failure always lands', () => {
  dbTest('a declined retry (generation moved) still records failed-start and keeps stopped_at', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    // Make the payload retry-eligible first (fresh refs naming G1 under T2) …
    await setRefs(sandboxId, olderGeneration, 'now');
    const before = await row(sandboxId);
    // … then the upload of this stop lands while the fetch was failing.
    await setRefs(sandboxId, newerGeneration, 'now');
    const res = await failed(sandboxId, commandId, 'snap fetch before start: sidecar GET: connection reset');
    expect((await res.json() as any).retry).toBeUndefined();
    const after = await row(sandboxId);
    expect(after.state).toBe('failed-start');
    expect(after.error_message).toContain('snap fetch before start');
    expect(after.stopped_at.getTime()).toBe(before.stopped_at.getTime());
    const cmds = await commands(sandboxId);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ id: commandId, status: 'failed' });
  });

  dbTest('refs older than the current stop are never re-fetched by a retry', async () => {
    // A command dispatched with pre-stop refs (an older control plane did so).
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    const res = await failed(sandboxId, commandId, 'snap fetch before start: sidecar GET: connection reset');
    expect((await res.json() as any).retry).toBeUndefined();
    expect((await row(sandboxId)).state).toBe('failed-start');
    expect(await commands(sandboxId)).toHaveLength(1);
  });

  dbTest('a permanent fetch failure is terminal on the first report', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await setRefs(sandboxId, olderGeneration, 'now');
    const res = await failed(sandboxId, commandId,
      'snap fetch before start: resume descriptor GET: The specified key does not exist. (NoSuchKey)');
    expect((await res.json() as any).retry).toBeUndefined();
    expect((await row(sandboxId)).state).toBe('failed-start');
    const cmds = await commands(sandboxId);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ id: commandId, status: 'failed', attempts: 1 });
  });

  dbTest('a failure from a start that no longer owns the row does not mark it failed-start', async () => {
    const { sandboxId, commandId } = await seedStaleByTimeStart();
    await pg!`UPDATE sandboxes SET state = 'running', internal_ip = '10.42.7.10' WHERE id = ${sandboxId}`;
    await failed(sandboxId, commandId, 'resume sbx: guest readiness timeout');
    expect(await row(sandboxId)).toMatchObject({ state: 'running', internal_ip: '10.42.7.10' });
  });
});

describe('/start and /resume only dispatch refs that describe the current stop', () => {
  // Distinct addresses: a row left 'starting' by an earlier case with the same
  // address reads as a guest-IP conflict and sends /start down the relocation arm.
  let nextIp = 10;
  async function stoppedWithRefs(uploaded: 'now' | 'before-stop') {
    const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'stopped' });
    await pg!`UPDATE sandboxes SET state = 'stopped', cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      internal_ip = ${`10.42.9.${nextIp++}`}, error_message = NULL,
      vsock_cid = ${710_000 + ++cidSeq},
      stopped_at = now() - interval '1 minute', snap_capture_token = ${currentToken}
      WHERE id = ${sandboxId}`;
    await setRefs(sandboxId, olderGeneration, uploaded);
    return sandboxId;
  }
  const startPayload = async (sandboxId: string) =>
    ((await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.start'`) as any[])
      .map((r) => r.payload);

  for (const route of ['start', 'resume'] as const) {
    dbTest(`/${route}: refs uploaded before the current stop are withheld`, async () => {
      const sandboxId = await stoppedWithRefs('before-stop');
      const res = await userApp.request(`/v1/sandboxes/${sandboxId}/${route}`, { method: 'POST' });
      expect(res.status, await res.clone().text()).toBe(200);
      const payloads = await startPayload(sandboxId);
      expect(payloads).toHaveLength(1);
      expect(payloads[0].sandboxId).toBe(sandboxId);
      expect(payloads[0].snapRefs).toBeUndefined();
    });

    dbTest(`/${route}: fresh refs are dispatched with the current stop epoch`, async () => {
      const sandboxId = await stoppedWithRefs('now');
      const res = await userApp.request(`/v1/sandboxes/${sandboxId}/${route}`, { method: 'POST' });
      expect(res.status, await res.clone().text()).toBe(200);
      const payloads = await startPayload(sandboxId);
      expect(payloads).toHaveLength(1);
      expect(payloads[0].snapRefs).toMatchObject({ generation: olderGeneration, captureToken: currentToken });
    });

    // A reconciler converge of a start that never ran restamps stopped_at=NOW().
    // Refs published under the current stop epoch still describe it.
    dbTest(`/${route}: refs bound to the current stop epoch survive a stopped_at restamp`, async () => {
      const sandboxId = await stoppedWithRefs('now');
      await pg!`UPDATE sandboxes SET snap_refs_capture_token = ${currentToken},
        stopped_at = now() + interval '1 minute' WHERE id = ${sandboxId}`;
      const res = await userApp.request(`/v1/sandboxes/${sandboxId}/${route}`, { method: 'POST' });
      expect(res.status, await res.clone().text()).toBe(200);
      const payloads = await startPayload(sandboxId);
      expect(payloads).toHaveLength(1);
      expect(payloads[0].snapRefs).toMatchObject({ generation: olderGeneration, captureToken: currentToken });
    });

    dbTest(`/${route}: a restamp with no recorded refs epoch falls back to time and withholds`, async () => {
      const sandboxId = await stoppedWithRefs('now');
      await pg!`UPDATE sandboxes SET snap_refs_capture_token = NULL,
        stopped_at = now() + interval '1 minute' WHERE id = ${sandboxId}`;
      const res = await userApp.request(`/v1/sandboxes/${sandboxId}/${route}`, { method: 'POST' });
      expect(res.status, await res.clone().text()).toBe(200);
      const payloads = await startPayload(sandboxId);
      expect(payloads).toHaveLength(1);
      expect(payloads[0].snapRefs).toBeUndefined();
    });

    dbTest(`/${route}: an older refs epoch with an upload after the stop is still fresh by time`, async () => {
      const sandboxId = await stoppedWithRefs('now');
      await pg!`UPDATE sandboxes SET snap_refs_capture_token = ${olderToken} WHERE id = ${sandboxId}`;
      const res = await userApp.request(`/v1/sandboxes/${sandboxId}/${route}`, { method: 'POST' });
      expect(res.status, await res.clone().text()).toBe(200);
      const payloads = await startPayload(sandboxId);
      expect(payloads).toHaveLength(1);
      expect(payloads[0].snapRefs).toMatchObject({ captureToken: currentToken });
    });

    dbTest(`/${route}: an older refs epoch uploaded before the stop is withheld`, async () => {
      const sandboxId = await stoppedWithRefs('before-stop');
      await pg!`UPDATE sandboxes SET snap_refs_capture_token = ${olderToken} WHERE id = ${sandboxId}`;
      const res = await userApp.request(`/v1/sandboxes/${sandboxId}/${route}`, { method: 'POST' });
      expect(res.status, await res.clone().text()).toBe(200);
      const payloads = await startPayload(sandboxId);
      expect(payloads).toHaveLength(1);
      expect(payloads[0].snapRefs).toBeUndefined();
    });

    dbTest(`/${route}: once the guest ran on the current epoch, a restamp withholds the refs`, async () => {
      const sandboxId = await stoppedWithRefs('now');
      await pg!`UPDATE sandboxes SET snap_refs_capture_token = ${'ran:' + currentToken},
        stopped_at = now() + interval '1 minute' WHERE id = ${sandboxId}`;
      const res = await userApp.request(`/v1/sandboxes/${sandboxId}/${route}`, { method: 'POST' });
      expect(res.status, await res.clone().text()).toBe(200);
      const payloads = await startPayload(sandboxId);
      expect(payloads).toHaveLength(1);
      expect(payloads[0].snapRefs).toBeUndefined();
    });
  }
});

// The refs epoch through the real write paths: stop completion, snap-refs POST,
// start completion, synthetic death, then the next /start.
describe('the refs stop epoch follows the real lifecycle writes', () => {
  let seq = 0;
  const token = () => `cmd_01KZQFF8GS${process.pid.toString().padStart(10, '0')}E${(seq++).toString().padStart(5, '0')}`;

  let nextIp = 10;
  async function stoppedAndPublished() {
    const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'stopping' });
    await pg!`UPDATE sandboxes SET cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      internal_ip = ${`10.42.8.${nextIp++}`}, error_message = NULL,
      vsock_cid = ${720_000 + ++cidSeq}, started_at = now() - interval '1 hour'
      WHERE id = ${sandboxId}`;
    const stop = token();
    await stopWith(sandboxId, stop);
    const published = await publish(sandboxId, olderGeneration, stop);
    expect(published.status, await published.clone().text()).toBe(200);
    return { sandboxId, stop };
  }
  async function stopWith(sandboxId: string, stop: string) {
    await makeHostCommand(pg!, { hostId, sandboxId }, { id: stop, op: 'sandbox.stop', status: 'in_progress' });
    const res = await complete(hostId, {
      commandId: stop, status: 'done', result: { ok: true },
      sandboxStateUpdate: { sandboxId, state: 'stopped', snapCaptureToken: stop },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  }
  const publish = (sandboxId: string, generation: string, captureToken?: string) => {
    hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
    const body: any = refsFor(sandboxId, generation, captureToken ?? '');
    // An older host: no capture token, so a legacy (descriptor-less) publish.
    if (!captureToken) for (const k of ['captureToken', 'descriptorKey', 'descriptorETag', 'generation']) delete body[k];
    return hostApp.request(`/${hostId}/sandboxes/${sandboxId}/snap-refs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  };
  const epoch = async (id: string) => (await pg!`
    SELECT snap_capture_token, snap_refs_capture_token, snap_refs_uploaded_at, stopped_at
      FROM sandboxes WHERE id = ${id}`)[0] as any;
  const startNow = async (sandboxId: string) => {
    const res = await userApp.request(`/v1/sandboxes/${sandboxId}/start`, { method: 'POST' });
    expect(res.status, await res.clone().text()).toBe(200);
    const [cmd] = await pg!`SELECT id, payload FROM host_commands
      WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.start' AND finished_at IS NULL
      ORDER BY created_at DESC LIMIT 1` as any[];
    return cmd as { id: string; payload: any };
  };
  // A running report that keeps the row's own address, so no other test's
  // running row makes this one look like a guest-IP conflict.
  const ranOnHost = async (sandboxId: string, commandId: string) => {
    await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${commandId}`;
    const [{ internal_ip }] = await pg!`SELECT internal_ip FROM sandboxes WHERE id = ${sandboxId}` as any[];
    const res = await complete(hostId, {
      commandId, status: 'done',
      sandboxStateUpdate: { sandboxId, state: 'running', internalIp: internal_ip },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await row(sandboxId)).state).toBe('running');
  };
  const finishCommand = (id: string) =>
    pg!`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE id = ${id}`;

  dbTest('F1: a start the reconciler converged without running keeps its refs for the next start', async () => {
    const { sandboxId, stop } = await stoppedAndPublished();
    expect((await epoch(sandboxId)).snap_refs_capture_token).toBe(stop);
    const first = await startNow(sandboxId);
    expect(first.payload.snapRefs).toMatchObject({ captureToken: stop });
    // reconciler.ts stuck-start converge: the box never ran.
    await Bun.sleep(5);
    await pg!`UPDATE sandboxes SET state = 'stopped', stopped_at = NOW()
      WHERE id = ${sandboxId} AND state IN ('starting','resuming')`;
    await finishCommand(first.id);
    const e = await epoch(sandboxId);
    expect(e.snap_refs_uploaded_at.getTime()).toBeLessThan(e.stopped_at.getTime());
    const second = await startNow(sandboxId);
    expect(second.payload.snapRefs).toMatchObject({ generation: olderGeneration, captureToken: stop });
  });

  dbTest('a guest that ran and died is not resumed from the pre-run refs; a late republish does not re-bind', async () => {
    const { sandboxId, stop } = await stoppedAndPublished();
    const first = await startNow(sandboxId);
    await ranOnHost(sandboxId, first.id);
    expect((await epoch(sandboxId)).snap_refs_capture_token).toBe(`ran:${stop}`);
    // The same stop's upload lands again while the guest runs: refs update, epoch stays consumed.
    expect((await publish(sandboxId, newerGeneration, stop)).status).toBe(200);
    expect((await epoch(sandboxId)).snap_refs_capture_token).toBe(`ran:${stop}`);
    // CH dies: synthetic death restamps stopped_at.
    await Bun.sleep(5);
    const died = await complete(hostId, {
      commandId: `synthetic-death-${sandboxId}`, status: 'failed', errorMessage: 'host-agent: CH process exited',
      sandboxStateUpdate: { sandboxId, state: 'failed-start', errorMessage: 'host-agent: CH process exited' },
    });
    expect(died.status, await died.clone().text()).toBe(200);
    expect((await row(sandboxId)).state).toBe('failed-start');
    const second = await startNow(sandboxId);
    expect(second.payload.snapRefs).toBeUndefined();
  });

  dbTest('cleared then republished refs re-bind the epoch; an untokened publish leaves it unknown', async () => {
    const { sandboxId, stop } = await stoppedAndPublished();
    hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
    const cleared = await hostApp.request(`/${hostId}/sandboxes/${sandboxId}/snap-refs`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cleared: true, captureToken: stop }),
    });
    expect(cleared.status, await cleared.clone().text()).toBe(200);
    expect((await epoch(sandboxId)).snap_refs_capture_token).toBeNull();
    expect((await publish(sandboxId, newerGeneration, stop)).status).toBe(200);
    expect((await epoch(sandboxId)).snap_refs_capture_token).toBe(stop);
    expect((await publish(sandboxId, newerGeneration)).status).toBe(200);
    expect((await epoch(sandboxId)).snap_refs_capture_token).toBeNull();
  });

  dbTest('an upload for the previous stop landing after a new stop is refused and never counts as fresh', async () => {
    const { sandboxId, stop: first } = await stoppedAndPublished();
    // Start, run, and stop again: the new capture is current, its upload is still in flight.
    const start = await startNow(sandboxId);
    await ranOnHost(sandboxId, start.id);
    await pg!`UPDATE sandboxes SET state = 'stopping' WHERE id = ${sandboxId}`;
    await Bun.sleep(5);
    const second = token();
    await stopWith(sandboxId, second);
    // The previous stop's uploader finishes now.
    expect((await publish(sandboxId, newerGeneration, first)).status).toBe(409);
    const e = await epoch(sandboxId);
    expect(e.snap_capture_token).toBe(second);
    expect(e.snap_refs_capture_token).not.toBe(second);
    const next = await startNow(sandboxId);
    expect(next.payload.snapRefs).toBeUndefined();
    // The current stop's upload binds and dispatches.
    await finishCommand(next.id);
    await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sandboxId}`;
    expect((await publish(sandboxId, newerGeneration, second)).status).toBe(200);
    expect((await epoch(sandboxId)).snap_refs_capture_token).toBe(second);
    const last = await startNow(sandboxId);
    expect(last.payload.snapRefs).toMatchObject({ generation: newerGeneration, captureToken: second });
  });
});

describe('quarantined snapshot state is visible to operators', () => {
  dbTest('cause snapshot-state-quarantined records its own kind at error severity', async () => {
    const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'stopped' });
    hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
    const detail = '4096 bytes in .stop-snap-broken-1789584515900856543: unreadable or invalid restore journal';
    const res = await hostApp.request(`/${hostId}/sandboxes/${sandboxId}/prefault-ram-discarded`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cause: 'snapshot-state-quarantined', detail }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, recorded: true });
    const deadline = Date.now() + 3000;
    let rows: any[] = [];
    while (Date.now() < deadline) {
      rows = await pg!`SELECT kind, severity, message, context FROM host_events
        WHERE sandbox_id = ${sandboxId}` as any[];
      if (rows.length) break;
      await Bun.sleep(50);
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'snapshot_state_quarantined', severity: 'error' });
    expect(rows[0].message).toContain(detail);
    expect(rows[0].context).toMatchObject({ cause: 'snapshot-state-quarantined', detail });
  });
});
