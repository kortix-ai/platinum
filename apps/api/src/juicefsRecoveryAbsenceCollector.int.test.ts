import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { admitJuicefsFilesystemRecoveryMaintenance } from './juicefsRecoveryMaintenance';
import { collectJuicefsRecoveryAbsenceCompletion, issueJuicefsRecoveryAbsenceProve } from './juicefsRecoveryAbsenceCollector';
import { certifyJuicefsFilesystemRecoveryHeartbeatIntake, juicefsFilesystemRecoveryHeartbeatIntakeToken, recordJuicefsFilesystemRecoveryIncident, sealJuicefsFilesystemRecoveryRound } from './juicefsQuotaRecovery';
import type { JuicefsRecoveryAbsenceReceipt, JuicefsRecoveryAbsenceRequest } from './juicefsRecoveryAbsenceEvidence';
import { DB_READY, intPg } from './test/integration';
import { makeHost } from './test/factories';

let pg: ReturnType<typeof postgres>;
let hostA = '', hostB = '', sequence = 0;
const suffix = `${process.pid}_${Date.now().toString(36)}`;
const id = (kind: string) => `jffrac_${kind}_${suffix}_${sequence++}`;
const bootstrap = 'a'.repeat(64), fingerprint = 'b'.repeat(64), storage = 'c'.repeat(64);
const filesystemUuid = '550e8400-e29b-41d4-a716-446655440001';
const digest = (n: number) => n.toString(16).padStart(64, '0');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const collectorOptIn = process.env.PT_ABSENCE_COLLECTOR_DB_TEST === '1';
const collectorUrl = process.env.DATABASE_URL ?? '';
let collectorTarget = false;
try { const parsed = new URL(collectorUrl); collectorTarget = parsed.hostname === '127.0.0.1' && parsed.port === '5432' && parsed.pathname === '/platinum_absence_collector_v2_20260907'; } catch { /* explicit guard below */ }
if (collectorOptIn && !collectorTarget) throw new Error('PT_ABSENCE_COLLECTOR_DB_TEST requires the dedicated platinum_absence_collector_v2_20260907 loopback database');
const COLLECTOR_DB_READY = DB_READY && collectorOptIn && collectorTarget;

function incident(incidentId: string) {
  return { incidentId, previousRootGeneration:'10', rootGeneration:'11', agentGeneration:'12', quotaRecoveryManifestComplete:true, rootTransportRecoveryManifestComplete:true, gitQuotaRecoveryManifestComplete:true, quotaRecoveryCount:0, rootTransportRecoveryCount:0, gitQuotaRecoveryCount:0, quotaRecoveryDigest:digest(1), rootTransportRecoveryDigest:digest(2), gitQuotaRecoveryDigest:digest(3) };
}
async function heartbeat(hostId: string, value: ReturnType<typeof incident> | null) {
  const intake = { incident:value, quotaSignals:[], rootSignals:[], gitSignals:[], gitManifestComplete:false };
  const metadata: Record<string, unknown> = {
    juicefsRootRecoveryObservation: { observedAt:new Date().toISOString(), reported:value !== null, incident:value },
    juicefsRecoveryIntake: { token:juicefsFilesystemRecoveryHeartbeatIntakeToken(intake), completedToken:null },
  };
  await pg`UPDATE hosts SET metadata=${pg.json(metadata as any)},last_heartbeat=now(),state='ready' WHERE id=${hostId}`;
}
async function certify(hostId: string, value: ReturnType<typeof incident> | null) {
  return certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostId, { incident:value, quotaSignals:[], rootSignals:[], gitSignals:[], gitManifestComplete:false });
}
async function sqlRejects(query: Promise<unknown>) {
  let rejected = false;
  try { await query; } catch { rejected = true; }
  expect(rejected).toBe(true);
}
beforeAll(async () => {
  if (!COLLECTOR_DB_READY) return;
  pg = intPg();
  const [epochCount] = await pg`SELECT count(*)::int AS count FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  const [attemptCount] = await pg`SELECT count(*)::int AS count FROM juicefs_filesystem_recovery_evidence_attempts`;
  const [submissionCount] = await pg`SELECT count(*)::int AS count FROM juicefs_filesystem_recovery_evidence_submissions`;
  if (epochCount!.count !== 0 || attemptCount!.count !== 0 || submissionCount!.count !== 0) throw new Error('collector disposable DB is not fresh; immutable evidence is never cleared by this suite');
  await pg`INSERT INTO juicefs_filesystem_bootstraps(namespace,bootstrap_config_fingerprint,config_fingerprint,storage_identity_hash,filesystem_name,filesystem_uuid,state) VALUES ('development',${bootstrap},${fingerprint},${storage},${id('fs')},${filesystemUuid},'ready')`;
  hostA = await makeHost(pg, { state:'ready' }); hostB = await makeHost(pg, { state:'ready' });
  await pg`INSERT INTO juicefs_host_enrollments(namespace,host_id,operation_id,state) VALUES ('development',${hostA},${id('enrollment')},'succeeded'),('development',${hostB},${id('enrollment')},'succeeded')`;
});
afterAll(async () => {
  if (!pg) return;
  await pg.end();
});

async function prepared() {
  const local = incident(id('incident'));
  await heartbeat(hostA, local); await heartbeat(hostB, null);
  await recordJuicefsFilesystemRecoveryIncident(hostA, local);
  expect(await certify(hostA, local)).toBe(true); expect(await certify(hostB, null)).toBe(true);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(true);
  const [round] = await pg`SELECT id,enrolled_fleet_digest,participant_set_digest,obligation_set_digest,recovery_lease_id,global_incident_id FROM juicefs_filesystem_recovery_rounds WHERE state='sealed'`;
  expect(round).toBeTruthy();
  await admitJuicefsFilesystemRecoveryMaintenance(round!.id);
  const request: JuicefsRecoveryAbsenceRequest = { action:'prove', operationId:id('operation'), attempt:'1', roundId:round!.id, fleetDigest:round!.enrolled_fleet_digest, participantDigest:round!.participant_set_digest, obligationDigest:round!.obligation_set_digest, frozenAggregateDigest:'', globalIncidentId:round!.global_incident_id, localIncidentId:local.incidentId, sourceHostId:hostA, recoveryLeaseId:round!.recovery_lease_id, executingHostId:hostA, previousRootGeneration:local.previousRootGeneration, rootGeneration:local.rootGeneration, agentGeneration:local.agentGeneration, namespaceFingerprint:fingerprint, filesystemUuid };
  return { local, request };
}
function receipt(request: JuicefsRecoveryAbsenceRequest, overrides: Partial<JuicefsRecoveryAbsenceReceipt> = {}): JuicefsRecoveryAbsenceReceipt {
  const empty = hash('');
  const { action: _action, ...tuple } = request;
  const base = { kind:'juicefs_recovery_absence' as const, state:'proved' as const, ...tuple, bootId:'boot_1', currentAgentGeneration:'agent_1', currentRootGeneration:'root_1', currentClientGeneration:'client_1', inventoryDigest:empty, inventoryCounts:{}, inventoryEntries:[], checkpointDeclarationSchemaVersion:1 as const, checkpointDeclarations:[], perHostProofDigest:'', activeFence:true as const };
  const value = { ...base, ...overrides } as JuicefsRecoveryAbsenceReceipt;
  if (overrides.perHostProofDigest === undefined) value.perHostProofDigest = hash([value.roundId,value.fleetDigest,value.participantDigest,value.obligationDigest,value.operationId,value.attempt,value.bootId,value.currentAgentGeneration,value.currentRootGeneration,value.currentClientGeneration,value.inventoryDigest].join('\0'));
  return value;
}

test.skipIf(!COLLECTOR_DB_READY)('issues a CP-owned request and accepts its valid JSONB round trip without changing recovery authority', async () => {
  const { request } = await prepared();
  const issued = await issueJuicefsRecoveryAbsenceProve({ roundId:request.roundId, hostId:hostA, operationId:request.operationId, attempt:request.attempt, expectedRequest:request });
  expect(issued.replay).toBe(false);
  expect(await issueJuicefsRecoveryAbsenceProve({ roundId:request.roundId, hostId:hostA, operationId:request.operationId, attempt:request.attempt, expectedRequest:request })).toEqual({ ...issued, replay:true });
  const [command] = await pg`SELECT payload,status,finished_at,result FROM host_commands WHERE id=${issued.commandId}`;
  expect(command).toMatchObject({ status:'pending', finished_at:null });
  // JSONB has sorted object keys; this is the production-shaped round trip
  // that previously made raw JSON.stringify payload hashes reject valid proof.
  expect(command!.payload).toMatchObject({ operationId:request.operationId, namespaceFingerprint:fingerprint, filesystemUuid });
  const result = receipt(request);
  expect(await collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:issued.commandId, status:'done', result, rawResponseHash:hash(JSON.stringify(result)) })).toEqual({ handled:true, acknowledgement:'recorded', outcome:'accepted' });
  const [attempt] = await pg`SELECT first_disposition,first_submission_id,completed_at FROM juicefs_filesystem_recovery_evidence_attempts WHERE id=${issued.attemptId}`;
  const [submission] = await pg`SELECT id,outcome,is_first,envelope_valid,semantic_accepted,complete_recovery_coverage,safe_evidence FROM juicefs_filesystem_recovery_evidence_submissions WHERE attempt_id=${issued.attemptId}`;
  const [finished] = await pg`SELECT status,finished_at,result FROM host_commands WHERE id=${issued.commandId}`;
  expect(attempt!.first_disposition).toBe('accepted'); expect(attempt!.first_submission_id).not.toBeNull(); expect(attempt!.completed_at).not.toBeNull();
  expect(submission).toMatchObject({ outcome:'accepted',is_first:true,envelope_valid:true,semantic_accepted:true,complete_recovery_coverage:false });
  expect(finished).toMatchObject({ status:'done',result:{ recoveryEvidence:{ outcome:'accepted',completeRecoveryCoverage:false } } });

  // The disposition shape is an explicit all-null or all-nonnull invariant;
  // raw SQL must not be able to leave an attempt half-disposed.
  const openRequest = { ...request, operationId:id('raw_sql_open_attempt') };
  const open = await issueJuicefsRecoveryAbsenceProve({ roundId:openRequest.roundId, hostId:hostA, operationId:openRequest.operationId, attempt:openRequest.attempt, expectedRequest:openRequest });
  await sqlRejects(pg`UPDATE juicefs_filesystem_recovery_evidence_attempts SET first_disposition='rejected' WHERE id=${open.attemptId}`);
  expect(await pg`SELECT first_disposition,first_response_hash,first_submission_id,completed_at FROM juicefs_filesystem_recovery_evidence_attempts WHERE id=${open.attemptId}` as any[]).toEqual([{ first_disposition:null,first_response_hash:null,first_submission_id:null,completed_at:null }]);

  // A valid FK target must not let SQL's three-valued CHECK logic accept a
  // partially populated terminal arm with a NULL disposition. The new attempt
  // has no submission trigger event, so this specifically exercises the CHECK.
  const checkRequest = { ...request, operationId:id('raw_sql_check_attempt') };
  const checkAttempt = await issueJuicefsRecoveryAbsenceProve({ roundId:checkRequest.roundId, hostId:hostA, operationId:checkRequest.operationId, attempt:checkRequest.attempt, expectedRequest:checkRequest });
  await sqlRejects(pg`UPDATE juicefs_filesystem_recovery_evidence_attempts SET first_response_hash=${'b'.repeat(64)},first_submission_id=${submission!.id},completed_at=now() WHERE id=${checkAttempt.attemptId}`);
  expect(await pg`SELECT first_disposition,first_response_hash,first_submission_id,completed_at FROM juicefs_filesystem_recovery_evidence_attempts WHERE id=${checkAttempt.attemptId}` as any[]).toEqual([{ first_disposition:null,first_response_hash:null,first_submission_id:null,completed_at:null }]);

  // The reciprocal deferred trigger prevents a first submission from making
  // an open attempt look complete by committing the row first.
  const rawFirstSubmissionId = id('raw_sql_first_submission');
  await sqlRejects(pg`INSERT INTO juicefs_filesystem_recovery_evidence_submissions
    (id,attempt_id,ordinal,response_hash,completion_status,outcome,is_first,envelope_valid,semantic_accepted,complete_recovery_coverage)
    VALUES (${rawFirstSubmissionId},${open.attemptId},1,${'a'.repeat(64)},'done','rejected',true,false,false,false)`);
  expect(await pg`SELECT id FROM juicefs_filesystem_recovery_evidence_submissions WHERE id=${rawFirstSubmissionId}` as any[]).toHaveLength(0);
  // A replay's raw transport bytes can differ. Parser canonical identity must
  // still select the immutable accepted disposition after finishedAt.
  expect(await collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:issued.commandId, status:'done', result, rawResponseHash:hash('different serialized body') })).toEqual({ handled:true, acknowledgement:'duplicate', outcome:'accepted', duplicate:true });
  // Go may replay an empty persisted checkpoint list as null. The parser
  // accepts that semantic form, but its pre-normalization canonical hash is a
  // distinct immutable submission; it cannot revise the accepted first proof.
  const nilCheckpointReplay = { ...result, checkpointDeclarations:null };
  expect(await collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:issued.commandId, status:'done', result:nilCheckpointReplay, rawResponseHash:hash(JSON.stringify(nilCheckpointReplay)) })).toEqual({ handled:true, acknowledgement:'attempt_disposition_frozen', outcome:'rejected' });
  expect((await pg`SELECT first_disposition FROM juicefs_filesystem_recovery_evidence_attempts WHERE id=${issued.attemptId}`)[0]).toEqual({ first_disposition:'accepted' });
  const [round] = await pg`SELECT work_issued_at,state FROM juicefs_filesystem_recovery_rounds WHERE id=${request.roundId}`;
  const [epoch] = await pg`SELECT state,completed_at FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  expect(round).toMatchObject({ state:'sealed',work_issued_at:null }); expect(epoch).toMatchObject({ state:'quiescing',completed_at:null });

  // Issuance learns no tuple from a response. Every CP-owned identity is
  // compared to the sealed epoch/participant, before another command exists.
  const changes: Array<Partial<JuicefsRecoveryAbsenceRequest>> = [
    { fleetDigest:'d'.repeat(64) }, { participantDigest:'e'.repeat(64) }, { obligationDigest:'f'.repeat(64) },
    { globalIncidentId:id('other_incident') }, { localIncidentId:id('other_local') }, { sourceHostId:hostB }, { recoveryLeaseId:id('other_lease') },
    { previousRootGeneration:'20' }, { rootGeneration:'21' }, { agentGeneration:'22' }, { namespaceFingerprint:'d'.repeat(64) }, { filesystemUuid:'550e8400-e29b-41d4-a716-446655440099' },
  ];
  const [attemptsBeforeChanges] = await pg`SELECT count(*)::int AS count FROM juicefs_filesystem_recovery_evidence_attempts`;
  for (const change of changes) {
    const changed = { ...request, ...change, operationId:id('operation') };
    await expect(issueJuicefsRecoveryAbsenceProve({ roundId:changed.roundId, hostId:hostA, operationId:changed.operationId, attempt:changed.attempt, expectedRequest:changed })).rejects.toThrow();
  }
  const [attemptsAfterChanges] = await pg`SELECT count(*)::int AS count FROM juicefs_filesystem_recovery_evidence_attempts`;
  expect(attemptsAfterChanges!.count).toBe(attemptsBeforeChanges!.count);

  // First rejection is terminal too: a later correct proof cannot revise it.
  const rejectedRequest = { ...request, operationId:id('rejected_operation') };
  const rejected = await issueJuicefsRecoveryAbsenceProve({ roundId:rejectedRequest.roundId, hostId:hostA, operationId:rejectedRequest.operationId, attempt:rejectedRequest.attempt, expectedRequest:rejectedRequest });
  const privateMarker = `not_persisted_${suffix}`;
  const malformed = { ...receipt(rejectedRequest), privateMarker };
  expect(await collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:rejected.commandId, status:'done', result:malformed, rawResponseHash:hash(JSON.stringify(malformed)) })).toEqual({ handled:true, acknowledgement:'recorded', outcome:'rejected' });
  expect(await collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:rejected.commandId, status:'done', result:receipt(rejectedRequest), rawResponseHash:hash('corrected raw body') })).toEqual({ handled:true, acknowledgement:'attempt_disposition_frozen', outcome:'rejected' });
  const privateRows = await pg`SELECT coalesce(safe_evidence::text,'') AS safe,diagnostics::text AS diagnostics FROM juicefs_filesystem_recovery_evidence_submissions WHERE attempt_id=${rejected.attemptId}`;
  const [privateCommand] = await pg`SELECT coalesce(result::text,'') AS result,coalesce(error_message,'') AS error FROM host_commands WHERE id=${rejected.commandId}`;
  expect(JSON.stringify(privateRows)).not.toContain(privateMarker); expect(JSON.stringify(privateCommand)).not.toContain(privateMarker);

  // Two differing arrivals serialize on the attempt. Exactly one consumes the
  // first ordinal; neither can re-open the other response's terminal state.
  const raceRequest = { ...request, operationId:id('race_operation') };
  const race = await issueJuicefsRecoveryAbsenceProve({ roundId:raceRequest.roundId, hostId:hostA, operationId:raceRequest.operationId, attempt:raceRequest.attempt, expectedRequest:raceRequest });
  const raceA = { ...receipt(raceRequest), privateMarker:'race_a' }, raceB = { ...receipt(raceRequest), privateMarker:'race_b' };
  const raced = await Promise.all([
    collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:race.commandId, status:'done', result:raceA, rawResponseHash:hash(JSON.stringify(raceA)) }),
    collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:race.commandId, status:'done', result:raceB, rawResponseHash:hash(JSON.stringify(raceB)) }),
  ]);
  expect(raced.map(row => row.acknowledgement).sort()).toEqual(['attempt_disposition_frozen','recorded']);
  expect(await pg`SELECT ordinal,outcome,is_first FROM juicefs_filesystem_recovery_evidence_submissions WHERE attempt_id=${race.attemptId} ORDER BY ordinal` as any[]).toEqual([{ ordinal:1,outcome:'rejected',is_first:true },{ ordinal:2,outcome:'rejected',is_first:false }]);

  // Eight durable hashes are the hard ceiling; known hashes remain readable at
  // the cap while a ninth distinct submission is not retained.
  const capRequest = { ...request, operationId:id('cap_operation') };
  const capped = await issueJuicefsRecoveryAbsenceProve({ roundId:capRequest.roundId, hostId:hostA, operationId:capRequest.operationId, attempt:capRequest.attempt, expectedRequest:capRequest });
  const capResults = Array.from({ length:8 }, (_, index) => ({ ...receipt(capRequest), privateMarker:`cap_${index}` }));
  for (const value of capResults) await collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:capped.commandId, status:'done', result:value, rawResponseHash:hash(JSON.stringify(value)) });
  expect(await pg`SELECT ordinal FROM juicefs_filesystem_recovery_evidence_submissions WHERE attempt_id=${capped.attemptId} ORDER BY ordinal`).toHaveLength(8);
  expect(await collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:capped.commandId, status:'done', result:capResults[0], rawResponseHash:hash('cap replay different raw') })).toEqual({ handled:true, acknowledgement:'duplicate', outcome:'rejected', duplicate:true });
  const ninth = { ...receipt(capRequest), privateMarker:'cap_nine' };
  expect(await collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:capped.commandId, status:'done', result:ninth, rawResponseHash:hash(JSON.stringify(ninth)) })).toEqual({ handled:true, acknowledgement:'submission_limit_reached' });

  for (const [status, result] of [['failed', undefined], ['retryable', undefined], ['done', undefined]] as const) {
    const failedRequest = { ...request, operationId:id(`${status}_operation`) };
    const failed = await issueJuicefsRecoveryAbsenceProve({ roundId:failedRequest.roundId, hostId:hostA, operationId:failedRequest.operationId, attempt:failedRequest.attempt, expectedRequest:failedRequest });
    expect(await collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:failed.commandId, status, result, rawResponseHash:hash(`${status}_missing_result`) })).toEqual({ handled:true, acknowledgement:'recorded', outcome:'rejected' });
  }

  await pg`UPDATE juicefs_filesystem_recovery_rounds SET state='invalidated',invalidated_at=now(),invalidation_reason='late_observation' WHERE id=${request.roundId}`;
  expect(await collectJuicefsRecoveryAbsenceCompletion({ authenticatedHostId:hostA, commandId:issued.commandId, status:'done', result, rawResponseHash:hash('stale replay raw body') })).toEqual({ handled:true, acknowledgement:'duplicate', outcome:'accepted', duplicate:true });

  // These are raw SQL mutations, not application conventions. The journal is
  // retained, so this disposable DB intentionally keeps the evidence rows.
  await sqlRejects(pg`UPDATE juicefs_filesystem_recovery_evidence_attempts SET operation_id='mutated' WHERE id=${issued.attemptId}`);
  await sqlRejects(pg`UPDATE juicefs_filesystem_recovery_evidence_attempts SET first_disposition=NULL,first_response_hash=NULL,first_submission_id=NULL,completed_at=NULL WHERE id=${issued.attemptId}`);
  await sqlRejects(pg`UPDATE juicefs_filesystem_recovery_evidence_submissions SET outcome='rejected' WHERE attempt_id=${issued.attemptId}`);
  await sqlRejects(pg`DELETE FROM juicefs_filesystem_recovery_evidence_submissions WHERE attempt_id=${issued.attemptId}`);
  await sqlRejects(pg`DELETE FROM host_commands WHERE id=${issued.commandId}`);
  await sqlRejects(pg`INSERT INTO juicefs_filesystem_recovery_evidence_submissions(id,attempt_id,ordinal,response_hash,completion_status,outcome,is_first,envelope_valid,semantic_accepted,complete_recovery_coverage,diagnostics,missing,conflicts,unsupported) VALUES (${id('ordinal_nine')},${issued.attemptId},9,${'a'.repeat(64)},'done','rejected',false,false,false,false,${pg.json([])},${pg.json([])},${pg.json([])},${pg.json([])})`);
  await sqlRejects(pg`INSERT INTO juicefs_filesystem_recovery_evidence_submissions(id,attempt_id,ordinal,response_hash,completion_status,outcome,is_first,envelope_valid,semantic_accepted,complete_recovery_coverage,diagnostics,missing,conflicts,unsupported) VALUES (${id('bad_hash')},${issued.attemptId},3,'not-a-hash','done','rejected',false,false,false,false,${pg.json([])},${pg.json([])},${pg.json([])},${pg.json([])})`);
}, 20_000);
