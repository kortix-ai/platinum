import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg } from './test/factories';
import { reconcileJuicefsVolumeOperations } from './reconciler';
import { resumeJuicefsOperation } from './juicefsOperationRecovery';
import { resumeJuicefsFilesystemRecovery } from './juicefsQuotaRecovery';

// This deliberately uses the real manual-resume, reconciler, and global
// reattach entry points.  Host commands are producer-shaped durable receipts,
// not an adapter stub: the reconciler must validate every field before moving
// the parent or the filesystem-wide fence.
let pg: ReturnType<typeof postgres>;
let hostId = '';
const madeOrgs: string[] = [];
const suffix = `${process.pid}_${Date.now().toString(36)}`;
let sequence = 0;
const id = (kind: string) => `manual_quota_${kind}_${suffix}_${sequence++}`;
const fingerprint = '0'.repeat(64);
const bootstrap = 'a'.repeat(64);
const storage = 'c'.repeat(64);
const digest = (n: number) => n.toString(16).padStart(64, '0');
const priorEnv = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };

beforeAll(async () => {
  if (!DB_READY) throw new Error('manual recovery acceptance requires an isolated PostgreSQL database');
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'manual-recovery-fs', PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: bootstrap });
  pg = intPg();
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET juicefs_volume_v=3,juicefs_config_fingerprint=${fingerprint},last_heartbeat=now() WHERE id=${hostId}`;
  await pg`INSERT INTO juicefs_filesystem_bootstraps(namespace,bootstrap_config_fingerprint,config_fingerprint,storage_identity_hash,filesystem_name,filesystem_uuid,state)
    VALUES ('development',${bootstrap},${fingerprint},${storage},'manual-recovery-fs','550e8400-e29b-41d4-a716-446655440099','ready')`;
});

afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  if (!pg) return;
  await pg`DELETE FROM juicefs_volume_operations WHERE id LIKE ${`manual_quota_%_${suffix}_%`}`;
  await pg`DELETE FROM host_commands WHERE host_id=${hostId}`;
  await pg`DELETE FROM volumes WHERE org_id=ANY(${madeOrgs})`;
  await pg`DELETE FROM juicefs_filesystem_recovery_rounds WHERE global_incident_id LIKE ${`manual_quota_%_${suffix}_%`}`;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE incident_id LIKE ${`manual_quota_%_${suffix}_%`}`;
  for (const orgId of madeOrgs) await cleanupOrg(pg, orgId);
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE filesystem_name='manual-recovery-fs'`;
  await pg`DELETE FROM hosts WHERE id=${hostId}`;
  await pg.end();
});

type Parent = { orgId: string; volumeId: string; parentId: string; initialCommandId: string };

async function parent(incidentId: string, leaseId: string): Promise<Parent> {
  const orgId = await makeOrg(pg); madeOrgs.push(orgId);
  const volumeId = id('volume'), parentId = id('parent'), initialCommandId = id('init_command');
  const expected = { conservative: true, organizationId: orgId, volumeId, volumeGeneration: 1,
    quotaBytes: 1024 ** 3, inodeQuota: 1000, namespaceFingerprint: fingerprint, sourceHostId: hostId,
    quotaRepairIncidentId: incidentId, quotaRepairLeaseId: leaseId, previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12' };
  const payload = { operationId: `${parentId}-conservative-init`, organizationId: orgId, volumeId, volumeGeneration: 1,
    quotaBytes: 1024 ** 3, inodeQuota: 1000, namespaceFingerprint: fingerprint, quotaRepairLeaseId: leaseId,
    incidentId, previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12' };
  await pg`INSERT INTO volumes(id,org_id,name,type,driver,size_gb,state,generation,inode_quota,storage_config_fingerprint,write_locked,juicefs_quota_recovery_state,juicefs_quota_recovery_incident_id,juicefs_quota_recovery_host_id,juicefs_quota_recovery_lease_id,juicefs_quota_recovery_operation_id,juicefs_quota_recovery_started_at)
    VALUES (${volumeId},${orgId},${volumeId},'shared','juicefs',1,'available',1,1000,${fingerprint},true,'manual_required',${incidentId},${hostId},${leaseId},${parentId},now())`;
  await pg`INSERT INTO juicefs_volume_operations(id,org_id,volume_id,host_id,kind,idempotency_key,request_hash,state,manual_required_at,manual_resolution,command_id,expected)
    VALUES (${parentId},${orgId},${volumeId},${hostId},'quota_repair',${id('idem')},${digest(sequence++)},'uncertain',now(),'namespace_mutation',${initialCommandId},${pg.json(expected)})`;
  await pg`INSERT INTO host_commands(id,host_id,op,payload,status) VALUES (${initialCommandId},${hostId},'volume.juicefs_root_recovery_conservative_init',${pg.json(payload)},'failed')`;
  return { orgId, volumeId, parentId, initialCommandId };
}

async function completeManualParent(row: Parent, incidentId: string, leaseId: string) {
  // Failed init -> original init status retry -> proven init -> original strict repair -> ACK.
  const retriedInit = await resumeJuicefsOperation(row.parentId);
  const [initStatus] = await pg`SELECT id,payload FROM host_commands WHERE id=${retriedInit.operation.commandId}`;
  expect(initStatus.payload).toMatchObject({ operationId: `${row.parentId}-conservative-init`, retryConservativeInit: true, resumeManual: true,
    organizationId: row.orgId, volumeId: row.volumeId, quotaRepairLeaseId: leaseId, incidentId });
  await pg`UPDATE host_commands SET status='done',result=${pg.json({ operationId: `${row.parentId}-conservative-init`, kind:'root_recovery_conservative_init', commandOp:'volume.juicefs_root_recovery_conservative_init', state:'succeeded', organizationId:row.orgId, volumeId:row.volumeId, volumeGeneration:'1', namespaceFingerprint:fingerprint, quotaRepairIncidentId:incidentId, quotaRepairLeaseId:leaseId, result:{ resourceId:row.volumeId, incidentId, quotaRepairLeaseId:leaseId, initialized:true } })} WHERE id=${initStatus.id}`;
  await reconcileJuicefsVolumeOperations();
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET state='manual_required',manual_required_at=now(),manual_resolution='namespace_mutation' WHERE namespace='development'`;
  const repair = await resumeJuicefsOperation(row.parentId);
  const [repairCommand] = await pg`SELECT id,payload FROM host_commands WHERE id=${repair.operation.commandId}`;
  expect(repairCommand.payload).toMatchObject({ operationId: `${row.parentId}-repair`, volumeId:row.volumeId, organizationId:row.orgId, quotaRepairIncidentId:incidentId, quotaRepairLeaseId:leaseId });
  const receipt = { volumeId:row.volumeId, organizationId:row.orgId, volumeGeneration:1, quotaBytes:1024 ** 3, inodeQuota:1000, logicalBytes:0, logicalInodes:0,
    repaired:true, quotaRepairLeaseId:leaseId, quotaRepairIncidentId:incidentId, agentGeneration:'12', previousRootGeneration:'10', rootGeneration:'11' };
  await pg`UPDATE host_commands SET status='done',result=${pg.json(receipt)} WHERE id=${repairCommand.id}`;
  await reconcileJuicefsVolumeOperations();
  const [ack] = await pg`SELECT id,payload FROM host_commands WHERE host_id=${hostId} AND op='volume.juicefs_quota_repair_ack' AND payload->>'volumeId'=${row.volumeId} ORDER BY created_at DESC LIMIT 1`;
  expect(ack.payload).toMatchObject({ operationId: `${row.parentId}-ack`, repairOperationId: `${row.parentId}-repair`, volumeId:row.volumeId, quotaRepairIncidentId:incidentId, quotaRepairLeaseId:leaseId });
  await pg`UPDATE host_commands SET status='done',result=${pg.json({ ...receipt, acknowledged:true })} WHERE id=${ack.id}`;
  await reconcileJuicefsVolumeOperations();
}

dbTest('same-epoch manual children retain receipt identity, fence siblings, and only globally resume after every strict ACK', async () => {
  const incidentId = id('incident'), leaseId = id('lease');
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs(namespace,incident_id,source_host_id,lease_id,state,roots_fenced_at,manual_required_at,manual_resolution,previous_root_generation,root_generation,agent_generation)
    VALUES ('development',${incidentId},${hostId},${leaseId},'manual_required',now(),now(),'namespace_mutation','10','11','12')`;
  await pg`INSERT INTO juicefs_filesystem_recovery_rounds(id,namespace,global_incident_id,recovery_lease_id,round_number,state,enrolled_fleet_digest,participant_set_digest,obligation_set_digest,sealed_at,work_issued_at)
    VALUES (${id('round')},'development',${incidentId},${leaseId},1,'sealed',${digest(1)},${digest(2)},${digest(3)},now(),now())`;
  const first = await parent(incidentId, leaseId), sibling = await parent(incidentId, leaseId);
  try {
    // A changed current generation, lease owner, or root identity is refused;
    // the original failed-init payload remains the only admissible receipt.
    await pg`UPDATE volumes SET generation=2 WHERE id=${first.volumeId}`;
    await expect(resumeJuicefsOperation(first.parentId)).rejects.toMatchObject({ code:'juicefs_operation_fence_changed' });
    await pg`UPDATE volumes SET generation=1 WHERE id=${first.volumeId}`;
    await pg`UPDATE juicefs_filesystem_recovery_epochs SET root_generation='99' WHERE namespace='development'`;
    await expect(resumeJuicefsOperation(first.parentId)).rejects.toMatchObject({ code:'juicefs_operation_fence_changed' });
    await pg`UPDATE juicefs_filesystem_recovery_epochs SET root_generation='11' WHERE namespace='development'`;
    await completeManualParent(first, incidentId, leaseId);
    const [firstParent] = await pg`SELECT state,result FROM juicefs_volume_operations WHERE id=${first.parentId}`;
    const [firstVolume] = await pg`SELECT write_locked,juicefs_quota_recovery_state FROM volumes WHERE id=${first.volumeId}`;
    expect(firstParent).toMatchObject({ state:'pending', result:{ conservativeInit:true, incidentId, quotaRepairLeaseId:leaseId, acknowledged:true } });
    expect(firstVolume).toEqual({ write_locked:true, juicefs_quota_recovery_state:'acknowledged' });
    // Its manual sibling remains fenced, therefore an explicit global resume
    // cannot release either volume or clear the namespace-mutation barrier.
    await expect(resumeJuicefsFilesystemRecovery({ incidentId, sourceHostId:hostId, leaseId })).rejects.toMatchObject({ code:'juicefs_recovery_specific_resolution_required' });
    const [beforeAllAck] = await pg`SELECT state,manual_resolution FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
    const [siblingVolume] = await pg`SELECT write_locked,juicefs_quota_recovery_state FROM volumes WHERE id=${sibling.volumeId}`;
    expect(beforeAllAck).toEqual({ state:'manual_required', manual_resolution:'namespace_mutation' });
    expect(siblingVolume).toEqual({ write_locked:true, juicefs_quota_recovery_state:'manual_required' });
    await completeManualParent(sibling, incidentId, leaseId);
    expect(await resumeJuicefsFilesystemRecovery({ incidentId, sourceHostId:hostId, leaseId })).toEqual({ state:'reattaching', resumed:true });
    const [epoch] = await pg`SELECT state,manual_required_at FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
    const released = await pg`SELECT juicefs_quota_recovery_state,write_locked FROM volumes WHERE id IN (${first.volumeId},${sibling.volumeId}) ORDER BY id`;
    expect(epoch).toEqual({ state:'reattaching', manual_required_at:null });
    expect(Array.from(released)).toEqual([{ juicefs_quota_recovery_state:'reattaching',write_locked:true }, { juicefs_quota_recovery_state:'reattaching',write_locked:true }]);
  } finally {
    await pg`DELETE FROM juicefs_filesystem_recovery_rounds WHERE global_incident_id=${incidentId}`;
    await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incidentId}`;
  }
});
