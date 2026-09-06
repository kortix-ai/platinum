import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { admitJuicefsTransportClosure, dispatchJuicefsTransportClosure, reconcileJuicefsTransportClosure } from './juicefsTransportClosure';
import { dispatchPendingJuicefsFilesystemRecoveryIncidentAcks, finalizeJuicefsFilesystemRecoveryEpoch } from './juicefsQuotaRecovery';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeHost } from './test/factories';

let pg: ReturnType<typeof postgres>, source: string, peer: string;
let n = 0; const id = (kind: string) => `jftc_${kind}_${process.pid}_${n++}`;
const fingerprint = 'a'.repeat(64), empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
let incident: string, lease: string;
const boot = 'boot_current', agent = 'agent_current', mount = '7', fsUuid = '123e4567-e89b-12d3-a456-426614174000';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); source = await makeHost(pg, { state: 'ready' }); peer = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET juicefs_transport_closure_v=1,juicefs_transport_closure_boot_id=${boot},juicefs_transport_closure_agent_id=${agent},juicefs_transport_closure_root_host_id=${source},juicefs_transport_closure_previous_root_generation='1',juicefs_transport_closure_root_generation='2',juicefs_transport_closure_local_mount_generation=${mount},juicefs_transport_closure_filesystem_uuid=${fsUuid},last_heartbeat=now() WHERE id IN (${source},${peer})`;
  await pg`INSERT INTO juicefs_filesystem_bootstraps(namespace,bootstrap_config_fingerprint,config_fingerprint,storage_identity_hash,filesystem_name,filesystem_uuid,state)
    VALUES('development',${fingerprint},${fingerprint},${fingerprint},${id('fs')},'123e4567-e89b-12d3-a456-426614174000','ready')`;
  await pg`INSERT INTO juicefs_host_enrollments(namespace,host_id,operation_id,state,completed_at) VALUES
    ('development',${source},${id('enroll')},'succeeded',now()),('development',${peer},${id('enroll')},'succeeded',now())`;
});
beforeEach(async () => {
  if (!pg) return;
  await pg`UPDATE hosts SET state='ready',juicefs_transport_closure_v=1,juicefs_transport_closure_boot_id=${boot},juicefs_transport_closure_agent_id=${agent},juicefs_transport_closure_root_host_id=${source},juicefs_transport_closure_previous_root_generation='1',juicefs_transport_closure_root_generation='2',juicefs_transport_closure_local_mount_generation=${mount},juicefs_transport_closure_filesystem_uuid=${fsUuid},juicefs_transport_closure_id=null,juicefs_transport_closure_fleet_digest=null,juicefs_transport_closure_state=null,juicefs_transport_closure_active_fence=null,last_heartbeat=now() WHERE id IN (${source},${peer})`;
  incident=id('incident'); lease=id('lease');
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs(namespace,incident_id,source_host_id,lease_id,state,roots_fenced_at,previous_root_generation,root_generation,agent_generation,
    attachment_manifest_complete,git_manifest_complete,quota_recovery_manifest_complete,root_transport_recovery_manifest_complete,git_quota_recovery_manifest_complete,
    quota_recovery_count,root_transport_recovery_count,git_quota_recovery_count,quota_recovery_digest,root_transport_recovery_digest,git_quota_recovery_digest)
    VALUES('development',${incident},${source},${lease},'reattaching',now(),'1','2','3',false,false,false,false,false,0,0,0,${empty},${empty},${empty})`;
});
afterEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incident}`;
  await pg`DELETE FROM juicefs_transport_closures WHERE incident_id=${incident}`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${source},${peer})`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE source_host_id=${source}`;
  await pg`DELETE FROM juicefs_transport_closures WHERE source_host_id=${source}`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${source},${peer})`;
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id IN (${source},${peer})`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace='development' AND config_fingerprint=${fingerprint}`;
  await pg`DELETE FROM hosts WHERE id IN (${source},${peer})`; await pg.end();
});

function proof(c: any, hostId: string, status: 'proved' | 'released') {
  return { closureId:c.id,fleetDigest:c.fleet_digest,...(c.closure_proof_digest ? { closureProofDigest:c.closure_proof_digest } : {}),namespaceFingerprint:fingerprint,filesystemUuid:fsUuid,originalIncidentId:incident,sourceHostId:source,recoveryLeaseId:lease,
    previousRootGeneration:'1',rootGeneration:'2',agentGeneration:'3',executingHostId:hostId,status,bootId:boot,agentId:agent,currentRootHostId:source,localMountGeneration:mount,activeFence:status === 'proved',durableGlobalAdmissionFence:status === 'proved',fullPhysicalEmptyInventory:true,proofDigest:'b'.repeat(64) };
}
async function prove(c: any, foreign = false) {
  const commands = c.commands as Record<string,string>;
  for (const hostId of [source,peer]) {
    await pg`UPDATE host_commands SET status='done',result=${pg.json(proof(c, foreign && hostId === peer ? source : hostId,'proved'))},finished_at=now() WHERE id=${commands[hostId]}`;
    await pg`UPDATE hosts SET juicefs_transport_closure_id=${c.id},juicefs_transport_closure_fleet_digest=${c.fleet_digest},juicefs_transport_closure_state='proved',juicefs_transport_closure_active_fence=true,last_heartbeat=now() WHERE id=${hostId}`;
  }
}
async function freeze(c: any, omit = false, wrong = false) {
  expect(await dispatchJuicefsTransportClosure()).toBe(2);
  const [fresh] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${c.id}`;
  const commands = fresh!.freeze_commands as Record<string,string>;
  for (const hostId of [source,peer]) {
    if (omit && hostId === peer) continue;
    const receipt = proof(fresh, hostId, 'proved');
    if (wrong && hostId === peer) receipt.closureProofDigest = 'd'.repeat(64);
    await pg`UPDATE host_commands SET status='done',result=${pg.json(receipt)},finished_at=now() WHERE id=${commands[hostId]}`;
  }
}
async function proveAndFreeze(c: any) {
  await prove(c); expect(await reconcileJuicefsTransportClosure()).toBe(1);
  await freeze(c); expect(await reconcileJuicefsTransportClosure()).toBe(1);
}

dbTest('two-host closure preserves false manifest, binds final ACK, and requires every release', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  expect(await dispatchJuicefsTransportClosure()).toBe(2);
  const [c] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`; await prove(c);
  expect(await reconcileJuicefsTransportClosure()).toBe(1);
  const [beforeFreeze] = await pg`SELECT transport_closure_id FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incident}`;
  expect(beforeFreeze!.transport_closure_id).toBeNull();
  await freeze(c); expect(await reconcileJuicefsTransportClosure()).toBe(1);
  const [bound] = await pg`SELECT root_transport_recovery_manifest_complete,root_transport_recovery_count,root_transport_recovery_digest,transport_closure_id,transport_closure_fleet_digest,transport_closure_proof_digest FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incident}`;
  expect(bound).toMatchObject({ root_transport_recovery_manifest_complete:false,root_transport_recovery_count:'0',root_transport_recovery_digest:empty,transport_closure_id:closure.id });
  expect(bound!.transport_closure_fleet_digest).toBe(closure.fleetDigest); expect(bound!.transport_closure_proof_digest).toMatch(/^[a-f0-9]{64}$/);
  expect(await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks()).toBe(1);
  const [ack] = await pg`SELECT id,payload FROM host_commands WHERE id=(SELECT incident_ack_command_id FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incident})`;
  expect(ack!.payload).toMatchObject({ closureId:closure.id,fleetDigest:closure.fleetDigest,closureProofDigest:bound!.transport_closure_proof_digest,rootTransportRecoveryManifestComplete:false,rootTransportRecoveryCount:0,rootTransportRecoveryDigest:empty });
  await pg`UPDATE host_commands SET status='done',result=${pg.json({ ...(ack!.payload as object), acknowledged:true })},finished_at=now() WHERE id=${ack!.id}`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  const [releasing] = await pg`SELECT state,release_commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(releasing!.state).toBe('releasing');
  const releases=releasing!.release_commands as Record<string,string>;
  const [releaseClosure] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  await pg`UPDATE host_commands SET status='done',result=${pg.json(proof(releaseClosure,source,'released'))},finished_at=now() WHERE id=${releases[source]}`;
  // A normal post-release heartbeat clears active closure state.  The finalizer
  // must continue from the durable receipt/journal, not re-run the pre-ACK gate.
  await pg`UPDATE hosts SET juicefs_transport_closure_id=null,juicefs_transport_closure_fleet_digest=null,juicefs_transport_closure_state='released',juicefs_transport_closure_active_fence=false,last_heartbeat=now() WHERE id=${source}`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  await pg`UPDATE host_commands SET status='done',result=${pg.json(proof(releaseClosure,peer,'released'))},finished_at=now() WHERE id=${releases[peer]}`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(true);
  const [done] = await pg`SELECT state FROM juicefs_transport_closures WHERE id=${closure.id}`; expect(done!.state).toBe('released');
});

dbTest('missing or foreign host proof never binds a closure', async () => {
  await pg`UPDATE hosts SET juicefs_transport_closure_v=0 WHERE id=${peer}`;
  await expect(admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease })).rejects.toMatchObject({ code:'juicefs_transport_closure_fleet_unstable' });
  await pg`UPDATE hosts SET juicefs_transport_closure_v=1,last_heartbeat=now() WHERE id=${peer}`;
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  await dispatchJuicefsTransportClosure(); const [c] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  await prove(c, true); await pg`UPDATE host_commands SET status='pending',result=null WHERE id=${(c.commands as Record<string,string>)[source]}`;
  expect(await reconcileJuicefsTransportClosure()).toBe(0);
  const [epoch] = await pg`SELECT transport_closure_id FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incident}`;
  expect(epoch!.transport_closure_id).toBeNull();
});

dbTest('source ACK stays blocked until every exact freeze receipt is durable', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  await dispatchJuicefsTransportClosure(); const [c] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  await prove(c); expect(await reconcileJuicefsTransportClosure()).toBe(1);
  await freeze(c, true);
  expect(await reconcileJuicefsTransportClosure()).toBe(0);
  let [epoch] = await pg`SELECT transport_closure_id FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incident}`;
  expect(epoch!.transport_closure_id).toBeNull();
  const [freezing] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const id = (freezing!.freeze_commands as Record<string,string>)[peer];
  const receipt = proof(freezing, peer, 'proved'); receipt.closureProofDigest = 'd'.repeat(64);
  await pg`UPDATE host_commands SET status='done',result=${pg.json(receipt)},finished_at=now() WHERE id=${id}`;
  expect(await reconcileJuicefsTransportClosure()).toBe(0);
  epoch = (await pg`SELECT transport_closure_id FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incident}`)[0];
  expect(epoch!.transport_closure_id).toBeNull();
});

dbTest('current boot or root-generation drift refuses a previously proven closure ACK', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  await dispatchJuicefsTransportClosure(); const [c] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  await proveAndFreeze(c);
  await pg`UPDATE hosts SET juicefs_transport_closure_boot_id='boot_restarted',juicefs_transport_closure_root_generation='3',last_heartbeat=now() WHERE id=${peer}`;
  expect(await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks()).toBe(0);
  const [epoch] = await pg`SELECT state,transport_closure_id FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incident}`;
  expect(epoch).toMatchObject({ state:'manual_required',transport_closure_id:closure.id });
});

dbTest('release preflight leaves no orphan command when a later peer is unavailable', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  await dispatchJuicefsTransportClosure(); const [c] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  await proveAndFreeze(c);
  await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks();
  const [ack] = await pg`SELECT id,payload FROM host_commands WHERE id=(SELECT incident_ack_command_id FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incident})`;
  await pg`UPDATE host_commands SET status='done',result=${pg.json({ ...(ack!.payload as object), acknowledged:true })},finished_at=now() WHERE id=${ack!.id}`;
  // source sorts before peer and would have been enqueued first by the old loop.
  await pg`UPDATE hosts SET state='draining' WHERE id=${peer}`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  const [after] = await pg`SELECT state,release_commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(after).toMatchObject({ state:'acknowledged',release_commands:{} });
  const releases = await pg`SELECT id FROM host_commands WHERE op='volume.juicefs_transport_closure' AND payload->>'action'='release' AND host_id IN (${source},${peer})`;
  expect(releases).toEqual([]);
});

dbTest('a failed prove action is reconciled only through its exact status receipt', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  await dispatchJuicefsTransportClosure(); const [c] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const commands = c.commands as Record<string,string>;
  await pg`UPDATE host_commands SET status='failed',finished_at=now() WHERE id=${commands[source]}`;
  await pg`UPDATE host_commands SET status='done',result=${pg.json(proof(c,peer,'proved'))},finished_at=now() WHERE id=${commands[peer]}`;
  await pg`UPDATE hosts SET juicefs_transport_closure_id=${c.id},juicefs_transport_closure_fleet_digest=${c.fleet_digest},juicefs_transport_closure_state='proved',juicefs_transport_closure_active_fence=true,last_heartbeat=now() WHERE id=${peer}`;
  expect(await reconcileJuicefsTransportClosure()).toBe(0);
  const [queued] = await pg`SELECT status_commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const lookupId=(queued!.status_commands as Record<string,string>)[`prove:${source}`]; expect(lookupId).toBeTruthy();
  const [lookup] = await pg`SELECT payload FROM host_commands WHERE id=${lookupId}`;
  expect(lookup!.payload).toMatchObject({ kind:'juicefs_transport_closure',commandOp:'volume.juicefs_transport_closure',originalOperationId:`${c.id}_${source}_prove` });
  await pg`UPDATE host_commands SET status='done',result=${pg.json({ kind:'juicefs_transport_closure',commandOp:'volume.juicefs_transport_closure',operationId:`${c.id}_${source}_prove`,state:'succeeded',result:proof(c,source,'proved') })},finished_at=now() WHERE id=${lookupId}`;
  await pg`UPDATE hosts SET juicefs_transport_closure_id=${c.id},juicefs_transport_closure_fleet_digest=${c.fleet_digest},juicefs_transport_closure_state='proved',juicefs_transport_closure_active_fence=true,last_heartbeat=now() WHERE id=${source}`;
  expect(await reconcileJuicefsTransportClosure()).toBe(1);
  const repeated = await pg`SELECT id FROM host_commands WHERE host_id=${source} AND op='volume.juicefs_transport_closure' AND payload->>'action'='prove'`;
  expect(repeated).toHaveLength(1);
});
