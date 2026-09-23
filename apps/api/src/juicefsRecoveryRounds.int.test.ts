import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import {
  advanceJuicefsFilesystemRecoveryReattach,
  advanceJuicefsFilesystemRecoveryRootFencing,
  certifyJuicefsFilesystemRecoveryHeartbeatIntake,
  juicefsFilesystemRecoveryHeartbeatIntakeToken,
  recordJuicefsFilesystemRecoveryIncident,
  recordJuicefsQuotaRecoverySignals,
  juicefsRecoveryRoundAllowsWork,
  sealJuicefsFilesystemRecoveryRound,
} from './juicefsQuotaRecovery';
import { DB_READY, dbTest, intPg } from './test/integration';
import { db } from './db/client';
import { juicefsFilesystemRecoveryEpochs } from './db/schema';
import { eq } from 'drizzle-orm';
import { cleanupOrg, makeHost, makeOrg } from './test/factories';

// Recovery fixtures below belong to Development; never rely on an ambient lane.
const priorDeploymentEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;
beforeAll(() => { process.env.PT_JUICEFS_ENVIRONMENT = 'development'; });
afterAll(() => {
  if (priorDeploymentEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = priorDeploymentEnvironment;
});

let pg: ReturnType<typeof postgres>;
let hostA = '', hostB = '';
const madeOrgs: string[] = [];
let sequence = 0;
const suffix = `${process.pid}_${Date.now().toString(36)}`;
const id = (kind: string) => `jffrr_${kind}_${suffix}_${sequence++}`;
const bootstrap = 'a'.repeat(64), config = 'b'.repeat(64), storage = 'c'.repeat(64);
const filesystemUuid = '550e8400-e29b-41d4-a716-446655440001';
const digest = (n: number) => n.toString(16).padStart(64, '0');

function incident(incidentId: string, generation = ['10', '11', '12']) {
  return {
    incidentId, previousRootGeneration:generation[0], rootGeneration:generation[1], agentGeneration:generation[2],
    quotaRecoveryManifestComplete:true, rootTransportRecoveryManifestComplete:true, gitQuotaRecoveryManifestComplete:true,
    quotaRecoveryCount:0, rootTransportRecoveryCount:0, gitQuotaRecoveryCount:0,
    quotaRecoveryDigest:digest(1), rootTransportRecoveryDigest:digest(2), gitQuotaRecoveryDigest:digest(3),
  };
}

async function observation(hostId: string, value: ReturnType<typeof incident> | null | undefined) {
  const intake = { rootIncidentReported:value !== undefined, incident:value ?? null, quotaSignals:[], rootSignals:[], gitSignals:[], gitManifestComplete:false };
  const root: Record<string, unknown> = value === undefined ? {} : {
    juicefsRootRecoveryObservation: { observedAt:new Date().toISOString(), reported:true, incident:value },
  };
  root.juicefsRecoveryIntake = { token:juicefsFilesystemRecoveryHeartbeatIntakeToken(intake), completedToken:null };
  await pg`UPDATE hosts SET metadata=${pg.json(root as any)}, last_heartbeat=now(), state='ready' WHERE id=${hostId}`;
}

const certifyObservation = (hostId: string, value: ReturnType<typeof incident> | null | undefined) =>
  certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostId, { rootIncidentReported:value !== undefined, incident:value ?? null, quotaSignals:[], rootSignals:[], gitSignals:[], gitManifestComplete:false });

async function reset() {
  await pg`DELETE FROM juicefs_filesystem_recovery_round_observations`;
  await pg`DELETE FROM juicefs_filesystem_recovery_rounds`;
  await pg`DELETE FROM juicefs_filesystem_recovery_resource_obligations`;
  await pg`DELETE FROM juicefs_filesystem_recovery_participants`;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${bootstrap}, ${config}, ${storage}, ${id('fs')}, ${filesystemUuid}, 'ready')`;
  hostA = await makeHost(pg, { state:'ready' }); hostB = await makeHost(pg, { state:'ready' });
  await pg`INSERT INTO juicefs_host_enrollments(namespace,host_id,operation_id,state) VALUES
    ('development',${hostA},${id('enroll')},'succeeded'), ('development',${hostB},${id('enroll')},'succeeded')`;
});

afterAll(async () => {
  if (!pg) return;
  await reset();
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id IN (${hostA},${hostB})`;
  await pg`DELETE FROM hosts WHERE id IN (${hostA},${hostB})`;
  for (const orgId of madeOrgs) {
    await pg`DELETE FROM juicefs_volume_operations WHERE org_id=${orgId}`;
    await pg`DELETE FROM volumes WHERE org_id=${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace='development' AND bootstrap_config_fingerprint=${bootstrap}`;
  await pg.end();
});

async function quotaObservation(hostId: string, value: ReturnType<typeof incident> | null, quotaSignals: any[]) {
  const intake = { rootIncidentReported:true, incident:value, quotaSignals, rootSignals:[], gitSignals:[], gitManifestComplete:false };
  await pg`UPDATE hosts SET metadata=${pg.json({
    juicefsRootRecoveryObservation: { observedAt:new Date().toISOString(), reported:true, incident:value },
    juicefsRecoveryIntake: { token:juicefsFilesystemRecoveryHeartbeatIntakeToken(intake), completedToken:null },
  })}, last_heartbeat=now(), state='ready' WHERE id=${hostId}`;
  return intake as any;
}

dbTest('A complete / B pending observation cannot seal or begin root work', async () => {
  await reset();
  const a = incident(id('a'));
  await observation(hostA, a);
  await observation(hostB, undefined); // omitted heartbeat recovery answer is unknown, not healthy
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  expect(await certifyObservation(hostA, a)).toBe(true);
  expect(await certifyObservation(hostB, undefined)).toBe(false);
  expect(await advanceJuicefsFilesystemRecoveryRootFencing()).toBe(0);
  const rounds = await pg`SELECT id FROM juicefs_filesystem_recovery_rounds`;
  expect(rounds).toHaveLength(0);

  await observation(hostB, null);
  expect(await certifyObservation(hostB, null)).toBe(true);
  expect(await advanceJuicefsFilesystemRecoveryRootFencing()).toBe(1);
  const [round] = await pg`SELECT state,work_issued_at FROM juicefs_filesystem_recovery_rounds`;
  expect(round).toMatchObject({ state:'sealed' });
  expect(round!.work_issued_at).not.toBeNull();
});

dbTest('an explicit healthy null incident is certified and seals with the source witness', async () => {
  await reset();
  const a = incident(id('healthy_null'));
  await observation(hostA, a);
  await observation(hostB, null);
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  expect(await certifyObservation(hostA, a)).toBe(true);
  expect(await certifyObservation(hostB, null)).toBe(true);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(true);
});

dbTest('a CP conservative journal arriving after an empty manifest remains raw audit evidence but never mutates the sealed source set', async () => {
  await reset();
  const orgId = await makeOrg(pg); madeOrgs.push(orgId);
  const source = incident(id('conservative_echo'));
  const volumeId = id('volume');
  const parentId = id('parent');
  await pg`INSERT INTO volumes(id,org_id,name,type,driver,size_gb,state,generation,inode_quota,storage_config_fingerprint,
    write_locked,juicefs_quota_recovery_state,juicefs_quota_recovery_incident_id,juicefs_quota_recovery_host_id,juicefs_quota_recovery_lease_id,juicefs_quota_recovery_operation_id,juicefs_quota_recovery_started_at)
    VALUES (${volumeId},${orgId},${volumeId},'shared','juicefs',1,'available',1,1000,${config},true,'quiescing',${source.incidentId},${hostA},'pending',${parentId},now())`;
  await observation(hostA, source); await observation(hostB, null);
  await recordJuicefsFilesystemRecoveryIncident(hostA, source);
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET state='repairing',roots_fenced_at=now() WHERE namespace='development'`;
  const [active] = await pg`SELECT lease_id FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  await pg`UPDATE volumes SET juicefs_quota_recovery_lease_id=${active!.lease_id} WHERE id=${volumeId}`;
  const expected = { conservative:true, volumeId, organizationId:orgId, volumeGeneration:1, quotaBytes:1024 ** 3, inodeQuota:1000,
    namespaceFingerprint:config, sourceHostId:hostA, quotaRepairIncidentId:source.incidentId, quotaRepairLeaseId:active!.lease_id,
    previousRootGeneration:'10', rootGeneration:'11', agentGeneration:'12' };
  await pg`INSERT INTO juicefs_volume_operations(id,org_id,volume_id,host_id,kind,idempotency_key,request_hash,state,expected)
    VALUES (${parentId},${orgId},${volumeId},${hostA},'quota_repair',${id('idem')},${digest(9)},'pending',${pg.json(expected)})`;
  expect(await certifyObservation(hostA, source)).toBe(true);
  expect(await certifyObservation(hostB, null)).toBe(true);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(true);
  const [sealed] = await pg`SELECT id,obligation_set_digest FROM juicefs_filesystem_recovery_rounds WHERE state='sealed'`;
  const signal = { volumeId, organizationId:orgId, volumeGeneration:'1', quotaBytes:1024 ** 3, inodeQuota:1000,
    incidentId:source.incidentId, previousRootGeneration:'10', rootGeneration:'11', agentGeneration:'12', state:'required' as const };
  const beforeInit = await quotaObservation(hostA, source, [signal]);
  await recordJuicefsQuotaRecoverySignals(hostA, [signal]);
  expect(await certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostA, beforeInit as any)).toBe(false);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(false);
  expect(Array.from(await pg`SELECT state,obligation_set_digest FROM juicefs_filesystem_recovery_rounds WHERE id=${sealed!.id}`))
    .toEqual([{ state:'sealed', obligation_set_digest:sealed!.obligation_set_digest }]);
  await pg`UPDATE juicefs_volume_operations SET result=${pg.json({ conservativeInit:true, incidentId:source.incidentId, quotaRepairLeaseId:active!.lease_id })} WHERE id=${parentId}`;
  const afterInit = await quotaObservation(hostA, source, [signal]);
  expect(await certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostA, afterInit as any)).toBe(true);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(true);
  expect(Array.from(await pg`SELECT state,obligation_set_digest FROM juicefs_filesystem_recovery_rounds WHERE id=${sealed!.id}`))
    .toEqual([{ state:'sealed', obligation_set_digest:sealed!.obligation_set_digest }]);

  // A persisted row is an echo only while both its CP provenance and current
  // resource fence remain exact.  Each negative intake gets its own token.
  await pg`UPDATE juicefs_volume_operations SET result=${pg.json({ conservativeInit:true, incidentId:source.incidentId, quotaRepairLeaseId:id('wrong_lease') })} WHERE id=${parentId}`;
  expect(await certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostA, await quotaObservation(hostA, source, [signal]))).toBe(false);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(false);
  await pg`UPDATE juicefs_volume_operations SET result=${pg.json({ conservativeInit:true, incidentId:source.incidentId, quotaRepairLeaseId:active!.lease_id })} WHERE id=${parentId}`;
  await pg`UPDATE volumes SET generation=2 WHERE id=${volumeId}`;
  expect(await certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostA, await quotaObservation(hostA, source, [signal]))).toBe(false);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(false);
  await pg`UPDATE volumes SET generation=1 WHERE id=${volumeId}`;
  expect(await certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostA, await quotaObservation(hostA, source, [signal]))).toBe(true);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(true);

  // ACKed local children are intentionally omitted from later host beats;
  // the raw row survives, while the effective original-manifest digest does
  // not change.
  await pg`UPDATE volumes SET juicefs_quota_recovery_state='acknowledged' WHERE id=${volumeId}`;
  await pg`UPDATE juicefs_volume_operations SET result=${pg.json({ conservativeInit:true, incidentId:source.incidentId, quotaRepairLeaseId:active!.lease_id, acknowledged:true })} WHERE id=${parentId}`;
  expect(await certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostA, await quotaObservation(hostA, source, []))).toBe(true);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(true);
  expect(Array.from(await pg`SELECT state,obligation_set_digest FROM juicefs_filesystem_recovery_rounds WHERE id=${sealed!.id}`))
    .toEqual([{ state:'sealed', obligation_set_digest:sealed!.obligation_set_digest }]);
  expect(await pg`SELECT id FROM juicefs_filesystem_recovery_resource_obligations WHERE resource_id=${volumeId}`).toHaveLength(1);
});

dbTest('null quota, root, and Git declarations are refused without throwing', async () => {
  await reset();
  const a = incident(id('null_child_guard'));
  await observation(hostA, a);
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  for (const malformed of [
    { rootIncidentReported:true, incident:a, quotaSignals:[null], rootSignals:[], gitSignals:[], gitManifestComplete:false },
    { rootIncidentReported:true, incident:a, quotaSignals:[], rootSignals:[null], gitSignals:[], gitManifestComplete:false },
    { rootIncidentReported:true, incident:a, quotaSignals:[], rootSignals:[], gitSignals:[null], gitManifestComplete:false },
  ]) expect(await certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostA, malformed as any)).toBe(false);
});

dbTest('A/B captured incidents seal together; duplicate current observation is idempotent', async () => {
  await reset();
  const a = incident(id('a')), b = incident(id('b'), ['20', '21', '22']);
  await observation(hostA, a); await observation(hostB, b);
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  await recordJuicefsFilesystemRecoveryIncident(hostB, b);
  expect(await certifyObservation(hostA, a)).toBe(true);
  // B's root evidence is durable, but its same-beat child intake is still
  // pending. A must not seal the fleet from the root-only transaction.
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(false);
  expect(await certifyObservation(hostB, b)).toBe(true);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(true);
  const [round] = await pg`SELECT id,state,global_incident_id,recovery_lease_id,participant_set_digest FROM juicefs_filesystem_recovery_rounds`;
  expect(round).toMatchObject({ state:'sealed',global_incident_id:a.incidentId });
  const members = await pg`SELECT host_id,incident FROM juicefs_filesystem_recovery_round_observations WHERE round_id=${round!.id} ORDER BY host_id`;
  expect(members).toHaveLength(2);
  expect(members).toContainEqual({ host_id:hostA,incident:a });
  expect(members).toContainEqual({ host_id:hostB,incident:b });

  // A later heartbeat carrying the same semantic answer changes only
  // freshness, not the sealed set or its digest.
  await observation(hostB, b);
  await recordJuicefsFilesystemRecoveryIncident(hostB, b);
  expect(await certifyObservation(hostB, b)).toBe(true);
  const replay = await pg`SELECT id,state,participant_set_digest FROM juicefs_filesystem_recovery_rounds ORDER BY round_number`;
  expect(Array.from(replay)).toEqual([{ id:round!.id,state:'sealed',participant_set_digest:round!.participant_set_digest }]);

  // A changed B runtime tuple is not a new copy of its old evidence. It keeps
  // the original participant immutable and invalidates this pending round.
  const changedB = { ...b, rootGeneration:'99' };
  await observation(hostB, changedB);
  await recordJuicefsFilesystemRecoveryIncident(hostB, changedB);
  const [invalidated] = await pg`SELECT id,state,invalidation_reason FROM juicefs_filesystem_recovery_rounds`;
  expect(invalidated).toEqual({ id:round!.id,state:'invalidated',invalidation_reason:'late_observation' });
  const [retained] = await pg`SELECT local_root_generation FROM juicefs_filesystem_recovery_participants WHERE host_id=${hostB} AND local_incident_id=${b.incidentId}`;
  expect(retained).toEqual({ local_root_generation:'21' });
});

dbTest('late B and same-host cooldown incidents invalidate but retain the issued round and block reattach', async () => {
  await reset();
  const a = incident(id('a'));
  await observation(hostA, a); await observation(hostB, null);
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  expect(await certifyObservation(hostA, a)).toBe(true);
  expect(await certifyObservation(hostB, null)).toBe(true);
  expect(await advanceJuicefsFilesystemRecoveryRootFencing()).toBe(1);
  const [issued] = await pg`SELECT id,work_issued_at FROM juicefs_filesystem_recovery_rounds`;
  expect(issued!.work_issued_at).not.toBeNull();

  const b = incident(id('late_b'), ['20', '21', '22']);
  await observation(hostB, b);
  await recordJuicefsFilesystemRecoveryIncident(hostB, b);
  expect(await certifyObservation(hostB, b)).toBe(true);
  expect(await advanceJuicefsFilesystemRecoveryReattach()).toBe(0);
  const [afterB] = await pg`SELECT id,state,work_issued_at,invalidation_reason FROM juicefs_filesystem_recovery_rounds`;
  expect(afterB).toMatchObject({ id:issued!.id,state:'invalidated',invalidation_reason:'late_observation' });
  expect(afterB!.work_issued_at).not.toBeNull();

  const replacement = incident(id('same_host_late'), ['30', '31', '32']);
  await observation(hostA, replacement);
  await recordJuicefsFilesystemRecoveryIncident(hostA, replacement);
  expect(await certifyObservation(hostA, replacement)).toBe(true);
  const rounds = await pg`SELECT id,state,work_issued_at FROM juicefs_filesystem_recovery_rounds`;
  expect(Array.from(rounds)).toEqual([{ id:issued!.id,state:'invalidated',work_issued_at:afterB!.work_issued_at }]);
  const locals = await pg`SELECT local_incident_id FROM juicefs_filesystem_recovery_participants WHERE host_id=${hostA} ORDER BY local_incident_id`;
  expect(locals.map(row => row.local_incident_id)).toContain(replacement.incidentId);
  const [epoch] = await pg`SELECT incident_id,state FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  expect(epoch).toEqual({ incident_id:a.incidentId,state:'manual_required' });
});

dbTest('a first round may adopt an old false-manifest root fence, but no historical round can be replaced', async () => {
  await reset();
  const a = { ...incident(id('retained')), rootTransportRecoveryManifestComplete:false };
  await observation(hostA, a); await observation(hostB, null);
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  expect(await certifyObservation(hostA, a)).toBe(true);
  expect(await certifyObservation(hostB, null)).toBe(true);
  const inheritedFence = new Date(Date.now() - 30_000);
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET roots_fenced_at=${inheritedFence} WHERE namespace='development'`;
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(true);
  const [round] = await pg`SELECT state,work_issued_at,round_number FROM juicefs_filesystem_recovery_rounds`;
  expect(round).toMatchObject({ state:'sealed',round_number:1 });
  expect(new Date(round!.work_issued_at).getTime()).toBe(inheritedFence.getTime());

  // An invalidated historical row is still history; it cannot use the
  // first-round adoption path to turn an old fence into a fresh authority.
  await pg`UPDATE juicefs_filesystem_recovery_rounds SET state='invalidated', invalidated_at=now(), invalidation_reason='late_observation'`;
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(false);
  const rounds = await pg`SELECT round_number,state,work_issued_at FROM juicefs_filesystem_recovery_rounds ORDER BY round_number`;
  expect(rounds).toHaveLength(1);
  expect(rounds[0]).toMatchObject({ round_number:1,state:'invalidated' });
});

// An open incident fences its own source host, a fenced host refuses the
// retained join by design, and the join is the only route to `succeeded`. So
// an enrollment that was not already `succeeded` at the moment the incident
// opened could never become one, the round could never seal, and the epoch sat
// in `quiescing` for good -- with no operator endpoint, because `/resume`
// admits only `manual_required`. Membership for the source is therefore taken
// from its enrollment row plus the participant/heartbeat evidence checked
// below it, not from a `succeeded` state it is structurally barred from.
// The epoch is opened first here because `hostMayFenceFilesystemRecovery` is a
// separate gate with its own routes; these cases are about sealing only.
dbTest('the source host seals its own round from a non-succeeded enrollment', async () => {
  await reset();
  const a = incident(id('source_dispatched'));
  await observation(hostA, a);
  await observation(hostB, null);
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  expect(await certifyObservation(hostA, a)).toBe(true);
  expect(await certifyObservation(hostB, null)).toBe(true);
  await pg`UPDATE juicefs_host_enrollments SET state='dispatched' WHERE host_id=${hostA}`;
  try {
    expect(await advanceJuicefsFilesystemRecoveryRootFencing()).toBe(1);
    const [round] = await pg`SELECT state FROM juicefs_filesystem_recovery_rounds`;
    expect(round).toMatchObject({ state:'sealed' });
  } finally {
    await pg`UPDATE juicefs_host_enrollments SET state='succeeded' WHERE host_id=${hostA}`;
  }
});

// The relaxation is for a host that is already an enrolled member of this
// namespace. A source with no enrollment row at all is not a member and must
// still be refused, or a heartbeat alone could mint fleet membership.
dbTest('a source host with no enrollment row still cannot seal a round', async () => {
  await reset();
  const a = incident(id('source_unenrolled'));
  await observation(hostA, a);
  await observation(hostB, null);
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  expect(await certifyObservation(hostA, a)).toBe(true);
  expect(await certifyObservation(hostB, null)).toBe(true);
  const rows = await pg`DELETE FROM juicefs_host_enrollments WHERE host_id=${hostA} RETURNING operation_id, state`;
  try {
    expect(await advanceJuicefsFilesystemRecoveryRootFencing()).toBe(0);
    expect(await pg`SELECT id FROM juicefs_filesystem_recovery_rounds`).toHaveLength(0);
  } finally {
    for (const row of rows) {
      await pg`INSERT INTO juicefs_host_enrollments(namespace,host_id,operation_id,state)
        VALUES ('development',${hostA},${row.operation_id},${row.state})`;
    }
  }
});

// A source that has finished recovering correctly reports no incident. Before
// the roots are fenced that withdrawal is fatal -- it is the only evidence the
// epoch rests on. Afterwards the sealed round and the fence are journaled, and
// demanding a live incident anyway made the refusal permanent: the snapshot
// stayed null, juicefsRecoveryRoundAllowsWork never passed again, and the
// epoch could never leave `reattaching` -- with its namespace-wide admission
// fence up for good.
dbTest('a recovered source stops blocking work once its roots are fenced', async () => {
  await reset();
  const a = incident(id('recovered_source'));
  await observation(hostA, a);
  await observation(hostB, null);
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  expect(await certifyObservation(hostA, a)).toBe(true);
  expect(await certifyObservation(hostB, null)).toBe(true);
  expect(await advanceJuicefsFilesystemRecoveryRootFencing()).toBe(1);
  const [fenced] = await pg`SELECT roots_fenced_at FROM juicefs_filesystem_recovery_epochs`;
  expect(fenced!.roots_fenced_at).not.toBeNull();

  // The source finishes recovering and stops asserting the incident. Work on
  // the already-fenced epoch must still be permitted from the sealed journal.
  await observation(hostA, null);
  const allowed = await db.transaction(async (tx: any) => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, 'development')).limit(1);
    return juicefsRecoveryRoundAllowsWork(tx, epoch);
  });
  expect(allowed).toBe(true);
});

// The same withdrawal before fencing must still refuse: at that point the
// source's incident is the only thing the epoch rests on.
dbTest('a source that withdraws its incident before fencing cannot seal', async () => {
  await reset();
  const a = incident(id('withdrawn_before_fence'));
  await observation(hostA, a);
  await observation(hostB, null);
  await recordJuicefsFilesystemRecoveryIncident(hostA, a);
  await observation(hostA, null);
  expect(await advanceJuicefsFilesystemRecoveryRootFencing()).toBe(0);
  expect(await pg`SELECT id FROM juicefs_filesystem_recovery_rounds`).toHaveLength(0);
});
