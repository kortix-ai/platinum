import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { recordJuicefsFilesystemRecoveryIncident } from './juicefsQuotaRecovery';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeHost } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let strangerHostId = '';
let memberHostId = '';
let sequence = 0;

const digest = (n: number) => n.toString(16).padStart(64, '0');
const incident = (id: string) => ({
  incidentId: id,
  previousRootGeneration: '1',
  rootGeneration: '2',
  agentGeneration: '3',
  quotaRecoveryManifestComplete: true,
  rootTransportRecoveryManifestComplete: true,
  gitQuotaRecoveryManifestComplete: true,
  quotaRecoveryCount: 0,
  rootTransportRecoveryCount: 0,
  gitQuotaRecoveryCount: 0,
  quotaRecoveryDigest: digest(1),
  rootTransportRecoveryDigest: digest(2),
  gitQuotaRecoveryDigest: digest(3),
});
const uniq = (kind: string) => `jffr_${kind}_${process.pid}_${Date.now().toString(36)}_${sequence++}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  strangerHostId = await makeHost(pg, { state: 'ready' });
  memberHostId = await makeHost(pg, { state: 'ready' });
  // A durable enrollment row is what survives the capability retraction a
  // root-client loss causes: the host reports the incident precisely when its
  // own juicefs_volume_v is already back to 0.
  await pg`INSERT INTO juicefs_host_enrollments (namespace, host_id, operation_id, state)
           VALUES ('development', ${memberHostId}, ${uniq('enroll')}, 'succeeded')`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id IN (${strangerHostId}, ${memberHostId})`;
  await pg`DELETE FROM hosts WHERE id IN (${strangerHostId}, ${memberHostId})`;
  await pg.end();
});

// An incident write-locks every non-deleted JuiceFS volume in every org, and a
// second distinct incident id escalates the singleton epoch to
// manual_required. Neither may be reachable with an arbitrary host credential.
dbTest('an incident from a host outside the JuiceFS fleet fences nothing', async () => {
  await pg!`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  const id = uniq('stranger');
  await expect(recordJuicefsFilesystemRecoveryIncident(strangerHostId, incident(id))).rejects.toThrow(/not a member/);
  const epochs = await pg!`SELECT incident_id FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  expect(epochs.length).toBe(0);
});

dbTest('an enrolled host still opens the epoch after its capability is retracted', async () => {
  await pg!`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  const id = uniq('member');
  await recordJuicefsFilesystemRecoveryIncident(memberHostId, incident(id));
  const [epoch] = await pg!`SELECT incident_id, source_host_id, state FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  expect(epoch?.incident_id).toBe(id);
  expect(epoch?.source_host_id).toBe(memberHostId);
  expect(epoch?.state).toBe('quiescing');
});

dbTest('one host cannot escalate the epoch to manual_required by cycling incident ids', async () => {
  await pg!`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  const first = uniq('first');
  await recordJuicefsFilesystemRecoveryIncident(memberHostId, incident(first));
  for (let i = 0; i < 5; i += 1) {
    await recordJuicefsFilesystemRecoveryIncident(memberHostId, incident(uniq(`flap${i}`)));
  }
  const [epoch] = await pg!`SELECT incident_id, state FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  expect(epoch?.incident_id).toBe(first);
  expect(epoch?.state).toBe('quiescing');

  // A genuinely persistent second incident is still an operator matter once
  // the cooldown on the live epoch has passed.
  await pg!`UPDATE juicefs_filesystem_recovery_epochs SET started_at = now() - interval '2 hours' WHERE namespace = 'development'`;
  await recordJuicefsFilesystemRecoveryIncident(memberHostId, incident(uniq('genuine')));
  const [escalated] = await pg!`SELECT state FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  expect(escalated?.state).toBe('manual_required');
});
