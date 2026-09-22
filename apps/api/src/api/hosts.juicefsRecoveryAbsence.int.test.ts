// Real-Postgres route coverage for the prove-only absence collector. Run this
// only with DATABASE_URL pointed at the explicitly disposable database named
// by the recovery-absence validation wrapper; the suite does not discover or
// mutate ambient production/development data.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { DB_READY, intPg, isDisposableTestDatabaseUrl } from '../test/integration';
import { makeHost, makeHostCommand } from '../test/factories';
import { hostsRoute } from './hosts';
import {
  certifyJuicefsFilesystemRecoveryHeartbeatIntake,
  juicefsFilesystemRecoveryHeartbeatIntakeToken,
  recordJuicefsFilesystemRecoveryIncident,
  sealJuicefsFilesystemRecoveryRound,
} from '../juicefsQuotaRecovery';

// Recovery fixtures below belong to Development; never rely on an ambient lane.
const priorDeploymentEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;
beforeAll(() => { process.env.PT_JUICEFS_ENVIRONMENT = 'development'; });
afterAll(() => {
  if (priorDeploymentEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = priorDeploymentEnvironment;
});

let pg: ReturnType<typeof postgres> | null = null;
let hostA = '';
let hostB = '';
let roundId = '';
let incidentId = '';
let leaseId = '';
let localIncidentId = '';
let fleetDigest = '';
let participantDigest = '';
let obligationDigest = '';
let sequence = 0;
const suffix = `${process.pid}_${Date.now().toString(36)}`;
const id = (kind: string) => `jffroute_${kind}_${suffix}_${sequence++}`;
const digest = (value: number) => value.toString(16).padStart(64, '0');
const routeDbOptIn = process.env.PT_ABSENCE_ROUTE_DB_TEST === '1';
const routeDbUrl = process.env.DATABASE_URL ?? '';
// Disposability, not one hand-made database name. The previous guard pinned a
// dated local database, so these route tests could never run in CI and skipped
// in silence — the exact failure mode test/integration.ts warns about.
const routeDbTarget = isDisposableTestDatabaseUrl(routeDbUrl);
if (routeDbOptIn && !routeDbTarget) {
  throw new Error('PT_ABSENCE_ROUTE_DB_TEST requires a provably disposable loopback database');
}
const ROUTE_DB_READY = DB_READY && routeDbOptIn && routeDbTarget;
const routeDbTest = (name: string, fn: () => void | Promise<void>) => test.skipIf(!ROUTE_DB_READY)(name, fn);

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((error: any, c) => c.json({ error: error?.message ?? 'error' }, 500));
app.route('/', hostsRoute);

const expectedRequest = (hostId: string) => ({
  action: 'prove' as const,
  operationId: id('operation'), attempt: '1', roundId,
  fleetDigest, participantDigest, obligationDigest,
  frozenAggregateDigest: '' as const,
  globalIncidentId: incidentId, localIncidentId,
  sourceHostId: hostA, recoveryLeaseId: leaseId, executingHostId: hostId,
  previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12',
  namespaceFingerprint: 'b'.repeat(64), filesystemUuid: '550e8400-e29b-41d4-a716-446655440001',
});

async function post(hostId: string, body: Record<string, unknown>): Promise<Response> {
  currentAuth = { orgId: 'org_route_test', apiKeyId: `key_${hostId}`, role: 'host', hostId, scopes: ['host:*'] };
  return await app.request(`/${hostId}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function incident(incidentId: string) {
  return {
    incidentId,
    previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12',
    quotaRecoveryManifestComplete: true, rootTransportRecoveryManifestComplete: true,
    gitQuotaRecoveryManifestComplete: true, quotaRecoveryCount: 0,
    rootTransportRecoveryCount: 0, gitQuotaRecoveryCount: 0,
    quotaRecoveryDigest: digest(5), rootTransportRecoveryDigest: digest(6), gitQuotaRecoveryDigest: digest(7),
  };
}

async function heartbeat(hostId: string, value: ReturnType<typeof incident> | null) {
  const intake = { rootIncidentReported: true, incident: value, quotaSignals: [], rootSignals: [], gitSignals: [], gitManifestComplete: false };
  const metadata = {
    juicefsRootRecoveryObservation: { observedAt: new Date().toISOString(), reported: true, incident: value },
    juicefsRecoveryIntake: { token: juicefsFilesystemRecoveryHeartbeatIntakeToken(intake), completedToken: null },
  };
  await pg!`UPDATE hosts SET metadata=${pg!.json(metadata)},last_heartbeat=now(),state='ready' WHERE id=${hostId}`;
}

async function prepareCertifiedRecoveryParent(): Promise<void> {
  const local = incident(id('local-incident'));
  localIncidentId = local.incidentId;
  incidentId = id('incident');
  await heartbeat(hostA, local);
  await heartbeat(hostB, null);
  await recordJuicefsFilesystemRecoveryIncident(hostA, local);
  expect(await certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostA, {
    rootIncidentReported: true, incident: local, quotaSignals: [], rootSignals: [], gitSignals: [], gitManifestComplete: false,
  })).toBe(true);
  expect(await certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostB, {
    rootIncidentReported: true, incident: null, quotaSignals: [], rootSignals: [], gitSignals: [], gitManifestComplete: false,
  })).toBe(true);
  expect(await sealJuicefsFilesystemRecoveryRound()).toBe(true);
  const [round] = await pg!`SELECT id,global_incident_id,recovery_lease_id,
    enrolled_fleet_digest,participant_set_digest,obligation_set_digest
    FROM juicefs_filesystem_recovery_rounds WHERE state='sealed'`;
  expect(round).toBeTruthy();
  roundId = round!.id;
  incidentId = round!.global_incident_id;
  leaseId = round!.recovery_lease_id;
  const [participant] = await pg!`SELECT id FROM juicefs_filesystem_recovery_participants
    WHERE host_id=${hostA} AND global_incident_id=${incidentId} AND recovery_lease_id=${leaseId}
      AND local_incident_id=${local.incidentId}`;
  expect(participant).toBeTruthy();
  expect(participant!.id).toBeTruthy();
  fleetDigest = round!.enrolled_fleet_digest;
  participantDigest = round!.participant_set_digest;
  obligationDigest = round!.obligation_set_digest;
}

type LegacyAttempt = { commandId: string; attemptId: string; replay: boolean };
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  return JSON.stringify(value);
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
async function issue(hostId = hostA): Promise<LegacyAttempt> {
  const request = expectedRequest(hostId);
  const [participant] = await pg!`SELECT id FROM juicefs_filesystem_recovery_participants WHERE host_id=${hostId} AND global_incident_id=${request.globalIncidentId} AND recovery_lease_id=${request.recoveryLeaseId} AND local_incident_id=${request.localIncidentId}`;
  if (!participant) throw new Error('legacy fixture participant is unavailable');
  let [member] = await pg!`SELECT id FROM juicefs_filesystem_recovery_maintenance_members WHERE round_id=${roundId} AND host_id=${hostId}`;
  if (!member) {
    member = { id: id('legacy-member') };
    await pg!`INSERT INTO juicefs_filesystem_recovery_maintenance_members(id,round_id,host_id,state) VALUES (${member.id},${roundId},${hostId},'active')`;
  }
  const commandId = id('legacy-command'), attemptId = id('legacy-attempt');
  const snapshot = { quota: [], git: [], root: [] };
  // Test-only replay of a legacy CP-issued attempt: production no longer
  // creates these rows, but its completion route must keep consuming them.
  await pg!`INSERT INTO host_commands(id,host_id,sandbox_id,op,payload,status,visibility_timeout_s,max_attempts) VALUES (${commandId},${hostId},null,'volume.juicefs_recovery_absence',${pg!.json(request)},'pending',1800,1)`;
  await pg!`INSERT INTO juicefs_filesystem_recovery_evidence_attempts(id,namespace,round_id,host_id,participant_id,maintenance_member_id,command_id,operation_id,attempt,expected_request,request_hash,obligation_snapshot,obligation_snapshot_hash) VALUES (${attemptId},'development',${roundId},${hostId},${participant.id},${member.id},${commandId},${request.operationId},${request.attempt},${pg!.json(request)},${hash(canonicalJson(request))},${pg!.json(snapshot)},${hash(canonicalJson(snapshot))})`;
  return { commandId, attemptId, replay: false };
}

beforeAll(async () => {
  if (!ROUTE_DB_READY) return;
  pg = intPg();
  const [epochCount] = await pg`SELECT count(*)::int AS count FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  const [attemptCount] = await pg`SELECT count(*)::int AS count FROM juicefs_filesystem_recovery_evidence_attempts`;
  const [submissionCount] = await pg`SELECT count(*)::int AS count FROM juicefs_filesystem_recovery_evidence_submissions`;
  if (epochCount!.count !== 0 || attemptCount!.count !== 0 || submissionCount!.count !== 0) {
    throw new Error('route disposable DB is not fresh; immutable evidence is never cleared by this suite');
  }
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace,bootstrap_config_fingerprint,config_fingerprint,storage_identity_hash,
     filesystem_name,filesystem_uuid,state)
    VALUES ('development',${'a'.repeat(64)},${'b'.repeat(64)},${'c'.repeat(64)},
            ${id('filesystem')},${'550e8400-e29b-41d4-a716-446655440001'},'ready')`;
  hostA = await makeHost(pg, { id: id('host-a'), state: 'ready', region: 'absence-route-test' });
  hostB = await makeHost(pg, { id: id('host-b'), state: 'ready', region: 'absence-route-test' });
  await pg`INSERT INTO juicefs_host_enrollments(namespace,host_id,operation_id,state)
    VALUES ('development',${hostA},${id('enrollment')},'succeeded'),
           ('development',${hostB},${id('enrollment')},'succeeded')`;
  await prepareCertifiedRecoveryParent();
});

afterAll(async () => {
  if (!pg) return;
  await pg.end();
});

routeDbTest('finished absence replay stays collector-owned and never persists the private result', async () => {
  const issued = await issue();
  const first = await post(hostA, {
    commandId: issued.commandId, status: 'failed', result: { privateMarker: 'first-secret' },
  });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ handled: true, acknowledgement: 'recorded', outcome: 'rejected' });

  const [stored] = await pg!`SELECT status, result, error_message, finished_at FROM host_commands WHERE id=${issued.commandId}`;
  expect(stored.status).toBe('failed');
  expect(JSON.stringify(stored.result)).not.toContain('first-secret');
  const finishedAt = stored.finished_at;

  const replay = await post(hostA, {
    commandId: issued.commandId, status: 'done', result: { privateMarker: 'altered-secret' },
  });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({ handled: true, acknowledgement: 'attempt_disposition_frozen', outcome: 'rejected' });
  const [after] = await pg!`SELECT status, result, finished_at FROM host_commands WHERE id=${issued.commandId}`;
  expect(after.status).toBe('failed');
  expect(after.finished_at).toEqual(finishedAt);
  expect(JSON.stringify(after.result)).not.toContain('altered-secret');
  expect(await pg!`SELECT ordinal, outcome, complete_recovery_coverage FROM juicefs_filesystem_recovery_evidence_submissions WHERE attempt_id=${issued.attemptId} ORDER BY ordinal` as any[]).toEqual([
    { ordinal: 1, outcome: 'rejected', complete_recovery_coverage: false },
    { ordinal: 2, outcome: 'rejected', complete_recovery_coverage: false },
  ]);
});

routeDbTest('wrong-host and known unregistered absence commands fail closed', async () => {
  const issued = await issue();
  const wrongHost = await post(hostB, { commandId: issued.commandId, status: 'done', result: {} });
  expect(wrongHost.status).toBe(200);
  expect(await wrongHost.json()).toMatchObject({ ok: true, duplicate: true });
  expect(await pg!`SELECT finished_at FROM host_commands WHERE id=${issued.commandId}` as any[]).toEqual([{ finished_at: null }]);

  const unregisteredId = id('unregistered-command');
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status)
             VALUES (${unregisteredId}, ${hostA}, null, 'volume.juicefs_recovery_absence', '{}'::jsonb, 'pending')`;
  const unregistered = await post(hostA, { commandId: unregisteredId, status: 'done', result: { private: 'x' } });
  expect(unregistered.status).toBe(200);
  expect(await unregistered.json()).toEqual({ handled: false, acknowledgement: 'unregistered_attempt' });
  expect(await pg!`SELECT status, result, finished_at FROM host_commands WHERE id=${unregisteredId}` as any[]).toEqual([{ status: 'pending', result: null, finished_at: null }]);
});

routeDbTest('successful generic completion remains on the original generic route', async () => {
  const commandId = await makeHostCommand(pg!, { hostId: hostA }, { id: id('generic'), op: 'sandbox.backup', status: 'in_progress' });
  const response = await post(hostA, { commandId, status: 'done', result: { genericMarker: 'allowed' } });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  const [stored] = await pg!`SELECT status, result, finished_at FROM host_commands WHERE id=${commandId}`;
  expect(stored.status).toBe('done');
  expect(stored.result).toEqual({ genericMarker: 'allowed' });
  expect(stored.finished_at).not.toBeNull();
});
