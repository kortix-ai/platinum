// A namespace_mutation recovery epoch built from two false-alarm incidents (two
// hosts, each with its own local incident, neither root client ever moved) has
// no automatic exit. The retire route is the supported one. It must refuse
// whenever the recorded evidence shows a real generation change, and otherwise
// clear every fence the epoch holds once each host has acknowledged its own
// incident.

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { DB_READY, dbTest, intPg } from './test/integration';
import { JuicefsFalseAlarmRetireError, retireJuicefsFalseAlarmIncident } from './juicefsFalseAlarmRetire';

let pg: ReturnType<typeof postgres> | null = null;
let savedEnvironment: string | undefined;
const hostIds: string[] = [];
let orgId = '';
let templateId = '';
let sandboxId = '';
const ZERO = '0'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  savedEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;
  process.env.PT_JUICEFS_ENVIRONMENT = 'development';
  orgId = await makeOrg(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  await pg`DELETE FROM juicefs_filesystem_recovery_participants WHERE namespace = 'development'`;
  await pg`DELETE FROM volume_attachments WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  for (const id of hostIds) await pg`DELETE FROM host_commands WHERE host_id = ${id}`;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  if (savedEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = savedEnvironment;
  await pg.end();
});

type Local = { host: string; incident: string; previous: string; root: string };

function incident(local: Local) {
  return {
    incidentId: local.incident, previousRootGeneration: local.previous, rootGeneration: local.root, agentGeneration: '17',
    quotaRecoveryManifestComplete: true, rootTransportRecoveryManifestComplete: false, gitQuotaRecoveryManifestComplete: true,
    quotaRecoveryCount: 1, rootTransportRecoveryCount: 0, gitQuotaRecoveryCount: 0,
    quotaRecoveryDigest: ZERO, rootTransportRecoveryDigest: ZERO, gitQuotaRecoveryDigest: ZERO,
  };
}

/** The rig's shape: the source's incident owns the epoch, a peer's incident
 * escalated it to namespace_mutation, both are captured as participants, and
 * both hosts keep reporting their own incident in fresh heartbeats. */
async function seed(source: Local, peer: Local): Promise<{ lease: string; volumeId: string; attachmentId: string; operationId: string }> {
  const p = pg!;
  await p`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  await p`DELETE FROM juicefs_filesystem_recovery_participants WHERE namespace = 'development'`;
  const lease = `jffr_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  for (const local of [source, peer]) {
    // Captured with a complete transport manifest; the live envelope has since
    // downgraded it to incomplete, exactly as a required incident may.
    const live = { ...incident(local), rootTransportRecoveryManifestComplete: false };
    await p`UPDATE hosts SET state = 'ready', last_heartbeat = now(),
              metadata = ${p.json({ juicefsRootRecoveryObservation: { observedAt: new Date().toISOString(), reported: true, incident: live } })}
            WHERE id = ${local.host}`;
    await p`INSERT INTO juicefs_filesystem_recovery_participants (id, namespace, global_incident_id, recovery_lease_id, host_id,
              local_incident_id, local_previous_root_generation, local_root_generation, original_agent_generation,
              quota_recovery_manifest_complete, root_transport_recovery_manifest_complete, git_quota_recovery_manifest_complete,
              quota_recovery_count, root_transport_recovery_count, git_quota_recovery_count,
              quota_recovery_digest, root_transport_recovery_digest, git_quota_recovery_digest, bootstrap_config_fingerprint)
            VALUES (${`jffrp_${local.incident.slice(0, 20)}`}, 'development', ${source.incident}, ${lease}, ${local.host},
              ${local.incident}, ${local.previous}, ${local.root}, '17', true, true, true, 1, 0, 0, ${ZERO}, ${ZERO}, ${ZERO}, ${ZERO})`;
  }
  await p`INSERT INTO juicefs_filesystem_recovery_epochs (namespace, incident_id, source_host_id, lease_id, state,
            manual_required_at, manual_resolution, previous_root_generation, root_generation, agent_generation)
          VALUES ('development', ${source.incident}, ${source.host}, ${lease}, 'manual_required', now(), 'namespace_mutation',
            ${source.previous}, ${source.root}, '17')`;
  // One fenced volume with a leased writer and an undispatched repair parent.
  const volumeId = `vol_retire_${lease}`;
  const operationId = `jfop_retire_${lease}`;
  const attachmentId = `vatt_retire_${lease}`;
  await p`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, kind, idempotency_key, request_hash, state, attempt, expected)
          VALUES (${operationId}, ${orgId}, NULL, 'quota_repair', ${`quota-recovery:${source.incident}:${volumeId}`}, ${'a'.repeat(64)},
            'pending', 0, ${p.json({ quotaRepairIncidentId: source.incident, quotaRepairLeaseId: lease })})`;
  await p`INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, generation, inode_quota, storage_config_fingerprint,
            write_locked, juicefs_quota_recovery_incident_id, juicefs_quota_recovery_host_id, juicefs_quota_recovery_lease_id,
            juicefs_quota_recovery_operation_id, juicefs_quota_recovery_state, juicefs_quota_recovery_started_at)
          VALUES (${volumeId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 1, 'available', 1, 1000, ${ZERO},
            true, ${source.incident}, ${source.host}, ${lease}, ${operationId}, 'quiescing', now())`;
  await p`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, driver, mode, mount_path, state, quota_repair_lease_id)
          VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${source.host}, 'juicefs', 'rw', ${`/mnt/${lease}`}, 'attached', ${lease})`;
  return { lease, volumeId, attachmentId, operationId };
}

async function refusal(input: { incidentId: string; hostId: string; expectedRootGeneration: string }): Promise<string> {
  try {
    await retireJuicefsFalseAlarmIncident(input, { waitMs: 0 });
  } catch (error) {
    if (error instanceof JuicefsFalseAlarmRetireError) return error.code;
    throw error;
  }
  throw new Error('retire was admitted');
}

/** Play the host: acknowledge exactly the payload the CP sent. */
async function hostAcknowledges(hostId: string): Promise<void> {
  const [command] = await pg!`SELECT id, payload FROM host_commands WHERE host_id = ${hostId}
    AND op = 'volume.juicefs_root_recovery_false_alarm_retire' ORDER BY created_at DESC LIMIT 1`;
  expect(command).toBeDefined();
  const payload = command!.payload as Record<string, unknown>;
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg!.json({
    incidentId: payload.incidentId as string, previousRootGeneration: payload.previousRootGeneration as string,
    rootGeneration: payload.rootGeneration as string, acknowledged: true, retired: true,
  })} WHERE id = ${command!.id}`;
  // A retired incident leaves the host's heartbeat.
  await pg!`UPDATE hosts SET metadata = ${pg!.json({ juicefsRootRecoveryObservation: { observedAt: new Date().toISOString(), reported: true, incident: null } })} WHERE id = ${hostId}`;
}

dbTest('false-alarm retire refuses a moved generation or a real peer incident and otherwise clears every fence', async () => {
  const hostA = await makeHost(pg!, { state: 'ready' });
  const hostB = await makeHost(pg!, { state: 'ready' });
  hostIds.push(hostA, hostB);
  templateId = await makeTemplate(pg!);
  sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId: hostA });
  const a: Local = { host: hostA, incident: 'a'.repeat(64), previous: '237', root: '237' };
  const b: Local = { host: hostB, incident: 'b'.repeat(64), previous: '66', root: '66' };

  // The operator's expected generation is not the recorded one.
  await seed(a, b);
  expect(await refusal({ incidentId: a.incident, hostId: hostA, expectedRootGeneration: '238' })).toBe('juicefs_recovery_generation_mismatch');
  // The target's own incident recorded a real root generation change.
  await seed({ ...a, root: '240' }, b);
  expect(await refusal({ incidentId: a.incident, hostId: hostA, expectedRootGeneration: '237' })).toBe('juicefs_recovery_generation_changed');
  // A peer participant recorded a real change: the epoch is not a false alarm.
  await seed(a, { ...b, root: '70' });
  expect(await refusal({ incidentId: a.incident, hostId: hostA, expectedRootGeneration: '237' })).toBe('juicefs_recovery_peer_incident');
  // Nothing was sent to either host by any refusal.
  const [{ n: sent }] = await pg!`SELECT count(*)::int AS n FROM host_commands WHERE host_id IN (${hostA}, ${hostB})`;
  expect(sent).toBe(0);

  const fenced = await seed(a, b);
  const first = await retireJuicefsFalseAlarmIncident({ incidentId: a.incident, hostId: hostA, expectedRootGeneration: '237' }, { waitMs: 0 });
  expect(first.state).toBe('retiring');
  expect(first.command_id).toMatch(/^cmd_/);
  const [command] = await pg!`SELECT payload FROM host_commands WHERE id = ${first.command_id!}`;
  expect(command!.payload).toMatchObject({ incidentId: a.incident, previousRootGeneration: '237', rootGeneration: '237', agentGeneration: '17' });
  await hostAcknowledges(hostA);
  // One acknowledged participant is not enough: the epoch still fences.
  const [stillFenced] = await pg!`SELECT state FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  expect(stillFenced!.state).toBe('manual_required');

  const second = await retireJuicefsFalseAlarmIncident({ incidentId: b.incident, hostId: hostB, expectedRootGeneration: '66' }, { waitMs: 0 });
  expect(second.state).toBe('retiring');
  await hostAcknowledges(hostB);
  const done = await retireJuicefsFalseAlarmIncident({ incidentId: b.incident, hostId: hostB, expectedRootGeneration: '66' }, { waitMs: 0 });
  expect(done.state).toBe('completed');
  expect(done.participants.map((row) => row.retire)).toEqual(['acknowledged', 'acknowledged']);

  const [epoch] = await pg!`SELECT state, manual_resolution, completed_at FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  expect(epoch).toMatchObject({ state: 'completed', manual_resolution: 'false_alarm_retired' });
  const [volume] = await pg!`SELECT write_locked, juicefs_quota_recovery_incident_id, juicefs_quota_recovery_state FROM volumes WHERE id = ${fenced.volumeId}`;
  expect(volume).toMatchObject({ write_locked: false, juicefs_quota_recovery_incident_id: null, juicefs_quota_recovery_state: null });
  const [attachment] = await pg!`SELECT quota_repair_lease_id FROM volume_attachments WHERE id = ${fenced.attachmentId}`;
  expect(attachment!.quota_repair_lease_id).toBeNull();
  const [operation] = await pg!`SELECT state FROM juicefs_volume_operations WHERE id = ${fenced.operationId}`;
  expect(operation!.state).toBe('cancelled');
  // Replay after completion is a read, not a second retire.
  const replay = await retireJuicefsFalseAlarmIncident({ incidentId: a.incident, hostId: hostA, expectedRootGeneration: '237' }, { waitMs: 0 });
  expect(replay.state).toBe('completed');
  const [{ n: commands }] = await pg!`SELECT count(*)::int AS n FROM host_commands WHERE op = 'volume.juicefs_root_recovery_false_alarm_retire' AND host_id IN (${hostA}, ${hostB})`;
  expect(commands).toBe(2);
});
