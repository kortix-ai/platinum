// Regions whose builds run in VMs only.
//
// A host's agent registers metadata.vmBuildV when the host is set to build in VMs
// (host-agent build_vm_room.go): 1 once a VM did a build's work there, 0 when it is set to
// but cannot now. A heartbeat says it again, and changes only a key that is there (api/hosts.ts).
// From the first such host on, a region is switched: every build of it goes to a host
// that can, and waits while there is none. It never goes back by itself, however long
// those hosts are silent. Two steps of a person take a host out of the count:
//
//   it answers        PT_BUILD_VM=1 leaves its host.env and the agent restarts
//   it does not       an admin drains it (api/cluster.ts), or it is set to 'gone'
//
// The reconciler's own drains do not.

import { sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { BUILD_GATED_OPS_SQL, ENDED_PAYLOAD_SQL } from './buildOps';
import { GENERAL_POOL } from './hostPools';
import { regionScope } from './regionSql';

/** hosts.metadata: an admin drained this host. */
export const OPERATOR_DRAIN_KEY = 'operatorDrain';

/** Whether the host of the row `h` counts as one that switched its region. */
export const switchesItsRegion = (h: 'hosts' | 'h' | 'v'): SQL => sql.raw(`(${h}.pool = '${GENERAL_POOL}' AND ${h}.state <> 'gone'
  AND jsonb_exists(COALESCE(${h}.metadata, '{}'::jsonb), 'vmBuildV') AND NOT jsonb_exists(${h}.metadata, '${OPERATOR_DRAIN_KEY}'))`);

/** The metadata of a host an admin puts in `state`. */
export const metadataByOperator = (state: string): SQL => state === 'draining'
  ? sql`(COALESCE(metadata, '{}'::jsonb) - 'selfQuarantined') || jsonb_build_object(${OPERATOR_DRAIN_KEY}::text, true)`
  : sql`COALESCE(metadata, '{}'::jsonb) - 'selfQuarantined' - ${OPERATOR_DRAIN_KEY}::text`;

/** How long a build waits for a host of its region that can take it, as one whose host was lost does (reconciler.ts). */
export const BUILD_WAIT_MAX_MIN = 30;

/**
 * Whether the command `hc` was given to its host `h` to wait there: the host was away
 * already (api/templates.ts pickHealthyBuildHost orWait), so it never had it.
 */
export const waitsForAHost = (h: 'hosts' | 'h'): SQL => sql`(${switchesItsRegion(h)} AND hc.created_at > ${sql.raw(h)}.last_heartbeat)`;

/**
 * Fails the builds of switched regions that waited BUILD_WAIT_MAX_MIN on a host that is
 * not there. One that waits for a slot of a host that is there goes on waiting.
 */
export async function failBuildsWithoutHost(): Promise<void> {
  const rows = await db.execute(sql`
    SELECT hc.id AS cmd, hc.host_id AS host, t.id AS tpl, t.org_id AS org, t.name
      FROM host_commands hc
      JOIN hosts h ON h.id = hc.host_id
      JOIN templates t ON t.id = hc.payload->>'templateId'
     WHERE hc.op IN ${BUILD_GATED_OPS_SQL}
       AND hc.status = 'pending' AND hc.picked_at IS NULL AND hc.finished_at IS NULL
       AND hc.created_at < now() - (${BUILD_WAIT_MAX_MIN} || ' minutes')::interval
       AND t.state = 'building'
       AND ${regionScope(sql`h.region`)}
       AND ${switchesItsRegion('h')}
       AND (h.state <> 'ready' OR h.last_heartbeat < now() - interval '5 minutes')
       AND (h.state <> 'lost' OR ${waitsForAHost('h')})
     LIMIT 50`) as any[];
  if (!rows.length) return;
  const { recordHostEvent } = await import('./hostEvents');
  const { fireWebhook } = await import('./webhookEmitter');
  const why = `no build host was free for ${BUILD_WAIT_MAX_MIN} minutes, try again`;
  for (const r of rows) {
    // Still undelivered: its host may have come back for it just now.
    const ended = await db.execute(sql`
      UPDATE host_commands SET status = 'failed', finished_at = now(), payload = ${ENDED_PAYLOAD_SQL}, error_message = ${why}
       WHERE id = ${r.cmd} AND host_id = ${r.host} AND status = 'pending' AND picked_at IS NULL
      RETURNING id`) as any[];
    if (!ended.length) continue;
    const failed = await dbGlobal.execute(sql`
      UPDATE templates SET state = 'failed', build_logs = COALESCE(build_logs, '') || ${`\n[reconcile] ${why}`}
       WHERE id = ${r.tpl} AND state = 'building' RETURNING id`) as any[];
    if (!failed.length) continue;
    recordHostEvent({
      hostId: r.host, kind: 'template_build_host_lost', severity: 'error',
      message: `template ${r.name}: ${why}`, context: { templateId: r.tpl, orgId: r.org },
    });
    if (r.org) fireWebhook(r.org, 'template.state_updated', { template_id: r.tpl, state: 'failed', reason: 'build_host_lost' });
  }
}
