// Explicit host-wide recovery maintenance gate.
//
// This is deliberately not ordinary root-loss handling: it is admitted only
// against an already sealed round and blocks placement without setting a host
// to `draining` (which would cold-migrate unrelated stopped guests).  No public
// route or release transition exists until the absence prove/freeze protocol
// supplies an exact owned receipt validator.

import { and, eq, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { hosts, juicefsFilesystemRecoveryEpochs, juicefsFilesystemRecoveryMaintenanceMembers, juicefsFilesystemRecoveryRoundObservations, juicefsFilesystemRecoveryRounds, juicefsHostEnrollments } from './db/schema';

export class JuicefsRecoveryMaintenanceError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** SQL predicate shared by every placement path. It is intentionally
 * unconditional for the named-host/start/resume paths too: an explicit
 * maintenance window is unlike a reversible cordon and must not allow a
 * stopped resident guest to restart on a selected host. */
export const juicefsRecoveryMaintenanceHostGate = (hostId: any = hosts.id) => sql`NOT EXISTS (
  SELECT 1
    FROM ${juicefsFilesystemRecoveryMaintenanceMembers} maintenance
   WHERE maintenance.host_id = ${hostId} AND maintenance.state = 'active'
)`;

/** Internal admission used by the forthcoming owned absence protocol. It binds
 * exactly the hosts frozen into the sealed round; a changed enrollment or a
 * partial prior admission remains closed rather than being silently repaired.
 * This does not dispatch a host command and intentionally has no release API. */
export async function admitJuicefsFilesystemRecoveryMaintenance(roundId: string): Promise<{ roundId: string; hostIds: string[]; replay: boolean }> {
  return db.transaction(async (tx) => {
    // Resolve the claimed round without taking its row lock.  Recovery-round
    // sealing takes the singleton epoch, then enrollment, then the round;
    // admission must use that same order or an enrollment change can deadlock
    // a concurrent seal.  The locked read below revalidates this identity.
    const [claimed] = await tx.select({
      id: juicefsFilesystemRecoveryRounds.id,
      globalIncidentId: juicefsFilesystemRecoveryRounds.globalIncidentId,
      recoveryLeaseId: juicefsFilesystemRecoveryRounds.recoveryLeaseId,
      state: juicefsFilesystemRecoveryRounds.state,
    }).from(juicefsFilesystemRecoveryRounds).where(eq(juicefsFilesystemRecoveryRounds.id, roundId)).limit(1);
    if (!claimed || claimed.state !== 'sealed') {
      throw new JuicefsRecoveryMaintenanceError('juicefs_recovery_maintenance_round_unsealed', 'maintenance requires an exact sealed recovery round');
    }
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(
      juicefsFilesystemRecoveryEpochs.namespace, 'development',
    )).limit(1).for('update');
    if (!epoch || epoch.state === 'completed' || epoch.incidentId !== claimed.globalIncidentId || epoch.leaseId !== claimed.recoveryLeaseId) {
      throw new JuicefsRecoveryMaintenanceError('juicefs_recovery_maintenance_round_inactive', 'maintenance requires the current active recovery epoch and lease');
    }
    // `FOR UPDATE` protects the rows we read, not a concurrent enrollment
    // INSERT. This short table lock makes the exact enrollment comparison and
    // member journal insert one atomic admission decision.  Normal placement
    // only reads the member table and is not blocked by this one-time step.
    await tx.execute(sql`LOCK TABLE ${juicefsHostEnrollments} IN SHARE ROW EXCLUSIVE MODE`);
    await tx.execute(sql`LOCK TABLE ${juicefsFilesystemRecoveryMaintenanceMembers} IN SHARE ROW EXCLUSIVE MODE`);
    const [round] = await tx.select().from(juicefsFilesystemRecoveryRounds).where(eq(
      juicefsFilesystemRecoveryRounds.id, roundId,
    )).limit(1).for('update');
    if (!round || round.state !== 'sealed') {
      throw new JuicefsRecoveryMaintenanceError('juicefs_recovery_maintenance_round_unsealed', 'maintenance requires an exact sealed recovery round');
    }
    if (round.globalIncidentId !== epoch.incidentId || round.recoveryLeaseId !== epoch.leaseId) {
      throw new JuicefsRecoveryMaintenanceError('juicefs_recovery_maintenance_round_inactive', 'maintenance round no longer belongs to the current active recovery lease');
    }
    const observations = await tx.select({ hostId: juicefsFilesystemRecoveryRoundObservations.hostId })
      .from(juicefsFilesystemRecoveryRoundObservations).where(eq(juicefsFilesystemRecoveryRoundObservations.roundId, round.id))
      .orderBy(juicefsFilesystemRecoveryRoundObservations.hostId).for('update');
    const enrolled = await tx.select({ hostId: juicefsHostEnrollments.hostId }).from(juicefsHostEnrollments).where(and(
      eq(juicefsHostEnrollments.namespace, 'development'), eq(juicefsHostEnrollments.state, 'succeeded'),
    )).orderBy(juicefsHostEnrollments.hostId).for('update');
    const hostIds = observations.map(row => row.hostId);
    if (!hostIds.length || JSON.stringify(hostIds) !== JSON.stringify(enrolled.map(row => row.hostId))) {
      throw new JuicefsRecoveryMaintenanceError('juicefs_recovery_maintenance_members_changed', 'sealed round observations no longer match the exact enrolled host set');
    }
    const existing = await tx.select({ hostId: juicefsFilesystemRecoveryMaintenanceMembers.hostId, state: juicefsFilesystemRecoveryMaintenanceMembers.state })
      .from(juicefsFilesystemRecoveryMaintenanceMembers).where(eq(juicefsFilesystemRecoveryMaintenanceMembers.roundId, round.id))
      .orderBy(juicefsFilesystemRecoveryMaintenanceMembers.hostId).for('update');
    if (existing.length) {
      if (existing.every(row => row.state === 'active') && JSON.stringify(existing.map(row => row.hostId)) === JSON.stringify(hostIds)) {
        return { roundId: round.id, hostIds, replay: true };
      }
      throw new JuicefsRecoveryMaintenanceError('juicefs_recovery_maintenance_journal_conflict', 'maintenance journal is not the exact active sealed-round membership');
    }
    await tx.insert(juicefsFilesystemRecoveryMaintenanceMembers).values(hostIds.map(hostId => ({
      id: `jffrmm_${ulid()}`, roundId: round.id, hostId, state: 'active',
    })));
    return { roundId: round.id, hostIds, replay: false };
  });
}
