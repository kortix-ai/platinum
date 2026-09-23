// CAN THIS CONTROL PLANE PIN A TEMPLATE TO A HOST?
//
// `templates` is a GLOBAL table and `hosts` is a REGIONAL one (db/ownership.ts),
// and templates.host_id carries a foreign key to hosts(id). In the home region
// both live in the same database and the pin is valid. On any OTHER control
// plane the building host does not exist in the global database, so the row is
// rejected outright:
//
//   POST /v1/sandboxes {"image": {...}} on us-east, 2026-09-17
//   → 500 "insert or update on table \"templates\" violates foreign key
//      constraint \"templates_host_id_hosts_id_fk\""
//
// That is the primary new-region flow — a customer asking for an image the
// region has never seen — so it has to work without a schema change to the
// shared catalogue.
//
// The pin means little anyway: a CHUNKED template clears it the moment its
// manifest lands (db/schema.ts), and the build itself is routed by the host
// command, not by this column. It matters in exactly one case — a build that
// finished but whose rootfs never reached object storage, where the only copy
// is on the completing host's disk. A regional control plane cannot express
// that in a global row, so it fails the build loudly instead of publishing a
// `ready` template nothing can place (api/hosts.ts).

import { GLOBAL_DB_IS_SEPARATE } from './db/global';

/** True when a host id written into the template catalogue would resolve. */
export const CAN_PIN_TEMPLATE_HOST = !GLOBAL_DB_IS_SEPARATE;

/** The host id to store on a template row: the real one at home, null elsewhere. */
export function pinnableHostId(hostId: string | null | undefined): string | null {
  if (!hostId) return null;
  return CAN_PIN_TEMPLATE_HOST ? hostId : null;
}
