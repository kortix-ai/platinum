import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeHostCommand, makeSandbox, cleanupOrg } from '../test/factories';
import { restoreLostStopSnap } from '../reconciler';
import { hostsRoute, retryableSnapshotStartRefs } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let currentAuth: any;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);

// A staging host agent marks a failed start's completion snapshotRestoreStaged;
// `legacyHost` sends the completion an agent that predates staging sends.
const complete = (sandboxId: string, commandId: string, errorMessage?: string, status: 'done' | 'failed' = 'failed',
  legacyHost = false) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
  return app.request(`/${hostId}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      commandId, status, errorMessage,
      ...(status === 'failed' && !legacyHost ? { result: { snapshotRestoreStaged: true } } : {}),
      sandboxStateUpdate: {
        sandboxId, state: status === 'done' ? 'running' : 'failed-start',
        ...(errorMessage ? { errorMessage } : {}),
      },
    }),
  });
};

const staged = { snapshotRestoreStaged: true };
const generation = '1786663000123-0123456789abcdef0123456789abcdef';
const captureToken = 'cmd_capture_current';

function refsFor(sandboxId: string, gen = generation, token = captureToken) {
  const prefix = `test/vms/${sandboxId}/generations/${gen}`;
  return {
    rootfsManifestKey: `${prefix}/rootfs.manifest`, rootfsSizeBytes: 4096,
    memManifestKey: `${prefix}/memory.manifest`, memSizeBytes: 8192,
    sidecarS3Key: `${prefix}/sidecar.tar`, sidecarSizeBytes: 1024,
    s3Bucket: 'test-snapshot-bucket', descriptorKey: `${prefix}/resume-v2.json`,
    descriptorETag: 'descriptor-etag', generation: gen, captureToken: token,
  };
}

async function seedStart() {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'starting' });
  const refs = refsFor(sandboxId);
  await pg!`UPDATE sandboxes SET
    stopped_at = now() - interval '1 minute',
    snap_refs_uploaded_at = now(),
    snap_capture_token = ${captureToken}, snap_refs_generation = ${generation},
    snap_refs_rootfs_key = ${refs.rootfsManifestKey}, snap_refs_rootfs_size = ${refs.rootfsSizeBytes},
    snap_refs_mem_key = ${refs.memManifestKey}, snap_refs_mem_size = ${refs.memSizeBytes},
    snap_refs_sidecar_key = ${refs.sidecarS3Key}, snap_refs_sidecar_size = ${refs.sidecarSizeBytes},
    snap_refs_bucket = ${refs.s3Bucket}, snap_refs_descriptor_key = ${refs.descriptorKey},
    snap_refs_descriptor_etag = ${refs.descriptorETag},
    backup_s3_key = 'test/backups/old.tar.zst', backup_interval_min = 60,
    last_backup_at = now() - interval '5 minutes'
    WHERE id = ${sandboxId}`;
  const commandId = await makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.start', status: 'in_progress', maxAttempts: 1,
  });
  await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId, snapRefs: refs })},
    picked_at = now(), acked_at = now() WHERE id = ${commandId}`;
  return { sandboxId, commandId, refs };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${orgId} WHERE id = ${templateId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
});

dbTest('latest immutable snapshot fetch gets one exact retry without exposing failed-start', async () => {
  const { sandboxId, commandId, refs } = await seedStart();
  const errorMessage = 'snap fetch before start: sidecar GET: connection reset';
  const response = await complete(sandboxId, commandId, errorMessage);
  expect(await response.json()).toMatchObject({ retry: true, attempts: 1 });

  const [retry] = await pg!`SELECT id, status, attempts, max_attempts, payload
    FROM host_commands WHERE sandbox_id = ${sandboxId}` as any[];
  expect(retry.id).not.toBe(commandId);
  expect(retry.status).toBe('pending');
  expect(retry.attempts).toBe(1);
  expect(retry.payload.snapRefs).toEqual(refs);
  const [sandbox] = await pg!`SELECT state, error_message FROM sandboxes WHERE id = ${sandboxId}` as any[];
  expect(sandbox.state).toBe('starting');
  expect(sandbox.error_message).toBeNull();

  // The second identical failure spends the dedicated one-retry budget.
  const exhausted = await complete(sandboxId, retry.id, errorMessage);
  expect((await exhausted.json() as any).retry).toBeUndefined();
  const [terminal] = await pg!`SELECT status, attempts FROM host_commands WHERE sandbox_id = ${sandboxId}` as any[];
  expect(terminal.status).toBe('failed');
  expect(terminal.attempts).toBe(2);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}` as any[])[0].state).toBe('failed-start');
});

// A reconciler converge restamps stopped_at past the upload without the guest
// ever running. Refs bound to the current stop epoch still describe it, so the
// retry proceeds; refs with no recorded epoch fall back to time and decline.
dbTest('a restamped stopped_at keeps the retry when the refs are bound to the current stop epoch', async () => {
  for (const bound of [true, false]) {
    const { sandboxId, commandId } = await seedStart();
    await pg!`UPDATE sandboxes SET stopped_at = now() + interval '1 minute',
      snap_refs_capture_token = ${bound ? captureToken : null} WHERE id = ${sandboxId}`;
    const response = await complete(sandboxId, commandId, 'snap fetch before start: sidecar GET: connection reset');
    const json = await response.json() as any;
    if (bound) expect(json).toMatchObject({ retry: true, attempts: 1 });
    else expect(json.retry).toBeUndefined();
    await pg!`DELETE FROM host_commands WHERE sandbox_id = ${sandboxId}`;
    await pg!`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  }
});

dbTest('retry transaction and backup reconciler never expose an intermediate failed-start', async () => {
  const { sandboxId, commandId } = await seedStart();
  const errorMessage = 'recover interrupted stop snapshot restore: transient fsync error';
  const [response] = await Promise.all([
    complete(sandboxId, commandId, errorMessage),
    restoreLostStopSnap(),
  ]);
  expect(await response.json()).toMatchObject({ retry: true, attempts: 1 });
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}` as any[])[0].state).toBe('starting');
  const backups = await pg!`SELECT id FROM host_commands
    WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.restore_from_backup'`;
  expect(backups).toHaveLength(0);
});

// A changed capture declines the RETRY only: the start still owns the lifecycle,
// so its failure is recorded (failed-start) rather than leaving the row parked
// in 'starting' for the stuck-start reaper. A running row or a tombstone means
// someone else owns the lifecycle, and nothing is applied.
dbTest('newer capture declines the retry; running state and tombstone fence the state update too', async () => {
  for (const mutation of ['newer capture', 'running', 'deleted'] as const) {
    const { sandboxId, commandId } = await seedStart();
    if (mutation === 'newer capture') {
      await pg!`UPDATE sandboxes SET snap_capture_token = 'cmd_newer_capture' WHERE id = ${sandboxId}`;
    } else if (mutation === 'running') {
      await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${sandboxId}`;
    } else {
      await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${sandboxId}`;
    }
    const response = await complete(sandboxId, commandId, 'snap fetch before start: sidecar GET: connection reset');
    expect((await response.json() as any).retry).toBeUndefined();
    const [sandbox] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${sandboxId}` as any[];
    expect(sandbox.state).toBe(
      mutation === 'running' ? 'running' : mutation === 'newer capture' ? 'failed-start' : 'starting');
    if (mutation === 'deleted') expect(sandbox.deleted_at).not.toBeNull();
    await pg!`DELETE FROM host_commands WHERE sandbox_id = ${sandboxId}`;
    await pg!`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  }
});

dbTest('old retry completion cannot overwrite a newer capture and start', async () => {
  const { sandboxId, commandId } = await seedStart();
  const errorMessage = 'snap fetch before start: sidecar GET: connection reset';
  expect(await (await complete(sandboxId, commandId, errorMessage)).json()).toMatchObject({ retry: true });
  const [oldRetry] = await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${sandboxId}` as any[];

  const newerGeneration = '1786663001123-ffffffffffffffffffffffffffffffff';
  const newerCapture = 'cmd_capture_newer';
  const newerRefs = refsFor(sandboxId, newerGeneration, newerCapture);
  await pg!`UPDATE sandboxes SET state = 'starting', snap_capture_token = ${newerCapture},
    snap_refs_generation = ${newerGeneration}, snap_refs_rootfs_key = ${newerRefs.rootfsManifestKey},
    snap_refs_rootfs_size = ${newerRefs.rootfsSizeBytes}, snap_refs_mem_key = ${newerRefs.memManifestKey},
    snap_refs_mem_size = ${newerRefs.memSizeBytes}, snap_refs_sidecar_key = ${newerRefs.sidecarS3Key},
    snap_refs_sidecar_size = ${newerRefs.sidecarSizeBytes}, snap_refs_bucket = ${newerRefs.s3Bucket},
    snap_refs_descriptor_key = ${newerRefs.descriptorKey}, snap_refs_descriptor_etag = ${newerRefs.descriptorETag},
    snap_refs_uploaded_at = now() WHERE id = ${sandboxId}`;
  const newerCommand = await makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.start', status: 'pending', maxAttempts: 1,
  });
  await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId, snapRefs: newerRefs })}
    WHERE id = ${newerCommand}`;

  const stale = await complete(sandboxId, oldRetry.id, errorMessage);
  expect((await stale.json() as any).retry).toBeUndefined();
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}` as any[])[0].state).toBe('starting');
  expect((await pg!`SELECT status FROM host_commands WHERE id = ${newerCommand}` as any[])[0].status).toBe('pending');
  await restoreLostStopSnap();
  expect(await pg!`SELECT id FROM host_commands
    WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.restore_from_backup'`).toHaveLength(0);
});

dbTest('mixed failed and successful completions serialize without deadlock', async () => {
  const { sandboxId, commandId } = await seedStart();
  const both = Promise.all([
    complete(sandboxId, commandId, 'snap fetch before start: sidecar GET: connection reset'),
    complete(sandboxId, commandId, undefined, 'done'),
  ]);
  const responses = await Promise.race([
    both,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('mixed completions deadlocked')), 5_000)),
  ]);
  expect(responses.every((response) => response.status === 200)).toBe(true);
  const rows = await pg!`SELECT status FROM host_commands WHERE sandbox_id = ${sandboxId}` as any[];
  expect(rows).toHaveLength(1);
  const [sandbox] = await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}` as any[];
  expect([
    ['pending', 'starting'],
    ['done', 'running'],
  ]).toContainEqual([rows[0].status, sandbox.state]);
});

dbTest('successful immutable snapshot start remains compatible with null stopped_at', async () => {
  const { sandboxId, commandId } = await seedStart();
  await pg!`UPDATE sandboxes SET stopped_at = NULL WHERE id = ${sandboxId}`;
  const response = await complete(sandboxId, commandId, undefined, 'done');
  expect(response.status).toBe(200);
  const [sandbox] = await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}` as any[];
  expect(sandbox.state).toBe('running');
});

dbTest('unrelated errors and partial refs are not snapshot retries', () => {
  const sandboxId = 'sbx_retry_classifier';
  const refs = refsFor(sandboxId);
  expect(retryableSnapshotStartRefs('sandbox.start', 'guest readiness timeout', { sandboxId, snapRefs: refs }, staged)).toBeNull();
  expect(retryableSnapshotStartRefs('sandbox.start', 'snap fetch before start: timeout', {
    sandboxId, snapRefs: { ...refs, descriptorETag: '' },
  }, staged)).toBeNull();
  expect(retryableSnapshotStartRefs('sandbox.start', 'snap fetch before start: timeout', { sandboxId, snapRefs: refs }, staged))
    .toEqual(refs);
});

dbTest('permanent snapshot fetch failures are not retried; transport errors on the same objects are', () => {
  const sandboxId = 'sbx_retry_classifier_permanent';
  const refs = refsFor(sandboxId);
  const payload = { sandboxId, snapRefs: refs };
  for (const permanent of [
    'snap fetch before start: resume descriptor GET: The specified key does not exist. (NoSuchKey)',
    'snap fetch before start: resume descriptor ETag mismatch: got "a" want "b"',
    'snap fetch before start: resume descriptor decode: unexpected EOF',
    'snap fetch before start: immutable resume object is outside the sandbox generation',
    'snap fetch before start: sidecar sha256 mismatch',
    'snap fetch before start: staged snapshot validation: validate staged rootfs.ext4: size=1 want=2 regular=true',
    'snap fetch before start: chunk 3f/3fab not found',
  ]) {
    expect(retryableSnapshotStartRefs('sandbox.start', permanent, payload, staged)).toBeNull();
  }
  for (const transient of [
    'snap fetch before start: resume descriptor GET: connection reset by peer',
    'snap fetch before start: sidecar GET: i/o timeout',
    'recover interrupted stop snapshot restore: transient fsync error',
  ]) {
    expect(retryableSnapshotStartRefs('sandbox.start', transient, payload, staged)).toEqual(refs);
  }
});

// An agent that predates staged publication leaves the sidecar's stop-meta.json
// in the live stop-snap directory when rootfs or memory fails to materialize,
// and its next start skips the fetch because of it. Replaying the start onto
// such a host resumes over partial files, so its failure stays one-shot.
dbTest('a host that does not stage its restore is never asked to replay a failed fetch', async () => {
  const { sandboxId, commandId } = await seedStart();
  const response = await complete(sandboxId, commandId,
    'snap fetch before start: rootfs materialize: connection reset', 'failed', true);
  expect((await response.json() as any).retry).toBeUndefined();
  const rows = await pg!`SELECT id, status, attempts FROM host_commands WHERE sandbox_id = ${sandboxId}` as any[];
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: commandId, status: 'failed', attempts: 1 });
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}` as any[])[0].state).toBe('failed-start');

  const refs = refsFor(sandboxId);
  for (const result of [undefined, null, {}, { snapshotRestoreStaged: 'true' }, { snapshotRestoreStaged: 1 }]) {
    expect(retryableSnapshotStartRefs('sandbox.start', 'snap fetch before start: sidecar GET: connection reset',
      { sandboxId, snapRefs: refs }, result)).toBeNull();
  }
});
