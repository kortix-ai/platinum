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

const failed = (sandboxId: string, commandId: string, errorMessage: string) => complete(hostId, {
  commandId, status: 'failed', errorMessage,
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
  async function stoppedWithRefs(uploaded: 'now' | 'before-stop') {
    const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'stopped' });
    await pg!`UPDATE sandboxes SET state = 'stopped', cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      internal_ip = ${`10.42.9.${Math.floor(Math.random() * 200) + 10}`}, error_message = NULL,
      vsock_cid = ${710_000 + Math.floor(Math.random() * 10_000)},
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
  }
});
