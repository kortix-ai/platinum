import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { admitJuicefsFilesystemRecoveryMaintenance, JuicefsRecoveryMaintenanceError } from './juicefsRecoveryMaintenance';
import { sealJuicefsFilesystemRecoveryRound } from './juicefsQuotaRecovery';
import { releaseCapacity, reserveCapacity, schedule, scheduleOnHost } from './scheduler';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeHost } from './test/factories';

let pg: ReturnType<typeof postgres>;
let hostA = '', hostB = '', hostOutside = '';
let sequence = 0;
const suffix = `${process.pid}_${Date.now().toString(36)}`;
const id = (kind: string) => `jffrmg_${kind}_${suffix}_${sequence++}`;
const digest = (n: number) => n.toString(16).padStart(64, '0');
const capacity = { cpu: 1, ramMb: 256, diskGb: 1, minSecretPolicyV: 741 };

async function makeSealedRound(hostIds = [hostA, hostB]) {
  const roundId = id('round');
  const incidentId = id('incident');
  const leaseId = id('lease');
  // The namespace row is a singleton.  Each fixture round must be the exact
  // current lease; an old sealed row is deliberately not enough to admit a
  // host-wide placement gate.
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs
    (namespace,incident_id,source_host_id,lease_id,state)
    VALUES ('development',${incidentId},${hostA},${leaseId},'quiescing')`;
  await pg`INSERT INTO juicefs_filesystem_recovery_rounds
    (id,namespace,global_incident_id,recovery_lease_id,round_number,state,enrolled_fleet_digest,participant_set_digest,obligation_set_digest,sealed_at)
    VALUES (${roundId},'development',${incidentId},${leaseId},${sequence},'sealed',${digest(1)},${digest(2)},${digest(3)},now())`;
  for (const hostId of hostIds) {
    await pg`INSERT INTO juicefs_filesystem_recovery_round_observations
      (id,round_id,host_id,observation_digest,observed_at,incident)
      VALUES (${id('observation')},${roundId},${hostId},${digest(4)},now(),null)`;
  }
  return roundId;
}

async function clearRound(roundId: string) {
  const [round] = await pg`SELECT global_incident_id,recovery_lease_id FROM juicefs_filesystem_recovery_rounds WHERE id=${roundId}`;
  await pg`DELETE FROM juicefs_filesystem_recovery_maintenance_members WHERE round_id=${roundId}`;
  await pg`DELETE FROM juicefs_filesystem_recovery_round_observations WHERE round_id=${roundId}`;
  await pg`DELETE FROM juicefs_filesystem_recovery_rounds WHERE id=${roundId}`;
  if (round) await pg`DELETE FROM juicefs_filesystem_recovery_epochs
    WHERE namespace='development' AND incident_id=${round.global_incident_id} AND lease_id=${round.recovery_lease_id}`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  hostA = await makeHost(pg, { state:'ready', region:'maintenance-test' });
  hostB = await makeHost(pg, { state:'ready', region:'maintenance-test' });
  hostOutside = await makeHost(pg, { state:'ready', region:'maintenance-test' });
  for (const hostId of [hostA, hostB, hostOutside]) {
    await pg`UPDATE hosts
      SET cpu_total=32, ram_total_mb=32768, disk_total_gb=1024,
          secret_policy_v=741, proxy_reachable=true,
          metadata=${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, load1: 0, diskUsage: { fsTotalBytes: 10_000_000_000_000, fsAvailBytes: 9_000_000_000_000 } })},
          last_heartbeat=now()
      WHERE id=${hostId}`;
  }
  await pg`INSERT INTO juicefs_host_enrollments(namespace,host_id,operation_id,state) VALUES
    ('development',${hostA},${id('enrollment')},'succeeded'),
    ('development',${hostB},${id('enrollment')},'succeeded')`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_filesystem_recovery_maintenance_members WHERE host_id IN (${hostA},${hostB},${hostOutside})`;
  await pg`DELETE FROM juicefs_filesystem_recovery_round_observations WHERE host_id IN (${hostA},${hostB},${hostOutside})`;
  await pg`DELETE FROM juicefs_filesystem_recovery_rounds WHERE global_incident_id LIKE ${`jffrmg_incident_${suffix}%`}`;
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id IN (${hostA},${hostB},${hostOutside})`;
  await pg`DELETE FROM hosts WHERE id IN (${hostA},${hostB},${hostOutside})`;
  await pg.end();
});

dbTest('sealed-round maintenance is exact, rejects changed enrollment, and blocks selected-host placement only after explicit admission', async () => {
  const expectedHosts = [hostA, hostB].sort();

  const admittedRound = await makeSealedRound();
  try {
    const first = await admitJuicefsFilesystemRecoveryMaintenance(admittedRound);
    expect(first).toEqual({ roundId:admittedRound, hostIds:expectedHosts, replay:false });
    expect(await admitJuicefsFilesystemRecoveryMaintenance(admittedRound)).toEqual({ roundId:admittedRound, hostIds:expectedHosts, replay:true });
    const members = await pg`SELECT host_id,state,released_at FROM juicefs_filesystem_recovery_maintenance_members WHERE round_id=${admittedRound} ORDER BY host_id`;
    expect(Array.from(members)).toEqual(expectedHosts.map(host_id => ({ host_id, state:'active', released_at:null })));
  } finally {
    await clearRound(admittedRound);
  }

  const changedRound = await makeSealedRound();
  try {
    await pg`INSERT INTO juicefs_host_enrollments(namespace,host_id,operation_id,state)
      VALUES ('development',${hostOutside},${id('enrollment')},'succeeded')`;
    await expect(admitJuicefsFilesystemRecoveryMaintenance(changedRound)).rejects.toMatchObject({
      code:'juicefs_recovery_maintenance_members_changed',
    } satisfies Partial<JuicefsRecoveryMaintenanceError>);
    const members = await pg`SELECT id FROM juicefs_filesystem_recovery_maintenance_members WHERE round_id=${changedRound}`;
    expect(members).toHaveLength(0);
  } finally {
    await pg`DELETE FROM juicefs_host_enrollments WHERE host_id=${hostOutside}`;
    await clearRound(changedRound);
  }

  const placementRound = await makeSealedRound();
  try {
    // A sealed round alone is evidence, not an automatic maintenance action.
    expect(await reserveCapacity(hostA, capacity)).toBe(true);
    await releaseCapacity(hostA, capacity.cpu, capacity.ramMb, capacity.diskGb);

    await admitJuicefsFilesystemRecoveryMaintenance(placementRound);
    expect(await scheduleOnHost(hostA, capacity)).toBeNull();
    // This is the same pinned path used by start/resume; it is deliberately
    // closed even though normal cordons leave existing residents restartable.
    expect(await reserveCapacity(hostA, capacity)).toBe(false);

    const anywhere = await schedule({ ...capacity, region:null });
    expect(anywhere?.hostId).toBe(hostOutside);
    if (anywhere) await releaseCapacity(anywhere.hostId, capacity.cpu, capacity.ramMb, capacity.diskGb);
    const [selected] = await pg`SELECT state,cpu_allocated,ram_allocated_mb,disk_allocated_gb FROM hosts WHERE id=${hostA}`;
    expect(selected).toMatchObject({ state:'ready', cpu_allocated:0, ram_allocated_mb:0, disk_allocated_gb:0 });
  } finally {
    await clearRound(placementRound);
  }

  const completedRound = await makeSealedRound();
  try {
    await pg`UPDATE juicefs_filesystem_recovery_epochs SET state='completed',completed_at=now() WHERE namespace='development'`;
    await expect(admitJuicefsFilesystemRecoveryMaintenance(completedRound)).rejects.toMatchObject({
      code:'juicefs_recovery_maintenance_round_inactive',
    } satisfies Partial<JuicefsRecoveryMaintenanceError>);
    expect(await pg`SELECT id FROM juicefs_filesystem_recovery_maintenance_members WHERE round_id=${completedRound}`).toHaveLength(0);
  } finally {
    await clearRound(completedRound);
  }
});

dbTest('admission shares seal ordering and never admits a stale completed epoch', async () => {
  const roundId = await makeSealedRound();
  try {
    // Both paths take epoch -> enrollment -> round.  A concurrent seal must
    // serialize rather than form the former round -> enrollment / epoch ->
    // enrollment lock cycle.
    const result = await Promise.race([
      Promise.all([admitJuicefsFilesystemRecoveryMaintenance(roundId), sealJuicefsFilesystemRecoveryRound()]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('seal/admit lock ordering timed out')), 5_000)),
    ]);
    expect(result[0]).toEqual({ roundId, hostIds:[hostA, hostB].sort(), replay:false });
    expect(result[1]).toBe(true);
  } finally {
    await clearRound(roundId);
  }
});
