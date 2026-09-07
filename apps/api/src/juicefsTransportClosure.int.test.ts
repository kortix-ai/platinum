import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { juicefsRecoveryAdminRoute } from './api/juicefsRecoveryAdmin';
import { flushAudit } from './audit';
import { admitJuicefsTransportClosure, dispatchJuicefsTransportClosure, reconcileJuicefsTransportClosure, supersedeJuicefsTransportClosure } from './juicefsTransportClosure';
import { dispatchPendingJuicefsFilesystemRecoveryIncidentAcks, finalizeJuicefsFilesystemRecoveryEpoch } from './juicefsQuotaRecovery';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeHost, makeHostCommand } from './test/factories';

let pg: ReturnType<typeof postgres>, source: string, peer: string;
let n = 0; const id = (kind: string) => `jftc_${kind}_${process.pid}_${n++}`;
const fingerprint = 'a'.repeat(64), empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
let incident: string, lease: string;
const boot = 'boot_current', agent = 'agent_current', mount = '7', fsUuid = '123e4567-e89b-12d3-a456-426614174000';
const previousEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;

function adminApp(role: 'admin' | 'member' = 'admin') {
  const app = new Hono();
  app.use('*', async (c: any, next) => { c.set('auth', { role, orgId: null, apiKeyId: null }); await next(); });
  app.route('/v1/admin', juicefsRecoveryAdminRoute);
  return app;
}

beforeAll(async () => {
  if (!DB_READY) return;
  process.env.PT_JUICEFS_ENVIRONMENT = 'development';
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
  if (previousEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = previousEnvironment;
  if (!pg) return;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE source_host_id=${source}`;
  await pg`DELETE FROM juicefs_transport_closures WHERE source_host_id=${source}`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${source},${peer})`;
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id IN (${source},${peer})`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace='development' AND config_fingerprint=${fingerprint}`;
  await pg`DELETE FROM hosts WHERE id IN (${source},${peer})`; await pg.end();
});

function proof(c: any, hostId: string, status: 'proved' | 'released', digest = 'b'.repeat(64)) {
  return { closureId:c.id,fleetDigest:c.fleet_digest,...(c.closure_proof_digest ? { closureProofDigest:c.closure_proof_digest } : {}),namespaceFingerprint:fingerprint,filesystemUuid:fsUuid,originalIncidentId:incident,sourceHostId:source,recoveryLeaseId:lease,
    previousRootGeneration:'1',rootGeneration:'2',agentGeneration:'3',executingHostId:hostId,status,bootId:boot,agentId:agent,currentRootHostId:source,localMountGeneration:mount,activeFence:status === 'proved',durableGlobalAdmissionFence:status === 'proved',fullPhysicalEmptyInventory:true,proofDigest:digest };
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

dbTest('pending bootstrap or join command blocks closure admission before any closure row is created', async () => {
  const bootstrap = await makeHostCommand(pg, { hostId: source }, { op: 'volume.juicefs_bootstrap', status: 'pending' });
  await expect(admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease })).rejects.toMatchObject({ code:'juicefs_transport_closure_fleet_unstable' });
  expect(await pg`SELECT id FROM juicefs_transport_closures WHERE incident_id=${incident}`).toHaveLength(0);
  await pg`UPDATE host_commands SET status='done',finished_at=now() WHERE id=${bootstrap}`;
  const join = await makeHostCommand(pg, { hostId: peer }, { op: 'volume.juicefs_join', status: 'in_progress' });
  await expect(admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease })).rejects.toMatchObject({ code:'juicefs_transport_closure_fleet_unstable' });
  expect(await pg`SELECT id FROM juicefs_transport_closures WHERE incident_id=${incident}`).toHaveLength(0);
  await pg`UPDATE host_commands SET status='done',finished_at=now() WHERE id=${join}`;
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

dbTest('pre-ACK supersede retires the complete attempt, waits for every host, and creates a fresh command generation', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  expect(await dispatchJuicefsTransportClosure()).toBe(2);
  const [first] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  await prove(first); expect(await reconcileJuicefsTransportClosure()).toBe(1);
  await freeze(first); // All freeze receipts are durable, but source ACK has not yet been bound/queued.
  const [freezing] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const firstProves = freezing!.commands as Record<string,string>;
  const firstFreezes = freezing!.freeze_commands as Record<string,string>;
  const oldStatusId = await makeHostCommand(pg, { hostId: source }, { op: 'volume.juicefs_status', status: 'done' });
  await pg`UPDATE juicefs_transport_closures SET status_commands=${pg.json({ [`prove:${source}`]:oldStatusId })} WHERE id=${closure.id}`;

  const superseded = await supersedeJuicefsTransportClosure({ closureId:closure.id, incidentId:incident, sourceHostId:source, leaseId:lease });
  expect(superseded.aggregate).toBe(freezing!.closure_proof_digest);
  expect(await dispatchJuicefsTransportClosure()).toBe(2);
  let [pending] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const retire = pending!.supersede_commands as Record<string,string>;
  await pg`UPDATE host_commands SET status='done',result=${pg.json(proof(pending,source,'proved'))},finished_at=now() WHERE id=${retire[source]}`;
  expect(await reconcileJuicefsTransportClosure()).toBe(0); // One receipt can never retire a fleet attempt.
  pending = (await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`)[0];
  expect(pending!.state).toBe('superseding');
  expect(pending!.commands).toEqual(firstProves);
  await pg`UPDATE host_commands SET status='done',result=${pg.json(proof(pending,peer,'proved'))},finished_at=now() WHERE id=${retire[peer]}`;
  expect(await reconcileJuicefsTransportClosure()).toBe(1);

  let [reproving] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(reproving).toMatchObject({ state:'proving',commands:{},freeze_commands:{},status_commands:{},closure_proof_digest:null });
  const history = reproving!.attempt_history as any[];
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ aggregate:freezing!.closure_proof_digest,proofs:{ [source]:{ agentId:agent },[peer]:{ agentId:agent } },frozenProofs:{ [source]:{ activeFence:true },[peer]:{ activeFence:true } } });
  expect(await dispatchJuicefsTransportClosure()).toBe(2);
  reproving = (await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`)[0];
  const secondProves = reproving!.commands as Record<string,string>;
  for (const hostId of [source,peer]) {
    const [oldCommand] = await pg`SELECT payload FROM host_commands WHERE id=${firstProves[hostId]}`;
    const [newCommand] = await pg`SELECT payload FROM host_commands WHERE id=${secondProves[hostId]}`;
    expect((newCommand!.payload as any).operationId).not.toBe((oldCommand!.payload as any).operationId);
  }
  // Late results from the retired prove/freeze/status records are not referenced
  // by the new maps and cannot advance it or reopen any fence.
  await pg`UPDATE host_commands SET result=${pg.json(proof(freezing,source,'proved'))},finished_at=now() WHERE id IN (${firstProves[source]},${firstFreezes[source]},${oldStatusId})`;
  expect(await reconcileJuicefsTransportClosure()).toBe(0);
  let [stillReproving] = await pg`SELECT state,commands,closure_proof_digest FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(stillReproving).toMatchObject({ state:'proving',commands:secondProves,closure_proof_digest:null });
  await prove(reproving, false); // New host-shaped witnesses are filled below with a distinct generation digest.
  for (const hostId of [source,peer]) await pg`UPDATE host_commands SET result=${pg.json(proof(reproving,hostId,'proved','c'.repeat(64)))},finished_at=now() WHERE id=${secondProves[hostId]}`;
  expect(await reconcileJuicefsTransportClosure()).toBe(1);
  const [newFreezing] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(newFreezing!.closure_proof_digest).not.toBe(freezing!.closure_proof_digest);
});

dbTest('admin supersede route authenticates, binds the exact closure tuple, audits, and replays one pre-ACK action', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  await dispatchJuicefsTransportClosure();
  const [first] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  await prove(first); expect(await reconcileJuicefsTransportClosure()).toBe(1);
  await freeze(first);
  const body = { incident_id:incident, source_host_id:source, lease_id:lease };
  const denied = await adminApp('member').request(`/v1/admin/juicefs/filesystem-recovery/transport-closure/${closure.id}/supersede`, {
    method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(body),
  });
  expect(denied.status).toBe(403);
  const mismatch = await adminApp().request(`/v1/admin/juicefs/filesystem-recovery/transport-closure/${closure.id}/supersede`, {
    method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify({ ...body, lease_id:`wrong_${lease}` }),
  });
  expect(mismatch.status).toBe(409);
  expect((await mismatch.json() as any).code).toBe('juicefs_transport_closure_identity_changed');
  const accepted = await adminApp().request(`/v1/admin/juicefs/filesystem-recovery/transport-closure/${closure.id}/supersede`, {
    method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(body),
  });
  expect(accepted.status).toBe(202);
  const action = await accepted.json() as { closure: { id:string; aggregate:string; hosts:string[]; replay:boolean } };
  expect(action.closure).toMatchObject({ id:closure.id, hosts:[source,peer], replay:false });
  const replay = await adminApp().request(`/v1/admin/juicefs/filesystem-recovery/transport-closure/${closure.id}/supersede`, {
    method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(body),
  });
  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual({ closure:{ ...action.closure, replay:true } });
  const [stored] = await pg`SELECT state,attempt_history FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(stored).toMatchObject({ state:'superseding' });
  expect(stored!.attempt_history).toHaveLength(1);
  await flushAudit();
  const audit = await pg`SELECT action,resource_type,resource_id,metadata FROM audit_events
    WHERE action='juicefs.transport_closure_supersede' AND resource_id=${closure.id} ORDER BY created_at DESC LIMIT 1`;
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ action:'juicefs.transport_closure_supersede', resource_type:'juicefs_transport_closure', resource_id:closure.id,
    metadata:expect.objectContaining({ incident_id:incident, source_host_id:source, lease_id:lease }) });
});

dbTest('an uncertain source ACK command irrevocably rejects supersession', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  await dispatchJuicefsTransportClosure();
  const [first] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  await prove(first); await reconcileJuicefsTransportClosure(); await freeze(first);
  const [freezing] = await pg`SELECT closure_proof_digest,state FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(freezing).toMatchObject({ state:'freezing' });
  const uncertainAck = await makeHostCommand(pg, { hostId: source }, { op: 'volume.juicefs_root_recovery_ack', status: 'in_progress' });
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET incident_ack_command_id=${uncertainAck} WHERE incident_id=${incident}`;
  await expect(supersedeJuicefsTransportClosure({ closureId:closure.id, incidentId:incident, sourceHostId:source, leaseId:lease })).rejects.toMatchObject({ code:'juicefs_transport_closure_supersede_forbidden' });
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
  expect([...releases]).toEqual([]);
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
  expect(lookup!.payload).toMatchObject({ kind:'juicefs_transport_closure',commandOp:'volume.juicefs_transport_closure',originalOperationId:`${c.id}_1_${source}_prove` });
  await pg`UPDATE host_commands SET status='failed',finished_at=now() WHERE id=${lookupId}`;
  expect(await reconcileJuicefsTransportClosure()).toBe(0);
  const [cleared] = await pg`SELECT state,status_commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(cleared!.state).toBe('proving'); expect((cleared!.status_commands as Record<string,string>)[`prove:${source}`]).toBeUndefined();
  expect(await reconcileJuicefsTransportClosure()).toBe(0);
  const [reissued] = await pg`SELECT status_commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const secondLookup=(reissued!.status_commands as Record<string,string>)[`prove:${source}`]; expect(secondLookup).toBeTruthy(); expect(secondLookup).not.toBe(lookupId);
  const [secondPayload] = await pg`SELECT payload FROM host_commands WHERE id=${secondLookup}`;
  expect(secondPayload!.payload).toEqual(lookup!.payload);
  await pg`UPDATE host_commands SET status='done',result=${pg.json({ kind:'juicefs_transport_closure',commandOp:'volume.juicefs_transport_closure',operationId:`${c.id}_1_${source}_prove`,state:'succeeded',result:proof(c,source,'proved') })},finished_at=now() WHERE id=${secondLookup}`;
  await pg`UPDATE hosts SET juicefs_transport_closure_id=${c.id},juicefs_transport_closure_fleet_digest=${c.fleet_digest},juicefs_transport_closure_state='proved',juicefs_transport_closure_active_fence=true,last_heartbeat=now() WHERE id=${source}`;
  expect(await reconcileJuicefsTransportClosure()).toBe(1);
  const repeated = await pg`SELECT id FROM host_commands WHERE host_id=${source} AND op='volume.juicefs_transport_closure' AND payload->>'action'='prove'`;
  expect(repeated).toHaveLength(1);
});

dbTest('a failed release-status cleanup is retried only through the exact released status payload', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  await dispatchJuicefsTransportClosure(); const [proved] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  await proveAndFreeze(proved);
  await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks();
  const [ack] = await pg`SELECT id,payload FROM host_commands WHERE id=(SELECT incident_ack_command_id FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incident})`;
  await pg`UPDATE host_commands SET status='done',result=${pg.json({ ...(ack!.payload as object), acknowledged:true })},finished_at=now() WHERE id=${ack!.id}`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  const [releasing] = await pg`SELECT * FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const releases = releasing!.release_commands as Record<string,string>;
  await pg`UPDATE host_commands SET status='failed',finished_at=now() WHERE id=${releases[source]}`;
  await pg`UPDATE host_commands SET status='done',result=${pg.json(proof(releasing,peer,'released'))},finished_at=now() WHERE id=${releases[peer]}`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  let [after] = await pg`SELECT state,status_commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(after!.state).toBe('releasing');
  const first = (after!.status_commands as Record<string,string>)[`release:${source}`]; expect(first).toBeTruthy();
  const [firstStatus] = await pg`SELECT payload FROM host_commands WHERE id=${first}`;
  expect(firstStatus!.payload).toMatchObject({ kind:'juicefs_transport_closure',commandOp:'volume.juicefs_transport_closure',action:'release',originalIncidentId:incident,originalOperationId:`${releasing!.id}_1_${source}_release` });
  await pg`UPDATE host_commands SET status='failed',finished_at=now() WHERE id=${first}`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  [after] = await pg`SELECT state,status_commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(after!.state).toBe('releasing'); expect((after!.status_commands as Record<string,string>)[`release:${source}`]).toBeUndefined();
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  const [retried] = await pg`SELECT status_commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const second = (retried!.status_commands as Record<string,string>)[`release:${source}`]; expect(second).toBeTruthy(); expect(second).not.toBe(first);
  const [secondStatus] = await pg`SELECT payload FROM host_commands WHERE id=${second}`;
  expect(secondStatus!.payload).toEqual(firstStatus!.payload);
  await pg`UPDATE host_commands SET status='done',result=${pg.json({ kind:'juicefs_transport_closure',commandOp:'volume.juicefs_transport_closure',operationId:`${releasing!.id}_1_${source}_release`,state:'succeeded',result:proof(releasing,source,'released') })},finished_at=now() WHERE id=${second}`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(true);
  const [completed] = await pg`SELECT state FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(completed!.state).toBe('released');
});

dbTest('a terminally failed prove is re-issued, bounded, and recorded rather than stranding the closure', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  expect(await dispatchJuicefsTransportClosure()).toBe(2);
  const [dispatched] = await pg`SELECT commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const first = { ...(dispatched!.commands as Record<string,string>) };

  // A live command still blocks its host: only an explicit failure reopens it.
  expect(await dispatchJuicefsTransportClosure()).toBe(0);
  await pg`UPDATE host_commands SET status='done' WHERE id=${first[peer]}`;
  expect(await dispatchJuicefsTransportClosure()).toBe(0);

  // The source's only attempt fails the way a host does when its runtime
  // client is not yet rolled. Before this was retryable the closure sat in
  // 'proving' forever, polling a receipt no one would write.
  await pg`UPDATE host_commands SET status='failed',error_message='JuiceFS command failed',finished_at=now() WHERE id=${first[source]}`;
  expect(await dispatchJuicefsTransportClosure()).toBe(1);

  const [reissued] = await pg`SELECT commands, attempt_history, state FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const commands = reissued!.commands as Record<string,string>;
  expect(reissued!.state).toBe('proving');
  expect(commands[source]).not.toBe(first[source]);
  expect(commands[peer]).toBe(first[peer]);          // an unrelated host is untouched
  const history = reissued!.attempt_history as Record<string, unknown>[];
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ hostId: source, action: 'prove', commandId: first[source], supersededBy: commands[source] });

  // The retry is bounded: a host that can never prove stops being re-issued.
  let last = commands[source];
  for (let i = 0; i < 8; i++) {
    await pg`UPDATE host_commands SET status='failed',finished_at=now() WHERE id=${last}`;
    await dispatchJuicefsTransportClosure();
    const [row] = await pg`SELECT commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
    last = (row!.commands as Record<string,string>)[source];
  }
  const [capped] = await pg`SELECT attempt_history FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect((capped!.attempt_history as unknown[]).length).toBeLessThanOrEqual(5);

});

dbTest('re-admitting a manual closure reopens it as a fresh generation instead of blocking the incident forever', async () => {
  const closure = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  expect(await dispatchJuicefsTransportClosure()).toBe(2);
  const [dispatched] = await pg`SELECT commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const dead = { ...(dispatched!.commands as Record<string,string>) };

  // Drive it to the terminal state the way a rejected proof does.
  await pg`UPDATE juicefs_transport_closures SET state='manual_required' WHERE id=${closure.id}`;
  expect(await dispatchJuicefsTransportClosure()).toBe(0);   // terminal: never dispatched again

  const reopened = await admitJuicefsTransportClosure({ incidentId:incident,sourceHostId:source,leaseId:lease });
  expect(reopened.id).toBe(closure.id);                       // the incident unique index keeps one row
  expect(reopened.state).toBe('superseding');   // retires the host journals first
  expect(reopened.commands).toEqual({});                      // no inherited commands
  expect(reopened.proofs).toEqual({});
  expect(reopened.closureProofDigest).toBeNull();
  expect(reopened.attemptHistory).toHaveLength(1);
  expect(reopened.attemptHistory[0]).toMatchObject({ action: 'readmit', fromState: 'manual_required', commands: dead });

  // The supersede round retires each host journal, then the handler clears the
  // command set and moves the closure to proving on its own.
  expect(await dispatchJuicefsTransportClosure()).toBe(2);
  const [sup] = await pg`SELECT supersede_commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  const supCommands = sup!.supersede_commands as Record<string,string>;
  for (const hostId of [source,peer]) {
    await pg`UPDATE host_commands SET status='done',result=${pg.json(proof({ ...closure, fleet_digest:(closure as any).fleetDigest }, hostId,'proved'))},finished_at=now() WHERE id=${supCommands[hostId]}`;
  }
  expect(await reconcileJuicefsTransportClosure()).toBe(1);
  const [afterSupersede] = await pg`SELECT state, commands FROM juicefs_transport_closures WHERE id=${closure.id}`;
  expect(afterSupersede!.state).toBe('proving');
  expect(afterSupersede!.commands).toEqual({});
});
