import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import {
  recordJuicefsFilesystemRecoveryIncident,
  recordJuicefsGitQuotaRecoverySignals,
  recordJuicefsQuotaRecoverySignals,
  recordJuicefsRootRecoverySignals,
} from './juicefsQuotaRecovery';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeHost } from './test/factories';

// Recovery fixtures below belong to Development; never rely on an ambient lane.
const priorDeploymentEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;
beforeAll(() => { process.env.PT_JUICEFS_ENVIRONMENT = 'development'; });
afterAll(() => {
  if (priorDeploymentEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = priorDeploymentEnvironment;
});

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

/** A recovery epoch fences a filesystem, so one may exist only once a
 * filesystem does. Every incident case below therefore needs a `ready`
 * bootstrap row; the one test that removes it asserts the refusal. */
const seedReadyBootstrap = async () => {
  await pg!`INSERT INTO juicefs_filesystem_bootstraps
              (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash,
               filesystem_name, filesystem_uuid, state)
            VALUES ('development', ${'a'.repeat(64)}, ${'b'.repeat(64)}, ${'c'.repeat(64)},
                    'platinum-dev', '550e8400-e29b-41d4-a716-446655440000', 'ready')
            ON CONFLICT (namespace) DO UPDATE SET state = 'ready'`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await seedReadyBootstrap();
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
  await pg`DELETE FROM juicefs_filesystem_recovery_resource_obligations WHERE participant_host_id IN (${strangerHostId}, ${memberHostId})`;
  await pg`DELETE FROM juicefs_filesystem_recovery_participants WHERE host_id IN (${strangerHostId}, ${memberHostId})`;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development'`;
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

// A recovery epoch is a fence ON a filesystem. Before one is bootstrapped there
// is nothing for it to protect, and its only effect is to fence the bootstrap
// that would create it — an absorbing state, since `bootstrap` is deliberately
// not allowed to run during recovery. A host agent that had never observed a
// root client used to report an incident with a previous generation fabricated
// from its own start time, which is exactly how that state was reached live.
dbTest('an incident cannot fence a filesystem that has never been bootstrapped', async () => {
  await pg!`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  await pg!`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development'`;
  try {
    await expect(recordJuicefsFilesystemRecoveryIncident(memberHostId, incident(uniq('unbootstrapped'))))
      .rejects.toThrow(/no bootstrapped JuiceFS filesystem/);
    const epochs = await pg!`SELECT incident_id FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    expect(epochs.length).toBe(0);
  } finally {
    await seedReadyBootstrap();
  }
});

// The companion: the refusal above is keyed on the bootstrap row's STATE, not
// on a fingerprint comparison, so a rotated bootstrap fingerprint can never
// make a genuine incident refusable.
dbTest('an incident on a bootstrapped filesystem still opens the epoch', async () => {
  await pg!`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  await seedReadyBootstrap();
  await pg!`UPDATE juicefs_filesystem_bootstraps SET bootstrap_config_fingerprint = ${'d'.repeat(64)} WHERE namespace = 'development'`;
  const id = uniq('bootstrapped');
  await recordJuicefsFilesystemRecoveryIncident(memberHostId, incident(id));
  const [epoch] = await pg!`SELECT incident_id, state FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
  expect(epoch?.incident_id).toBe(id);
  expect(epoch?.state).toBe('quiescing');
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

// The three child-signal recorders reach the same `ensureFilesystemRecoveryEpoch`
// as the incident above: it inserts an epoch when none exists and escalates a
// live one to manual_required on an incident/host mismatch, and any
// non-completed epoch fences JuiceFS admissions for EVERY organization. So one
// heartbeat carrying a syntactically valid child signal was a filesystem-wide
// write lock available to any registered host credential — reachable even
// before the filesystem was bootstrapped, which is exactly the property the
// incident recorder's own comment claims the intake holds.
const quotaSignal = (id: string) => [{
  volumeId: 'vol_child_signal', organizationId: 'org_child_signal', volumeGeneration: '1',
  quotaBytes: 1073741824, inodeQuota: 1000, incidentId: id,
  agentGeneration: '3', previousRootGeneration: '1', rootGeneration: '2', state: 'required' as const,
}];
const rootSignal = (id: string) => [{
  incidentId: id, previousRootGeneration: '1', rootGeneration: '2', agentGeneration: '3',
  attachmentId: 'att_child_signal', volumeId: 'vol_child_signal', organizationId: 'org_child_signal',
  volumeGeneration: '1', attachEpoch: 1, state: 'transport_required' as const,
}];
const gitSignal = (id: string) => [{
  projectId: 'prj_child_signal', organizationId: 'org_child_signal',
  projectQuotaBytes: 1073741824, projectInodeQuota: 1000, namespaceFingerprint: digest(9),
  incidentId: id, agentGeneration: '3', previousRootGeneration: '1', rootGeneration: '2',
  state: 'required' as const,
}];

const childRecorders: Array<[string, (hostId: string, incidentId: string) => Promise<void>]> = [
  ['quota recovery', (host, id) => recordJuicefsQuotaRecoverySignals(host, quotaSignal(id))],
  ['root transport recovery', (host, id) => recordJuicefsRootRecoverySignals(host, rootSignal(id))],
  ['Git quota recovery', (host, id) => recordJuicefsGitQuotaRecoverySignals(host, gitSignal(id), true)],
];

for (const [label, record] of childRecorders) {
  dbTest(`a ${label} signal from a host outside the JuiceFS fleet fences nothing`, async () => {
    await pg!`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    await expect(record(strangerHostId, uniq('stranger'))).rejects.toThrow(/not a member/);
    const epochs = await pg!`SELECT incident_id FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    expect(epochs.length).toBe(0);
  });

  dbTest(`a ${label} signal from a stranger cannot escalate a member's live epoch`, async () => {
    await pg!`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    const owned = uniq('owned');
    await recordJuicefsFilesystemRecoveryIncident(memberHostId, incident(owned));
    await expect(record(strangerHostId, uniq('hijack'))).rejects.toThrow(/not a member/);
    const [epoch] = await pg!`SELECT incident_id, source_host_id, state
                                FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    expect(epoch?.incident_id).toBe(owned);
    expect(epoch?.source_host_id).toBe(memberHostId);
    expect(epoch?.state).toBe('quiescing');
  });

  // The live rig proved this one. An agent restart re-derives its durable
  // fences under a freshly minted incident id, so the host reports the root
  // incident its previous process opened *and* a child signal carrying the new
  // one. The root recorder dropped the second id under its cooldown, but the
  // child recorders reached the singleton epoch unguarded and escalated it to
  // manual_required -- which fences every organization, refuses new volumes
  // with juicefs_filesystem_recovery_active, and has no operator exit. Two
  // restarts were enough to brick the whole Development namespace.
  dbTest(`a ${label} signal from the same host cannot escalate its own live epoch`, async () => {
    await pg!`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    const opened = uniq('opened');
    await recordJuicefsFilesystemRecoveryIncident(memberHostId, incident(opened));
    // The identifier a restarted agent process mints for the same open loss.
    await record(memberHostId, uniq('restart'));
    const [epoch] = await pg!`SELECT incident_id, source_host_id, state
                                FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    expect(epoch?.incident_id).toBe(opened);
    expect(epoch?.source_host_id).toBe(memberHostId);
    expect(epoch?.state).toBe('quiescing');
  });

  // The cooldown is an anti-flap window, not an amnesty: a second incident that
  // is still being reported after it expires is a real operator matter.
  dbTest(`a ${label} signal still escalates a stale live epoch`, async () => {
    await pg!`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    await recordJuicefsFilesystemRecoveryIncident(memberHostId, incident(uniq('stale')));
    await pg!`UPDATE juicefs_filesystem_recovery_epochs SET started_at = now() - interval '2 hours'
                WHERE namespace = 'development'`;
    await record(memberHostId, uniq('persistent'));
    const [epoch] = await pg!`SELECT state FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    expect(epoch?.state).toBe('manual_required');
  });

  dbTest(`a ${label} signal cannot fence a filesystem that has never been bootstrapped`, async () => {
    await pg!`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    await pg!`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development'`;
    try {
      await expect(record(memberHostId, uniq('unbootstrapped')))
        .rejects.toThrow(/no bootstrapped JuiceFS filesystem/);
      const epochs = await pg!`SELECT incident_id FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
      expect(epochs.length).toBe(0);
    } finally {
      await seedReadyBootstrap();
    }
  });
}
