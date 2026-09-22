import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import {
  recordJuicefsFilesystemRecoveryIncident,
  recordJuicefsGitQuotaRecoverySignals,
  recordJuicefsQuotaRecoverySignals,
  recordJuicefsRootRecoverySignals,
} from './juicefsQuotaRecovery';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

// Recovery fixtures below belong to Development; never rely on an ambient lane.
const priorDeploymentEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;
beforeAll(() => { process.env.PT_JUICEFS_ENVIRONMENT = 'development'; });
afterAll(() => {
  if (priorDeploymentEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = priorDeploymentEnvironment;
});

let pg: ReturnType<typeof postgres>;
let hostA = '', hostB = '';
let sequence = 0;
const suffix = `${process.pid}_${Date.now().toString(36)}`;
const id = (kind: string) => `jffrp_${kind}_${suffix}_${sequence++}`;
const fingerprint = 'a'.repeat(64), config = 'b'.repeat(64), storage = 'c'.repeat(64);
const filesystemUuid = '550e8400-e29b-41d4-a716-446655440000';
const digest = (n: number) => n.toString(16).padStart(64, '0');

function incident(localIncidentId: string, overrides: Record<string, unknown> = {}) {
  return {
    incidentId: localIncidentId,
    previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12',
    quotaRecoveryManifestComplete: false, rootTransportRecoveryManifestComplete: false, gitQuotaRecoveryManifestComplete: false,
    quotaRecoveryCount: 0, rootTransportRecoveryCount: 0, gitQuotaRecoveryCount: 0,
    quotaRecoveryDigest: digest(1), rootTransportRecoveryDigest: digest(2), gitQuotaRecoveryDigest: digest(3),
    ...overrides,
  };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${fingerprint}, ${config}, ${storage}, ${id('fs')}, ${filesystemUuid}, 'ready')`;
  hostA = await makeHost(pg, { state: 'ready' }); hostB = await makeHost(pg, { state: 'ready' });
  await pg`INSERT INTO juicefs_host_enrollments(namespace, host_id, operation_id, state) VALUES
    ('development', ${hostA}, ${id('enroll')}, 'succeeded'), ('development', ${hostB}, ${id('enroll')}, 'succeeded')`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_filesystem_recovery_resource_obligations WHERE participant_host_id IN (${hostA}, ${hostB})`;
  await pg`DELETE FROM juicefs_filesystem_recovery_participants WHERE host_id IN (${hostA}, ${hostB})`;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id IN (${hostA}, ${hostB})`;
  await pg`DELETE FROM hosts WHERE id IN (${hostA}, ${hostB})`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace='development' AND bootstrap_config_fingerprint=${fingerprint}`;
  await pg.end();
});

dbTest('A then B heartbeat intake retains both immutable local incidents under A global lease', async () => {
  await pg`DELETE FROM juicefs_filesystem_recovery_resource_obligations`;
  await pg`DELETE FROM juicefs_filesystem_recovery_participants`;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  const a = incident(id('incident_a'));
  const b = incident(id('incident_b'), {
    previousRootGeneration: '20', rootGeneration: '21', agentGeneration: '22',
    quotaRecoveryManifestComplete: true, quotaRecoveryCount: 3, quotaRecoveryDigest: digest(4),
  });
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  const [opened] = await pg`SELECT incident_id, lease_id, source_host_id, state, quota_recovery_manifest_complete, root_transport_recovery_manifest_complete, git_quota_recovery_manifest_complete
    FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  expect(opened).toMatchObject({ incident_id:a.incidentId, source_host_id:hostA, state:'quiescing', quota_recovery_manifest_complete:false, root_transport_recovery_manifest_complete:false, git_quota_recovery_manifest_complete:false });
  await recordJuicefsFilesystemRecoveryIncident(hostB, b);
  const participants = await pg`SELECT global_incident_id,recovery_lease_id,host_id,local_incident_id,local_previous_root_generation,local_root_generation,original_agent_generation,
    quota_recovery_manifest_complete,quota_recovery_count,quota_recovery_digest,bootstrap_config_fingerprint,config_fingerprint,storage_identity_hash,filesystem_uuid,command_refs,receipt_refs
    FROM juicefs_filesystem_recovery_participants ORDER BY host_id`;
  expect(participants).toHaveLength(2);
  expect(participants).toContainEqual(expect.objectContaining({ global_incident_id:a.incidentId,recovery_lease_id:opened!.lease_id,host_id:hostA,local_incident_id:a.incidentId,local_previous_root_generation:'10',local_root_generation:'11',original_agent_generation:'12',quota_recovery_manifest_complete:false,quota_recovery_count:'0',bootstrap_config_fingerprint:fingerprint,config_fingerprint:config,storage_identity_hash:storage,filesystem_uuid:filesystemUuid,command_refs:{},receipt_refs:{} }));
  expect(participants).toContainEqual(expect.objectContaining({ global_incident_id:a.incidentId,recovery_lease_id:opened!.lease_id,host_id:hostB,local_incident_id:b.incidentId,local_previous_root_generation:'20',local_root_generation:'21',original_agent_generation:'22',quota_recovery_manifest_complete:true,quota_recovery_count:'3',quota_recovery_digest:digest(4) }));
  const [afterB] = await pg`SELECT state,quota_recovery_manifest_complete,root_transport_recovery_manifest_complete,git_quota_recovery_manifest_complete FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  expect(afterB).toEqual({ state:'manual_required',quota_recovery_manifest_complete:false,root_transport_recovery_manifest_complete:false,git_quota_recovery_manifest_complete:false });

  // Same durable participant key with a forged local tuple is retained as an
  // operator-visible conflict; it cannot rewrite B or the original A flags.
  await recordJuicefsFilesystemRecoveryIncident(hostB, incident(b.incidentId, { rootGeneration:'999', quotaRecoveryManifestComplete:false, quotaRecoveryCount:9, quotaRecoveryDigest:digest(9) }));
  const [retained] = await pg`SELECT local_root_generation,quota_recovery_manifest_complete,quota_recovery_count,quota_recovery_digest FROM juicefs_filesystem_recovery_participants WHERE host_id=${hostB} AND local_incident_id=${b.incidentId}`;
  expect(retained).toEqual({ local_root_generation:'21',quota_recovery_manifest_complete:true,quota_recovery_count:'3',quota_recovery_digest:digest(4) });
  const [afterForged] = await pg`SELECT state,quota_recovery_manifest_complete,root_transport_recovery_manifest_complete,git_quota_recovery_manifest_complete FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  expect(afterForged).toEqual({ state:'manual_required',quota_recovery_manifest_complete:false,root_transport_recovery_manifest_complete:false,git_quota_recovery_manifest_complete:false });
});

dbTest('A/B heartbeat child payloads retain independent immutable obligations without changing global recovery metadata', async () => {
  await pg`DELETE FROM juicefs_filesystem_recovery_resource_obligations`;
  await pg`DELETE FROM juicefs_filesystem_recovery_participants`;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  const orgId = await makeOrg(pg);
  const templateId = await makeTemplate(pg);
  const sandboxA = await makeSandbox(pg, { orgId, templateId, hostId: hostA });
  const sandboxB = await makeSandbox(pg, { orgId, templateId, hostId: hostB });
  const volumeId = id('volume'), attachmentA = id('attachment_a'), attachmentB = id('attachment_b'), projectId = id('project');
  const quotaBytes = 1024 * 1024 * 1024;
  const a = incident(id('child_incident_a'));
  const b = incident(id('child_incident_b'), { previousRootGeneration:'20', rootGeneration:'21', agentGeneration:'22' });
  try {
    await pg`INSERT INTO volumes (id,org_id,name,type,driver,state,size_gb,generation,inode_quota,storage_config_fingerprint)
      VALUES (${volumeId},${orgId},${id('name')},'shared','juicefs','available',1,7,1000,${config})`;
    await pg`INSERT INTO volume_attachments (id,volume_id,sandbox_id,host_id,mount_path,mode,state,driver,attach_epoch,attached_at)
      VALUES (${attachmentA},${volumeId},${sandboxA},${hostA},'/mnt/a','ro','attached','juicefs',4,now()),
             (${attachmentB},${volumeId},${sandboxB},${hostB},'/mnt/b','ro','attached','juicefs',5,now())`;
    await pg`INSERT INTO juicefs_git_projects (id,org_id,project_key,quota_bytes,inode_quota,state)
      VALUES (${projectId},${orgId},${id('project_key')},${quotaBytes},2000,'ready')`;

    // The same canonical volume deliberately appears in A and B local journals.
    // A opens the global epoch; B's root envelope is captured under A's lease
    // and conservatively leaves that epoch manual_required.
    await recordJuicefsFilesystemRecoveryIncident(hostA, a);
    await recordJuicefsQuotaRecoverySignals(hostA, [{
      volumeId, organizationId:orgId, volumeGeneration:'7', quotaBytes, inodeQuota:1000,
      incidentId:a.incidentId, previousRootGeneration:'10', rootGeneration:'11', agentGeneration:'12', state:'required',
    }]);
    await recordJuicefsFilesystemRecoveryIncident(hostB, b);

    // B cannot borrow A's participant proof, and a wrong canonical quota is
    // rejected before an obligation can be recorded.
    await recordJuicefsQuotaRecoverySignals(hostB, [{
      volumeId, organizationId:orgId, volumeGeneration:'7', quotaBytes:quotaBytes + 1, inodeQuota:1000,
      incidentId:a.incidentId, previousRootGeneration:'10', rootGeneration:'11', agentGeneration:'12', state:'required',
    }]);
    await recordJuicefsQuotaRecoverySignals(hostB, [{
      volumeId, organizationId:orgId, volumeGeneration:'7', quotaBytes:quotaBytes + 1, inodeQuota:1000,
      incidentId:b.incidentId, previousRootGeneration:'20', rootGeneration:'21', agentGeneration:'22', state:'required',
    }]);
    let bQuota = await pg`SELECT id FROM juicefs_filesystem_recovery_resource_obligations
      WHERE participant_host_id=${hostB} AND participant_local_incident_id=${b.incidentId} AND resource_kind='volume_quota'`;
    expect(bQuota).toHaveLength(0);

    await recordJuicefsRootRecoverySignals(hostB, [{
      incidentId:b.incidentId, previousRootGeneration:'20', rootGeneration:'21', agentGeneration:'22',
      attachmentId:attachmentB, volumeId, organizationId:orgId, volumeGeneration:'8', attachEpoch:5, state:'transport_required',
    }]);
    const wrongGeneration = await pg`SELECT id FROM juicefs_filesystem_recovery_resource_obligations
      WHERE participant_host_id=${hostB} AND participant_local_incident_id=${b.incidentId} AND resource_kind='root_transport'`;
    expect(wrongGeneration).toHaveLength(0);

    await recordJuicefsQuotaRecoverySignals(hostB, [{
      volumeId, organizationId:orgId, volumeGeneration:'7', quotaBytes, inodeQuota:1000,
      incidentId:b.incidentId, previousRootGeneration:'20', rootGeneration:'21', agentGeneration:'22', state:'required',
    }]);
    await recordJuicefsRootRecoverySignals(hostB, [{
      incidentId:b.incidentId, previousRootGeneration:'20', rootGeneration:'21', agentGeneration:'22',
      attachmentId:attachmentB, volumeId, organizationId:orgId, volumeGeneration:'7', attachEpoch:5, state:'transport_required',
    }]);
    await recordJuicefsGitQuotaRecoverySignals(hostB, [{
      projectId, organizationId:orgId, projectQuotaBytes:quotaBytes, projectInodeQuota:2000,
      namespaceFingerprint:config, incidentId:b.incidentId, previousRootGeneration:'20', rootGeneration:'21', agentGeneration:'22', state:'required',
    }], true);

    // Exact replay is idempotent. Progress state is intentionally not part of
    // a durable child identity: required -> repairing is normal host progress,
    // not a forged replacement of the original declaration.
    await recordJuicefsQuotaRecoverySignals(hostB, [{
      volumeId, organizationId:orgId, volumeGeneration:'7', quotaBytes, inodeQuota:1000,
      incidentId:b.incidentId, previousRootGeneration:'20', rootGeneration:'21', agentGeneration:'22', state:'required',
    }]);
    await recordJuicefsQuotaRecoverySignals(hostB, [{
      volumeId, organizationId:orgId, volumeGeneration:'7', quotaBytes, inodeQuota:1000,
      incidentId:b.incidentId, previousRootGeneration:'20', rootGeneration:'21', agentGeneration:'22', state:'repairing',
    }]);

    const obligations = await pg`SELECT participant_host_id,participant_local_incident_id,resource_kind,resource_id,canonical_declaration,local_tuple
      FROM juicefs_filesystem_recovery_resource_obligations
      ORDER BY participant_host_id,resource_kind`;
    expect(obligations).toHaveLength(4);
    expect(obligations).toContainEqual(expect.objectContaining({ participant_host_id:hostA,participant_local_incident_id:a.incidentId,resource_kind:'volume_quota',resource_id:volumeId }));
    expect(obligations).toContainEqual(expect.objectContaining({ participant_host_id:hostB,participant_local_incident_id:b.incidentId,resource_kind:'volume_quota',resource_id:volumeId,
      canonical_declaration:{ volumeGeneration:'7',quotaBytes,inodeQuota:1000,namespaceFingerprint:config },
      local_tuple:expect.objectContaining({ incidentId:b.incidentId,reportedVolumeGeneration:'7' }),
    }));
    expect(obligations).toContainEqual(expect.objectContaining({ participant_host_id:hostB,participant_local_incident_id:b.incidentId,resource_kind:'root_transport',resource_id:attachmentB }));
    expect(obligations).toContainEqual(expect.objectContaining({ participant_host_id:hostB,participant_local_incident_id:b.incidentId,resource_kind:'git_project_quota',resource_id:projectId }));

    const [volume] = await pg`SELECT write_locked,juicefs_quota_recovery_incident_id,juicefs_quota_recovery_lease_id,juicefs_quota_recovery_operation_id FROM volumes WHERE id=${volumeId}`;
    expect(volume).toEqual({ write_locked:false,juicefs_quota_recovery_incident_id:null,juicefs_quota_recovery_lease_id:null,juicefs_quota_recovery_operation_id:null });
    const attachments = await pg`SELECT id,state,attach_epoch FROM volume_attachments WHERE volume_id=${volumeId} ORDER BY id`;
    expect(Array.from(attachments)).toEqual([{ id:attachmentA,state:'attached',attach_epoch:4 }, { id:attachmentB,state:'attached',attach_epoch:5 }]);
    const [project] = await pg`SELECT quota_repair_incident_id,quota_repair_lease_id,quota_repair_operation_id FROM juicefs_git_projects WHERE id=${projectId}`;
    expect(project).toEqual({ quota_repair_incident_id:null,quota_repair_lease_id:null,quota_repair_operation_id:null });
    const [epoch] = await pg`SELECT incident_id,source_host_id,state,quota_recovery_manifest_complete,root_transport_recovery_manifest_complete,git_quota_recovery_manifest_complete FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
    expect(epoch).toEqual({ incident_id:a.incidentId,source_host_id:hostA,state:'manual_required',quota_recovery_manifest_complete:false,root_transport_recovery_manifest_complete:false,git_quota_recovery_manifest_complete:false });
  } finally {
    await pg`DELETE FROM juicefs_filesystem_recovery_resource_obligations WHERE organization_id=${orgId}`;
    await pg`DELETE FROM juicefs_git_projects WHERE org_id=${orgId}`;
    await pg`DELETE FROM volumes WHERE org_id=${orgId}`;
    await pg`DELETE FROM sandboxes WHERE id IN (${sandboxA},${sandboxB})`;
    await pg`DELETE FROM templates WHERE id=${templateId}`;
    await cleanupOrg(pg, orgId);
  }
});
