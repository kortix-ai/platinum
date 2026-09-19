import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { advanceJuicefsQuotaRecoveryHandoffs, requestJuicefsQuotaRecoveryHandoff } from './juicefsQuotaRecoveryHandoff';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

// Recovery fixtures below belong to Development; never rely on an ambient lane.
const priorDeploymentEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;
beforeAll(() => { process.env.PT_JUICEFS_ENVIRONMENT = 'development'; });
afterAll(() => {
  if (priorDeploymentEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = priorDeploymentEnvironment;
});

let pg: ReturnType<typeof postgres>, orgId: string, hostId: string, sandboxId: string, templateId: string;
let bootstrapCreated = false;
let n = 0; const id = (kind: string) => `jfhand_${kind}_${process.pid}_${n++}`;
const fp = 'a'.repeat(64), digest = 'b'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); orgId = await makeOrg(pg); hostId = await makeHost(pg, { state: 'ready' }); templateId = await makeTemplate(pg);
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId });
  await pg`UPDATE hosts SET metadata=${pg.json({ juicefsQuotaHandoffV: 1 })}, juicefs_volume_v=3,
    juicefs_config_fingerprint=${fp}, juicefs_bootstrap_v=1, juicefs_bootstrap_config_fingerprint=${fp}, last_heartbeat=now() WHERE id=${hostId}`;
  const bootstrap = await pg`SELECT namespace FROM juicefs_filesystem_bootstraps WHERE namespace='development'`;
  if (bootstrap.length) throw new Error('juicefsQuotaRecoveryHandoff integration fixture requires an empty development bootstrap namespace');
  await pg`INSERT INTO juicefs_filesystem_bootstraps(namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${fp}, ${fp}, ${'c'.repeat(64)}, ${id('fs')}, '123e4567-e89b-12d3-a456-426614174000', 'ready')`;
  bootstrapCreated = true;
  await pg`INSERT INTO juicefs_host_enrollments(namespace, host_id, operation_id, state, completed_at)
    VALUES ('development', ${hostId}, ${id('enroll')}, 'succeeded', now())
    ON CONFLICT(namespace, host_id) DO UPDATE SET state='succeeded', completed_at=now()`;
});

async function clean() {
  if (!pg) return;
  await pg`DELETE FROM juicefs_recovery_handoffs WHERE org_id=${orgId}`;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id=${orgId}`;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id=${sandboxId}`;
  await pg`DELETE FROM volumes WHERE org_id=${orgId}`;
}
beforeEach(clean);
afterAll(async () => {
  if (!pg) return;
  try {
    if (orgId) await clean();
    if (hostId) {
      await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE source_host_id=${hostId}`;
      await pg`DELETE FROM juicefs_host_enrollments WHERE namespace='development' AND host_id=${hostId}`;
      await pg`DELETE FROM host_commands WHERE host_id=${hostId}`;
    }
    if (bootstrapCreated) await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace='development' AND config_fingerprint=${fp}`;
    if (sandboxId) await pg`DELETE FROM sandboxes WHERE id=${sandboxId}`;
    if (templateId) await pg`DELETE FROM templates WHERE id=${templateId}`;
    if (orgId) await cleanupOrg(pg, orgId);
    if (hostId) await pg`DELETE FROM hosts WHERE id=${hostId}`;
  } finally { await pg.end(); }
});

async function seed() {
  const volumeId=id('vol'), attachmentId=id('att'), parentId=id('parent'), proofId=id('proof'), commandId=id('cmd');
  const oldIncident=id('oldincident'), oldLease=id('oldlease'), newIncident=id('newincident'), newLease=id('newlease');
	await pg`UPDATE hosts SET last_heartbeat=now() WHERE id=${hostId}`;
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs(namespace, incident_id, source_host_id, lease_id, state, roots_fenced_at,
    previous_root_generation, root_generation, agent_generation) VALUES ('development', ${newIncident}, ${hostId}, ${newLease}, 'repairing', now(), '66', '66', '1')
    ON CONFLICT(namespace) DO UPDATE SET incident_id=excluded.incident_id, source_host_id=excluded.source_host_id, lease_id=excluded.lease_id,
      state='repairing', roots_fenced_at=now(), previous_root_generation='66', root_generation='66', agent_generation='1', manual_required_at=null, incident_ack_command_id=null, incident_acknowledged_at=null`;
  await pg`INSERT INTO volumes(id, org_id, size_gb, name, type, driver, state, generation, inode_quota, storage_config_fingerprint,
    write_locked, juicefs_quota_recovery_incident_id, juicefs_quota_recovery_host_id, juicefs_quota_recovery_lease_id, juicefs_quota_recovery_operation_id, juicefs_quota_recovery_state, juicefs_quota_recovery_started_at)
    VALUES(${volumeId},${orgId},1,${volumeId},'shared','juicefs','available',1,1000,${fp},true,${oldIncident},${hostId},${oldLease},${parentId},'manual_required',now())`;
  await pg`INSERT INTO host_commands(id,host_id,op,payload,status,finished_at) VALUES(${commandId},${hostId},'volume.juicefs_quiesce',${pg.json({ operationId: proofId })},'done',now())`;
  const expected={ volumeId, organizationId:orgId, volumeGeneration:1, quotaBytes:1073741824, inodeQuota:1000, namespaceFingerprint:fp, sourceHostId:hostId, quotaRepairIncidentId:oldIncident, quotaRepairLeaseId:oldLease };
  await pg`INSERT INTO juicefs_volume_operations(id,org_id,volume_id,host_id,kind,idempotency_key,request_hash,state,attempt,expected)
    VALUES(${parentId},${orgId},${volumeId},${hostId},'quota_repair',${parentId},${digest},'failed',0,${pg.json(expected)})`;
  await pg`INSERT INTO volume_attachments(id,volume_id,sandbox_id,host_id,mount_path,mode,state,driver,attach_epoch,detached_at,operation_command_id,quota_repair_lease_id)
    VALUES(${attachmentId},${volumeId},${sandboxId},${hostId},'/mnt/handoff','rw','detached','juicefs',1,now(),${commandId},${oldLease})`;
  await pg`INSERT INTO juicefs_volume_operations(id,org_id,volume_id,attachment_id,host_id,kind,idempotency_key,request_hash,state,command_id,expected,result,completed_at)
    VALUES(${proofId},${orgId},${volumeId},${attachmentId},${hostId},'quiesce',${proofId},${digest},'succeeded',${commandId},
      ${pg.json({ ...expected, attachmentId, sandboxId, mountPath:'/mnt/handoff', attachEpoch:1 })},${pg.json({ volumeId, attachmentId, attachEpoch:1, detached:true, quiesced:true })},now())`;
  return { volumeId, parentId, oldIncident, oldLease, newIncident, newLease };
}

dbTest('adopts a fully proven retired predecessor atomically into the successor lease', async () => {
  const f=await seed(); const [cap]=await pg`SELECT state,last_heartbeat,juicefs_volume_v,juicefs_config_fingerprint,metadata FROM hosts WHERE id=${hostId}`;
  const [bootstrap]=await pg`SELECT state,config_fingerprint,storage_identity_hash,filesystem_uuid FROM juicefs_filesystem_bootstraps WHERE namespace='development'`;
  expect(cap).toMatchObject({ state:'ready', juicefs_volume_v:3, juicefs_config_fingerprint:fp, metadata:{ juicefsQuotaHandoffV:1 } }); expect(bootstrap).toMatchObject({ state:'ready', config_fingerprint:fp });
	const fleetRows=await pg`SELECT e.host_id,e.state,h.state AS host_state,h.last_heartbeat,h.juicefs_volume_v,h.juicefs_config_fingerprint,h.metadata FROM juicefs_host_enrollments e JOIN hosts h ON h.id=e.host_id WHERE e.namespace='development' ORDER BY e.host_id`;
	for (const row of fleetRows) expect(row).toMatchObject({ host_id:hostId, state:'succeeded', host_state:'ready', juicefs_volume_v:3, juicefs_config_fingerprint:fp, metadata:{ juicefsQuotaHandoffV:1 } });
  const journal=await requestJuicefsQuotaRecoveryHandoff({ volumeId:f.volumeId, previousOperationId:f.parentId, incidentId:f.newIncident, sourceHostId:hostId, leaseId:f.newLease });
  expect(journal.state).toBe('draining');
  const advanced=await advanceJuicefsQuotaRecoveryHandoffs(); if (advanced !== 1) { const [failed]=await pg`SELECT state,error FROM juicefs_recovery_handoffs WHERE id=${journal.id}`; throw new Error(`handoff did not adopt: ${JSON.stringify(failed)}`); }
  const [j]=await pg`SELECT state,commands FROM juicefs_recovery_handoffs WHERE id=${journal.id}`;
  const commands=j.commands as Record<string,string>; const [command]=await pg`SELECT payload FROM host_commands WHERE id=${commands[hostId]}`;
  await pg`UPDATE host_commands SET status='done',result=${pg.json({ ...command.payload, volumeGeneration:'1', previousLeaseRetired:true,noWriters:true,handoffComplete:true })},finished_at=now() WHERE id=${commands[hostId]}`;
  const adopted=await advanceJuicefsQuotaRecoveryHandoffs(); if (adopted !== 1) { const [failed]=await pg`SELECT state,error FROM juicefs_recovery_handoffs WHERE id=${journal.id}`; throw new Error(`handoff did not adopt: ${JSON.stringify(failed)}`); }
  const [final]=await pg`SELECT state,successor_operation_id FROM juicefs_recovery_handoffs WHERE id=${journal.id}`;
  expect(final.state).toBe('adopted'); expect(final.successor_operation_id).toBeTruthy();
});

async function retiring(f: Awaited<ReturnType<typeof seed>>) {
  const journal=await requestJuicefsQuotaRecoveryHandoff({ volumeId:f.volumeId, previousOperationId:f.parentId, incidentId:f.newIncident, sourceHostId:hostId, leaseId:f.newLease });
  expect(await advanceJuicefsQuotaRecoveryHandoffs()).toBe(1);
  const [row]=await pg`SELECT commands FROM juicefs_recovery_handoffs WHERE id=${journal.id}`;
  return { journal, commandId:(row.commands as Record<string,string>)[hostId] };
}

dbTest('forged predecessor lease receipt cannot adopt or replace the old fence', async () => {
  const f=await seed(), { journal, commandId }=await retiring(f);
  expect(await advanceJuicefsQuotaRecoveryHandoffs()).toBe(0);
  const [command]=await pg`SELECT payload FROM host_commands WHERE id=${commandId}`;
  await pg`UPDATE host_commands SET status='done',result=${pg.json({ ...command.payload, volumeGeneration:'1', previousQuotaRepairLeaseId:'forged-lease', previousLeaseRetired:true,noWriters:true,handoffComplete:true })},finished_at=now() WHERE id=${commandId}`;
  await advanceJuicefsQuotaRecoveryHandoffs();
  const [row]=await pg`SELECT state,successor_operation_id FROM juicefs_recovery_handoffs WHERE id=${journal.id}`;
	const [volume]=await pg`SELECT write_locked,juicefs_quota_recovery_lease_id FROM volumes WHERE id=${f.volumeId}`;
	expect(['retiring','manual_required']).toContain(row.state); expect(row.successor_operation_id).toBeNull();
	expect(volume).toMatchObject({ write_locked:true, juicefs_quota_recovery_lease_id:f.oldLease });
});

dbTest('epoch drift cannot adopt a retired predecessor', async () => {
  const f=await seed(), { journal }=await retiring(f);
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET root_generation='67' WHERE namespace='development'`;
  expect(await advanceJuicefsQuotaRecoveryHandoffs()).toBe(0);
  const [row]=await pg`SELECT state,error FROM juicefs_recovery_handoffs WHERE id=${journal.id}`;
  expect(row).toMatchObject({ state:'manual_required', error:'juicefs_handoff_epoch_changed' });
});

dbTest('an issued successor repair command refuses handoff admission', async () => {
  const f=await seed();
  await pg`INSERT INTO host_commands(id,host_id,op,payload,status) VALUES(${id('issued')},${hostId},'volume.juicefs_quota_repair',${pg.json({ volumeId:f.volumeId, quotaRepairLeaseId:f.newLease })},'pending')`;
  await expect(requestJuicefsQuotaRecoveryHandoff({ volumeId:f.volumeId, previousOperationId:f.parentId, incidentId:f.newIncident, sourceHostId:hostId, leaseId:f.newLease })).rejects.toMatchObject({ code:'juicefs_handoff_quota_stage_already_issued' });
  const rows=await pg`SELECT id FROM juicefs_recovery_handoffs WHERE previous_operation_id=${f.parentId}`; expect(rows).toHaveLength(0);
});

dbTest('handoff journal authority is immutable', async () => {
  const f=await seed(); const { journal }=await retiring(f);
  // postgres.js queries are lazy thenables; Promise.resolve forces this UPDATE
  // to execute before Bun observes the rejection.
  await expect(Promise.resolve(pg`UPDATE juicefs_recovery_handoffs SET next_lease_id='foreign' WHERE id=${journal.id}`)).rejects.toBeDefined();
});
