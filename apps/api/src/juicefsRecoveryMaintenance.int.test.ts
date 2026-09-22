import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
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

async function makeHistoricalRound() {
  const roundId = id('round'), incidentId = id('incident'), leaseId = id('lease');
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs(namespace,incident_id,source_host_id,lease_id,state) VALUES ('development',${incidentId},${hostA},${leaseId},'quiescing')`;
  await pg`INSERT INTO juicefs_filesystem_recovery_rounds (id,namespace,global_incident_id,recovery_lease_id,round_number,state,enrolled_fleet_digest,participant_set_digest,obligation_set_digest,sealed_at) VALUES (${roundId},'development',${incidentId},${leaseId},${sequence},'sealed',${digest(1)},${digest(2)},${digest(3)},now())`;
  for (const hostId of [hostA, hostB]) await pg`INSERT INTO juicefs_filesystem_recovery_round_observations (id,round_id,host_id,observation_digest,observed_at,incident) VALUES (${id('observation')},${roundId},${hostId},${digest(4)},now(),null)`;
  return roundId;
}
async function clearRound(roundId: string) {
  const [round] = await pg`SELECT global_incident_id,recovery_lease_id FROM juicefs_filesystem_recovery_rounds WHERE id=${roundId}`;
  await pg`DELETE FROM juicefs_filesystem_recovery_maintenance_members WHERE round_id=${roundId}`;
  await pg`DELETE FROM juicefs_filesystem_recovery_round_observations WHERE round_id=${roundId}`;
  await pg`DELETE FROM juicefs_filesystem_recovery_rounds WHERE id=${roundId}`;
  if (round) await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace='development' AND incident_id=${round.global_incident_id} AND lease_id=${round.recovery_lease_id}`;
}
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  hostA = await makeHost(pg, { state: 'ready', region: 'maintenance-test' });
  hostB = await makeHost(pg, { state: 'ready', region: 'maintenance-test' });
  hostOutside = await makeHost(pg, { state: 'ready', region: 'maintenance-test' });
  for (const hostId of [hostA, hostB, hostOutside]) await pg`UPDATE hosts SET cpu_total=32,ram_total_mb=32768,disk_total_gb=1024,secret_policy_v=741,proxy_reachable=true,metadata=${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, load1: 0, diskUsage: { fsTotalBytes: 10_000_000_000_000, fsAvailBytes: 9_000_000_000_000 } })},last_heartbeat=now() WHERE id=${hostId}`;
});
afterAll(async () => { if (pg) await pg.end(); });

dbTest('seeded historical maintenance membership continues to fence every placement path', async () => {
  const roundId = await makeHistoricalRound();
  try {
    // Production no longer creates these rows; this fixture represents an
    // already-persisted recovery membership that must remain fail-closed.
    for (const hostId of [hostA, hostB]) await pg`INSERT INTO juicefs_filesystem_recovery_maintenance_members(id,round_id,host_id,state) VALUES (${id('member')},${roundId},${hostId},'active')`;
    expect(await reserveCapacity(hostA, capacity)).toBe(false);
    expect(await scheduleOnHost(hostA, capacity)).toBeNull();
    const anywhere = await schedule({ ...capacity, region: null });
    expect(anywhere?.hostId).toBe(hostOutside);
    if (anywhere) await releaseCapacity(anywhere.hostId, capacity.cpu, capacity.ramMb, capacity.diskGb);
  } finally { await clearRound(roundId); }
});
