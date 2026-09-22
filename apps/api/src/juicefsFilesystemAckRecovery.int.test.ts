import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { juicefsRecoveryAdminRoute } from './api/juicefsRecoveryAdmin';
import { dispatchPendingJuicefsFilesystemRecoveryIncidentAcks, finalizeJuicefsFilesystemRecoveryEpoch } from './juicefsQuotaRecovery';
import { JUICEFS_INCIDENT_ACK_RECEIPT_FENCE, verifyJuicefsFilesystemRecoveryAck } from './juicefsFilesystemAckRecovery';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg } from './test/factories';

let pg: ReturnType<typeof postgres>, orgId: string, hostId: string, otherHostId: string;
let sequence = 0;
const unique = (kind: string) => `jfack_${kind}_${process.pid}_${sequence++}`;
const incidentId = unique('incident'), leaseId = unique('lease'), digest = 'a'.repeat(64);
const manifest = { incidentId, previousRootGeneration: '1', rootGeneration: '2', agentGeneration: '3',
  quotaRecoveryManifestComplete: false, rootTransportRecoveryManifestComplete: true, gitQuotaRecoveryManifestComplete: false,
  quotaRecoveryCount: 0, rootTransportRecoveryCount: 0, gitQuotaRecoveryCount: 0,
  quotaRecoveryDigest: digest, rootTransportRecoveryDigest: digest, gitQuotaRecoveryDigest: digest };
const originalEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); orgId = await makeOrg(pg); hostId = await makeHost(pg, { state: 'ready' }); otherHostId = await makeHost(pg, { state: 'ready' });
  process.env.PT_JUICEFS_ENVIRONMENT = 'development';
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs
    (namespace, incident_id, source_host_id, lease_id, state, roots_fenced_at, previous_root_generation, root_generation, agent_generation,
      attachment_manifest_complete, git_manifest_complete, quota_recovery_manifest_complete, root_transport_recovery_manifest_complete,
      git_quota_recovery_manifest_complete, quota_recovery_count, root_transport_recovery_count, git_quota_recovery_count,
      quota_recovery_digest, root_transport_recovery_digest, git_quota_recovery_digest)
    VALUES ('development', ${incidentId}, ${hostId}, ${leaseId}, 'reattaching', now(), '1', '2', '3', false, false, false, true, false,
      0, 0, 0, ${digest}, ${digest}, ${digest})`;
});

async function clean() {
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${otherHostId})`;
}
beforeEach(async () => {
  if (!pg) return;
  await clean();
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET state = 'reattaching', incident_ack_command_id = NULL,
    incident_acknowledged_at = NULL, completed_at = NULL, manual_required_at = NULL, manual_resolution = NULL,
    quota_recovery_digest = ${digest}, root_transport_recovery_manifest_complete = true WHERE incident_id = ${incidentId}`;
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id = ${hostId}`;
});
afterAll(async () => {
  if (originalEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = originalEnvironment;
  if (!pg) return;
  await clean();
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${otherHostId})`;
  await pg.end();
});

async function seed() {
  const volumeId = unique('vol'), parentId = unique('parent');
  await pg`INSERT INTO volumes (id, org_id, size_gb, name, type, driver, state, generation, inode_quota, storage_config_fingerprint,
    write_locked, juicefs_quota_recovery_incident_id, juicefs_quota_recovery_host_id, juicefs_quota_recovery_lease_id,
    juicefs_quota_recovery_operation_id, juicefs_quota_recovery_state, juicefs_quota_recovery_started_at)
    VALUES (${volumeId}, ${orgId}, 1, ${volumeId}, 'shared', 'juicefs', 'available', 1, 1000, ${'b'.repeat(64)}, true,
      ${incidentId}, ${hostId}, ${leaseId}, ${parentId}, 'reattaching', now())`;
  await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state)
    VALUES (${parentId}, ${orgId}, ${volumeId}, ${hostId}, 'quota_repair', ${parentId}, ${digest}, 'pending')`;
  expect(await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks()).toBe(1);
  const command = await currentCommand();
  return { volumeId, parentId, commandId: command.id };
}

async function currentCommand() {
  const [command] = await pg`SELECT c.id, c.op, c.status, c.payload, c.host_id, c.sandbox_id FROM host_commands c
    JOIN juicefs_filesystem_recovery_epochs e ON e.incident_ack_command_id = c.id WHERE e.incident_id = ${incidentId}`;
  return command!;
}
async function setCurrent(status: string, result: postgres.JSONValue = null, aged = false) {
  await pg`UPDATE host_commands SET status = ${status}, result = ${pg.json(result)}, finished_at = ${new Date(Date.now() - (aged ? 30_000 : 0))}
    WHERE id = (SELECT incident_ack_command_id FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId})`;
}
function receipt() {
  return { operationId: `${leaseId}-incident-ack`, kind: 'root_recovery_incident_ack', commandOp: 'volume.juicefs_root_recovery_incident_ack',
    state: 'succeeded', organizationId: '', volumeId: '', volumeGeneration: '0', result: { ...manifest, acknowledged: true } };
}
async function held(volumeId: string) {
  const [volume] = await pg`SELECT write_locked, juicefs_quota_recovery_lease_id FROM volumes WHERE id = ${volumeId}`;
  expect(volume).toMatchObject({ write_locked: true, juicefs_quota_recovery_lease_id: leaseId });
  const [epoch] = await pg`SELECT state, roots_fenced_at, quota_recovery_digest, lease_id, incident_acknowledged_at FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId}`;
  expect(epoch!.state).not.toBe('completed'); expect(epoch!.roots_fenced_at).not.toBeNull();
  expect(epoch!.lease_id).toBe(leaseId); expect(epoch!.quota_recovery_digest).toBe(digest); expect(epoch!.incident_acknowledged_at).toBeNull();
}
function app() {
  const result = new Hono();
  result.use('*', async (c: any, next) => { c.set('auth', { role: 'admin', orgId, apiKeyId: null }); await next(); });
  result.route('/internal/admin/volumes/recovery', juicefsRecoveryAdminRoute); return result;
}

dbTest('the ordinary direct final ACK still completes without a status lookup', async () => {
  const f = await seed(); await setCurrent('done', { ...manifest, acknowledged: true });
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(true);
  const [count] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${hostId}`;
  expect(count!.n).toBe(1);
  expect(await verifyJuicefsFilesystemRecoveryAck({ incidentId, sourceHostId: hostId, leaseId })).toEqual({ queued: false, verified: true });
  const [parent] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${f.parentId}`;
  expect(parent!.state).toBe('succeeded');
});

for (const status of ['timeout', 'retryable', 'failed', 'cancelled']) {
  dbTest(`a ${status} final ACK recovers from its exact status receipt without replaying unfence`, async () => {
    const f = await seed(); await setCurrent(status);
    expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false); await held(f.volumeId);
    const lookup = await currentCommand();
    expect(lookup.id).not.toBe(f.commandId); expect(lookup.op).toBe('volume.juicefs_status'); expect(lookup.sandbox_id).toBeNull();
    expect(lookup.payload).toEqual({ ...manifest, operationId: `${leaseId}-incident-ack`, kind: 'root_recovery_incident_ack', incidentAckStatusAttempt: 1 });
    expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
    expect((await currentCommand()).id).toBe(lookup.id);
    await setCurrent('done', receipt());
    expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(true);
    const [volume] = await pg`SELECT write_locked, juicefs_quota_recovery_lease_id FROM volumes WHERE id = ${f.volumeId}`;
    expect(volume).toMatchObject({ write_locked: false, juicefs_quota_recovery_lease_id: null });
    const [parent] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${f.parentId}`;
    expect(parent!.state).toBe('succeeded');
    const [count] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${hostId} AND op = 'volume.juicefs_root_recovery_incident_ack'`;
    expect(count!.n).toBe(1);
  });
}

dbTest('automatic status recovery is bounded and explicit manual verification preserves the same complete manifest', async () => {
  const f = await seed(); await setCurrent('timeout');
  await finalizeJuicefsFilesystemRecoveryEpoch();
  for (let attempt = 1; attempt <= 6; attempt++) {
    expect((await currentCommand()).payload.incidentAckStatusAttempt).toBe(attempt);
    await setCurrent('timeout', null, true);
    expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  }
  const [epoch] = await pg`SELECT state, manual_resolution FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId}`;
  expect(epoch).toMatchObject({ state: 'manual_required', manual_resolution: JUICEFS_INCIDENT_ACK_RECEIPT_FENCE });
  await held(f.volumeId);
  const before = await currentCommand();
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false); expect((await currentCommand()).id).toBe(before.id);
  const response = await app().request('/internal/admin/volumes/recovery/verify-ack', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ incident_id: incidentId, source_host_id: hostId, lease_id: leaseId }) });
  expect(response.status).toBe(202);
  const manual = await currentCommand();
  expect(manual.payload).toEqual({ ...manifest, operationId: `${leaseId}-incident-ack`, kind: 'root_recovery_incident_ack', incidentAckStatusAttempt: 6, resumeManual: true });
  await held(f.volumeId);
  await setCurrent('done', receipt());
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(true);
  const [resolved] = await pg`SELECT state, manual_required_at, manual_resolution FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId}`;
  expect(resolved).toMatchObject({ state: 'completed', manual_required_at: null, manual_resolution: null });
});

dbTest('concurrent operator lookups issue only one read-only status command', async () => {
  await seed(); await setCurrent('timeout');
  const results = await Promise.all(Array.from({ length: 4 }, () => verifyJuicefsFilesystemRecoveryAck({ incidentId, sourceHostId: hostId, leaseId })));
  expect(results.filter(value => value.queued)).toHaveLength(1);
  const [count] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${hostId}`;
  expect(count!.n).toBe(2);
});

dbTest('an exact host manual receipt stops automatic lookup without dropping any resource fence', async () => {
  const f = await seed(); await setCurrent('timeout'); await finalizeJuicefsFilesystemRecoveryEpoch();
  const { result: ignored, ...identity } = receipt();
  await setCurrent('done', { ...identity, state: 'manual_required', resolution: 'namespace_mutation' }, true);
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false); await held(f.volumeId);
  const [epoch] = await pg`SELECT state, manual_resolution FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId}`;
  expect(epoch).toMatchObject({ state: 'manual_required', manual_resolution: JUICEFS_INCIDENT_ACK_RECEIPT_FENCE });
  const previous = await currentCommand();
  await finalizeJuicefsFilesystemRecoveryEpoch(); expect((await currentCommand()).id).toBe(previous.id);
});

dbTest('a changed captured manifest refuses both receipt release and any retargeted lookup', async () => {
  const f = await seed(); await setCurrent('done', { ...manifest, acknowledged: true });
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET quota_recovery_digest = ${'c'.repeat(64)} WHERE incident_id = ${incidentId}`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  await expect(verifyJuicefsFilesystemRecoveryAck({ incidentId, sourceHostId: hostId, leaseId })).rejects.toThrow();
  const [volume] = await pg`SELECT write_locked FROM volumes WHERE id = ${f.volumeId}`;
  expect(volume!.write_locked).toBe(true);
  expect((await currentCommand()).id).toBe(f.commandId);
});

for (const invalid of ['operation', 'kind', 'command', 'organization', 'generation', 'incident', 'count', 'digest', 'complete', 'missing field']) {
  dbTest(`a substituted final ACK ${invalid} proof never releases the global fence`, async () => {
    const f = await seed(); await setCurrent('timeout'); await finalizeJuicefsFilesystemRecoveryEpoch();
    const result: Record<string, any> = receipt();
    if (invalid === 'operation') result.operationId = 'wrong-operation';
    if (invalid === 'kind') result.kind = 'delete';
    if (invalid === 'command') result.commandOp = 'volume.juicefs_delete';
    if (invalid === 'organization') result.organizationId = orgId;
    if (invalid === 'generation') result.volumeGeneration = '1';
    if (invalid === 'incident') result.result.incidentId = 'wrong-incident';
    if (invalid === 'count') result.result.quotaRecoveryCount = '0';
    if (invalid === 'digest') result.result.quotaRecoveryDigest = 'c'.repeat(64);
    if (invalid === 'complete') result.result.quotaRecoveryManifestComplete = true;
    if (invalid === 'missing field') delete result.result.rootTransportRecoveryDigest;
    await setCurrent('done', result); expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false); await held(f.volumeId);
  });
}

dbTest('an unrelated manual incident cannot be reopened by the ACK verification endpoint', async () => {
  const f = await seed(); await setCurrent('timeout');
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET state = 'manual_required', manual_required_at = now(),
    manual_resolution = 'namespace_mutation' WHERE incident_id = ${incidentId}`;
  await expect(verifyJuicefsFilesystemRecoveryAck({ incidentId, sourceHostId: hostId, leaseId })).rejects.toThrow();
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false); await held(f.volumeId);
  expect((await currentCommand()).id).toBe(f.commandId);
});

dbTest('changed epoch authority or command ownership cannot mint an ACK status request', async () => {
  const f = await seed(); await setCurrent('timeout');
  await expect(verifyJuicefsFilesystemRecoveryAck({ incidentId: 'wrong', sourceHostId: hostId, leaseId })).rejects.toThrow();
  await pg`UPDATE host_commands SET host_id = ${otherHostId} WHERE id = ${f.commandId}`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  await expect(verifyJuicefsFilesystemRecoveryAck({ incidentId, sourceHostId: hostId, leaseId })).rejects.toThrow();
  await held(f.volumeId);
});
