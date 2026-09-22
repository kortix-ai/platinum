import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { resumeJuicefsFilesystemRecovery } from './juicefsQuotaRecovery';
import { dispatchPendingJuicefsCheckpoints } from './juicefsCheckpointDispatch';

// Recovery fixtures below belong to Development; never rely on an ambient lane.
const priorDeploymentEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;
beforeAll(() => { process.env.PT_JUICEFS_ENVIRONMENT = 'development'; });
afterAll(() => {
  if (priorDeploymentEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = priorDeploymentEnvironment;
});

let pg: ReturnType<typeof postgres>;
let hostId: string, peerId: string, orgId: string;
const incidentId = `resume_incident_${process.pid}`, leaseId = `resume_lease_${process.pid}`;
const input = () => ({ incidentId, leaseId, sourceHostId: hostId });

beforeAll(async () => {
  if (!DB_READY) throw new Error('recovery acceptance requires a real isolated PostgreSQL database');
  pg = intPg();
  hostId = await makeHost(pg, { state: 'ready' });
  peerId = await makeHost(pg, { state: 'ready' });
  orgId = await makeOrg(pg);
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace,bootstrap_config_fingerprint,config_fingerprint,storage_identity_hash,filesystem_name,filesystem_uuid,state)
    VALUES ('development',${'a'.repeat(64)},${'b'.repeat(64)},${'c'.repeat(64)},'test-filesystem','550e8400-e29b-41d4-a716-446655440000','ready')`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id=${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id=${orgId}`;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incidentId}`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE filesystem_name='test-filesystem'`;
  await pg`DELETE FROM hosts WHERE id=${hostId}`;
  await pg`DELETE FROM hosts WHERE id=${peerId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function seed() {
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id=${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id=${orgId}`;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incidentId}`;
  await pg`UPDATE hosts SET state='ready',last_heartbeat=now(),metadata='{}',juicefs_volume_v=3,juicefs_config_fingerprint=${'b'.repeat(64)} WHERE id=${hostId}`;
  await pg`UPDATE hosts SET state='ready',last_heartbeat=now(),metadata='{}',juicefs_volume_v=0,juicefs_config_fingerprint=null WHERE id=${peerId}`;
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs
    (namespace,incident_id,source_host_id,lease_id,state,manual_required_at,manual_resolution,
     previous_root_generation,root_generation,agent_generation,root_transport_recovery_manifest_complete)
    VALUES ('development',${incidentId},${hostId},${leaseId},'manual_required',now(),'pre_fence_drain','1','2','3',false)`;
}

dbTest('a conflicting incident or legacy ambiguous reason cannot be reset as a drain', async () => {
  await seed();
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET manual_resolution='namespace_mutation' WHERE incident_id=${incidentId}`;
  await expect(resumeJuicefsFilesystemRecovery(input())).rejects.toMatchObject({ code: 'juicefs_recovery_fleet_evidence_incomplete' });
  const [epoch] = await pg`SELECT state,manual_resolution FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incidentId}`;
  expect(epoch.state).toBe('manual_required');
  expect(epoch.manual_resolution).toBe('namespace_mutation');
});

function rootIncident() {
  return { incidentId, previousRootGeneration: '1', rootGeneration: '2', agentGeneration: '3',
    quotaRecoveryManifestComplete: true, rootTransportRecoveryManifestComplete: true, gitQuotaRecoveryManifestComplete: true,
    quotaRecoveryCount: 0, rootTransportRecoveryCount: 0, gitQuotaRecoveryCount: 0,
    quotaRecoveryDigest: 'a'.repeat(64), rootTransportRecoveryDigest: 'a'.repeat(64), gitQuotaRecoveryDigest: 'a'.repeat(64) };
}
async function observe(id: string, incident: ReturnType<typeof rootIncident> | null, reported = true, observedAt = new Date().toISOString()) {
  await pg`UPDATE hosts SET metadata=${pg.json({ juicefsRootRecoveryObservation: { observedAt, reported, incident } })} WHERE id=${id}`;
}
async function seedLegacy() {
  await seed();
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET manual_resolution='namespace_mutation',quota_recovery_manifest_complete=true,git_quota_recovery_manifest_complete=true WHERE incident_id=${incidentId}`;
  await pg`UPDATE hosts SET juicefs_volume_v=3,juicefs_config_fingerprint=${'b'.repeat(64)} WHERE id=${peerId}`;
  await observe(hostId, rootIncident());
  await observe(peerId, null);
}

dbTest('legacy drain adoption requires matching fleet proof and preserves manifest ACK identity before full repair', async () => {
  await seedLegacy();
  expect(await resumeJuicefsFilesystemRecovery(input())).toEqual({ state: 'quiescing', resumed: true });
  const [epoch] = await pg`SELECT * FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incidentId}`;
  expect(epoch.lease_id).toBe(leaseId);
  expect(epoch.roots_fenced_at).toBeNull();
  expect(epoch.quota_recovery_manifest_complete).toBe(true);
  expect(epoch.root_transport_recovery_manifest_complete).toBe(false);
  expect(epoch.git_quota_recovery_manifest_complete).toBe(true);
});

dbTest('second-host incidents and source generation replacement remain fenced', async () => {
  await seedLegacy();
  await observe(peerId, { ...rootIncident(), incidentId: 'different_incident' });
  await expect(resumeJuicefsFilesystemRecovery(input())).rejects.toMatchObject({ code: 'juicefs_recovery_conflicting_incident' });
  await observe(peerId, null);
  await observe(hostId, { ...rootIncident(), agentGeneration: '4' });
  await expect(resumeJuicefsFilesystemRecovery(input())).rejects.toMatchObject({ code: 'juicefs_recovery_source_identity_changed' });
});

dbTest('unknown or stale peer observations cannot masquerade as an explicit healthy heartbeat', async () => {
  await seedLegacy();
  await observe(peerId, null, false);
  await expect(resumeJuicefsFilesystemRecovery(input())).rejects.toMatchObject({ code: 'juicefs_recovery_fleet_evidence_incomplete' });
  await observe(peerId, null, true, new Date(Date.now() - 120_000).toISOString());
  await expect(resumeJuicefsFilesystemRecovery(input())).rejects.toMatchObject({ code: 'juicefs_recovery_fleet_evidence_incomplete' });
});

dbTest('a fresh but replaced source cannot resume another filesystem identity', async () => {
  await seed();
  await pg`UPDATE hosts SET juicefs_config_fingerprint=${'d'.repeat(64)} WHERE id=${hostId}`;
  await expect(resumeJuicefsFilesystemRecovery(input())).rejects.toMatchObject({ code: 'juicefs_recovery_source_identity_changed' });
});

dbTest('resume keeps the same global fence and unknown-root evidence; concurrent requests are idempotent', async () => {
  await seed();
  await pg`INSERT INTO volumes(id,org_id,name,type,driver,size_gb,state,write_locked)
    VALUES (${`resume_volume_${process.pid}`},${orgId},'resume-volume','shared','juicefs',1,'available',true)`;
  const results = await Promise.all([resumeJuicefsFilesystemRecovery(input()), resumeJuicefsFilesystemRecovery(input())]);
  expect(results.filter(r => r.resumed)).toHaveLength(1);
  const [epoch] = await pg`SELECT * FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incidentId}`;
  expect(epoch.state).toBe('quiescing');
  expect(epoch.lease_id).toBe(leaseId);
  expect(epoch.roots_fenced_at).toBeNull();
  expect(epoch.root_transport_recovery_manifest_complete).toBe(false);
  expect(epoch.completed_at).toBeNull();
  const [volume] = await pg`SELECT write_locked FROM volumes WHERE org_id=${orgId}`;
  expect(volume.write_locked).toBe(true);
});

dbTest('stale operator identity never changes a replacement epoch', async () => {
  await seed();
  for (const patch of [{ incidentId: 'wrong' }, { sourceHostId: 'wrong' }, { leaseId: 'wrong' }]) {
    await expect(resumeJuicefsFilesystemRecovery({ ...input(), ...patch })).rejects.toMatchObject({ code: 'juicefs_recovery_identity_changed' });
  }
  const [epoch] = await pg`SELECT state FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incidentId}`;
  expect(epoch.state).toBe('manual_required');
});

dbTest('uncertain prior writer must be resolved before the coordinator resumes', async () => {
  await seed();
  await pg`INSERT INTO juicefs_volume_operations(id,org_id,kind,idempotency_key,request_hash,state)
    VALUES (${`resume_uncertain_${process.pid}`},${orgId},'checkpoint','resume-uncertain',${'a'.repeat(64)},'uncertain')`;
  await expect(resumeJuicefsFilesystemRecovery(input())).rejects.toMatchObject({ code: 'juicefs_recovery_operations_unresolved' });
  const [epoch] = await pg`SELECT state,manual_required_at FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incidentId}`;
  expect(epoch.state).toBe('manual_required');
  expect(epoch.manual_required_at).not.toBeNull();
});

dbTest('resuming cannot discard partially established repair roots', async () => {
  await seed();
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET roots_fenced_at=now() WHERE incident_id=${incidentId}`;
  await expect(resumeJuicefsFilesystemRecovery(input())).rejects.toMatchObject({ code: 'juicefs_recovery_specific_resolution_required' });
});

dbTest('missing source heartbeat or root identity fails closed', async () => {
  await seed();
  await pg`UPDATE hosts SET last_heartbeat=now()-interval '2 minutes' WHERE id=${hostId}`;
  await expect(resumeJuicefsFilesystemRecovery(input())).rejects.toMatchObject({ code: 'juicefs_recovery_source_unavailable' });
  await pg`UPDATE hosts SET last_heartbeat=now() WHERE id=${hostId}`;
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET root_generation=null WHERE incident_id=${incidentId}`;
  await expect(resumeJuicefsFilesystemRecovery(input())).rejects.toMatchObject({ code: 'juicefs_recovery_evidence_incomplete' });
});

dbTest('filesystem resume and checkpoint dispatch preserve org-before-host lock ordering under real contention', async () => {
  await seed();
  const volumeId = `resume_race_volume_${process.pid}`, attachmentId = `resume_race_attachment_${process.pid}`;
  const parentId = `resume_race_checkpoint_${process.pid}`, snapshotId = `resume_race_snapshot_${process.pid}`;
  const quiesceId = `resume_race_quiesce_${process.pid}`;
  const templateId = await makeTemplate(pg);
  const sandboxId = await makeSandbox(pg, { orgId, hostId, templateId });
  const priorEnv = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
    PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
    PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'test-filesystem',
    PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: 'a'.repeat(64) });
  let unlockAttachment: () => void = () => {};
  let gate: Promise<unknown> | undefined, dispatch: Promise<unknown> | undefined, resume: Promise<unknown> | undefined;
  const waitForBlockedBackend = async (blocker: number, advisory = false): Promise<number> => {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const blocked = await pg`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
        AND ${blocker}::int=ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock'
        AND (${!advisory} OR wait_event='advisory')`;
      if (blocked.length) return blocked[0].pid;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('the intended real PostgreSQL lock contention was not observed');
  };
  try {
    await pg`INSERT INTO volumes(id,org_id,name,type,driver,size_gb,state,generation,inode_quota,storage_config_fingerprint,
      write_locked,snapshotting_at,snapshot_operation,snapshot_operation_id,snapshot_operation_run_id)
      VALUES (${volumeId},${orgId},'resume-race','shared','juicefs',1,'available',1,1000,${'b'.repeat(64)},true,now(),'create',${snapshotId},${parentId})`;
    await pg`INSERT INTO volume_snapshots(id,org_id,volume_id,type,driver,state,source_generation,reserved_bytes,reserved_inodes)
      VALUES (${snapshotId},${orgId},${volumeId},'shared','juicefs','creating',1,1073741824,1000)`;
    await pg`INSERT INTO volume_attachments(id,volume_id,sandbox_id,host_id,mount_path,mode,state,driver,attach_epoch,attached_at,checkpoint_lease_id)
      VALUES (${attachmentId},${volumeId},${sandboxId},${hostId},'/mnt/race','rw','attached','juicefs',1,now(),${parentId})`;
    await pg`INSERT INTO juicefs_volume_operations(id,org_id,volume_id,snapshot_id,kind,idempotency_key,request_hash,state,result)
      VALUES (${parentId},${orgId},${volumeId},${snapshotId},'checkpoint',${parentId},${'a'.repeat(64)},'pending',
        ${pg.json({ checkpointCloneOutcome: 'failed', checkpointFailure: 'checkpoint_cancelled', checkpointCancellationRequested: true })})`;
    await pg`INSERT INTO juicefs_volume_operations(id,org_id,volume_id,attachment_id,host_id,kind,idempotency_key,request_hash,state,expected)
      VALUES (${quiesceId},${orgId},${volumeId},${attachmentId},${hostId},'quiesce',${quiesceId},${'a'.repeat(64)},'failed',
        ${pg.json({ checkpointStage: 'quiesce', checkpointLeaseId: parentId, attachEpoch: 1, volumeGeneration: 1 })})`;

    const release = new Promise<void>(resolve => { unlockAttachment = resolve; });
    let gateReady!: (pid: number) => void;
    const ready = new Promise<number>(resolve => { gateReady = resolve; });
    gate = pg.begin(async tx => {
      const [connection] = await tx`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT id FROM volume_attachments WHERE id=${attachmentId} FOR UPDATE`;
      gateReady(connection.pid);
      await release;
    });
    const blockerPid = await Promise.race([ready, gate.then((): never => { throw new Error('attachment lock gate ended before ready'); })]);
    // The real dispatcher owns org + volume + snapshot, then waits at the
    // attachment. No mocked lock order or replacement implementation is used.
    dispatch = dispatchPendingJuicefsCheckpoints();
    const dispatcherPid = await waitForBlockedBackend(blockerPid);
    resume = resumeJuicefsFilesystemRecovery(input());
    await waitForBlockedBackend(dispatcherPid, true);
    unlockAttachment();
    const results = await Promise.allSettled([dispatch, resume]);
    expect(results).toEqual([
      { status: 'fulfilled', value: 1 },
      { status: 'fulfilled', value: { state: 'quiescing', resumed: true } },
    ]);
    const [child] = await pg`SELECT o.state,c.op FROM juicefs_volume_operations o JOIN host_commands c ON c.id=o.command_id
      WHERE o.volume_id=${volumeId} AND o.expected->>'checkpointStage'='resume'`;
    expect(child).toMatchObject({ state: 'dispatched', op: 'volume.juicefs_checkpoint_resume' });
    const [held] = await pg`SELECT write_locked,snapshot_operation_run_id FROM volumes WHERE id=${volumeId}`;
    expect(held).toMatchObject({ write_locked: true, snapshot_operation_run_id: parentId });
  } finally {
    unlockAttachment();
    await Promise.allSettled([gate, dispatch, resume].filter(Boolean));
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await pg`DELETE FROM juicefs_volume_operations WHERE volume_id=${volumeId}`;
    await pg`DELETE FROM volume_attachments WHERE volume_id=${volumeId}`;
    await pg`DELETE FROM volume_snapshots WHERE volume_id=${volumeId}`;
    await pg`DELETE FROM volumes WHERE id=${volumeId}`;
    await pg`DELETE FROM host_commands WHERE sandbox_id=${sandboxId}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${sandboxId}`;
    await pg`DELETE FROM sandboxes WHERE id=${sandboxId}`;
    await pg`DELETE FROM templates WHERE id=${templateId}`;
  }
});
