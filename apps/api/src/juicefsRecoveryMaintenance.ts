// Explicit host-wide recovery maintenance gate.
//
// This remains deliberately distinct from ordinary root-loss handling. New
// maintenance admission was retired with the prove/freeze pipeline, but rows
// already persisted by an older CP still block placement until their supported
// lifecycle can retire them; silently ignoring them would re-enable a host
// that historical recovery explicitly fenced.

import { sql } from 'drizzle-orm';
import { hosts, juicefsFilesystemRecoveryMaintenanceMembers } from './db/schema';

/** SQL predicate shared by every placement path. It is intentionally
 * unconditional for the named-host/start/resume paths too: an explicit
 * maintenance window is unlike a reversible cordon and must not allow a
 * stopped resident guest to restart on a selected host. */
export const juicefsRecoveryMaintenanceHostGate = (hostId: any = hosts.id) => sql`NOT EXISTS (
  SELECT 1
    FROM ${juicefsFilesystemRecoveryMaintenanceMembers} maintenance
   WHERE maintenance.host_id = ${hostId} AND maintenance.state = 'active'
)`;
