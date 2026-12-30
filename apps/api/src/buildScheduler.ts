// Where a template build runs, and how a queue of builds drains.
//
// PROD 2026-10-24. One eu-west host was handed 8 builds in a row while other
// hosts sat idle. It runs 2 builds at a time, so the rest waited on the host for
// a slot, invisible, with the visibility clock running: one waited 73 min,
// another hit the 6000 s timeout before it started. The same host failed every
// build of one image lineage (8 of 8) that built on another host 6 of 6.
//
// Three rules fix that:
//   - the claim hands a host at most its build slots (hostCommandClaim.ts), so
//     the queue is `pending` rows in the control plane;
//   - a pending build on a host with no free slot moves to a host that has one
//     (reconcileQueuedBuilds). A pending row was never delivered, so nothing
//     can be running it;
//   - a lineage that keeps failing on one host while it builds elsewhere goes
//     elsewhere (lineageAvoidHosts).
//
// A build's last retry also moves (api/hosts.ts, buildMoveTarget): a retry
// re-queues on the host that just failed it, which then has a free slot, so a
// host-caused failure used to run all of its attempts on that host.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { BUILD_GATED_OPS_LITERAL_SQL, BUILD_GATED_OPS_SQL, HOST_BUILD_SLOTS_SQL, safeIntEnv } from './buildOps';
import { regionScope } from './regionSql';
import { waitsForAHost } from './buildVmHosts';
import { wakeHost } from './commandWake';
import { isDeterministicInputFailure, keepsFolder, NO_RAILPACK_HOST, NO_ROOM_HOST } from './buildRetry';

// How long a build waits as `pending` on a full host before it may move. It
// only moves to a host with a free slot now, so moving early never delays it;
// the floor only absorbs the race with the source host's next poll. The pass
// runs every 5 s on its own loop (startReconciler).
export const BUILD_REBALANCE_AFTER_S = safeIntEnv('PT_BUILD_REBALANCE_AFTER_S', 15, { min: 5, max: 3600 });

// How far back a lineage's outcomes count toward host health.
const LINEAGE_WINDOW_H = 6;

// Failures that end whatever a host was running, so say nothing about the host:
// a cancel, a roll kill, a reaped visibility timeout. Nor does a build it had no
// room for.
const NOT_THE_HOSTS_FAULT = ['cancelled', 'host-agent restarted mid-op', 'past visibility_timeout', NO_ROOM_HOST];

/**
 * The lineage of a template name: the name without its content hash.
 * `kortix-default-4031cc6b0af3` → `kortix-default`. A name with no hash suffix
 * is its own lineage (a rebuild of the same name).
 */
export function buildLineage(name: string): string {
  return name.replace(/-[0-9a-f]{8,}$/, '');
}

/**
 * Pure: the hosts a lineage should avoid, from its recent outcomes. A host is
 * avoided when the lineage failed there and never succeeded there, while it
 * succeeded on some other host. Without a success elsewhere a failure says
 * nothing about the host (it is most likely the build itself).
 */
export function hostsToAvoid(outcomes: readonly { hostId: string; ok: boolean }[]): string[] {
  const okHosts = new Set(outcomes.filter((o) => o.ok).map((o) => o.hostId));
  if (okHosts.size === 0) return [];
  const failed = new Set(outcomes.filter((o) => !o.ok && !okHosts.has(o.hostId)).map((o) => o.hostId));
  return [...failed];
}

/**
 * Hosts where this org's build lineage keeps failing but builds elsewhere.
 * Never throws: health is a preference, and a failed read must not fail a build.
 */
export async function lineageAvoidHosts(orgId: string | null | undefined, name: string): Promise<string[]> {
  try {
    return await readLineageAvoidHosts(orgId, name);
  } catch (e: any) {
    console.warn(`[build-scheduler] lineage health read failed (placing without it): ${e?.message ?? e}`);
    return [];
  }
}

/**
 * A lineage's build outcomes of the last LINEAGE_WINDOW_H hours: the read behind
 * lineageAvoidHosts, exported for its plan test (buildLineageIndex.int.test.ts).
 *
 * Only failures that can be the host's count against it. A roll kill or a
 * reaped visibility timeout ends whatever the host was running, and an input
 * that cannot build (their Dockerfile, their image ref, their context) fails
 * on every host; either would push a lineage off a healthy host because a
 * later revision built elsewhere. A RUN step exiting non-zero still counts:
 * a host with broken egress or DNS fails exactly that way (2026-10-24).
 *
 * The window is found through host_commands_build_created_idx, which holds the
 * build commands only, so the op list is literal (BUILD_GATED_OPS_LITERAL_SQL).
 * Through host_cmd_created_idx the read walked every command of the six hours
 * to find the builds: PROD 2026-11-03, 33,381 rows for 27 builds, 13,932 pages
 * from disk, 8.7 s (read-only EXPLAIN ANALYZE), and one placement at 13:54 UTC
 * hit the 30 s statement timeout.
 */
export function lineageOutcomesQuery(orgId: string, lineage: string) {
  return sql`
    SELECT hc.host_id AS "hostId", hc.status = 'done' AS ok, t.name,
           hc.error_message AS err,
           CASE WHEN hc.status = 'failed' THEN right(hc.result->>'buildLogs', 8192) END AS logs,
           hc.payload->'retryMovedFrom'->>'hostId' AS "movedFrom",
           hc.payload->'retryMovedFrom'->>'err' AS "movedErr"
      FROM host_commands hc
      JOIN templates t ON t.id = hc.payload->>'templateId'
     WHERE hc.created_at > now() - (${LINEAGE_WINDOW_H} || ' hours')::interval
       AND hc.op IN ${BUILD_GATED_OPS_LITERAL_SQL}
       AND hc.status IN ('done', 'failed')
       ${sql.join(NOT_THE_HOSTS_FAULT.map((m) => sql`AND COALESCE(hc.error_message, '') NOT LIKE ${'%' + m + '%'}`), sql` `)}
       AND t.org_id = ${orgId}
       AND left(t.name, ${lineage.length}) = ${lineage}
     LIMIT 500
  `;
}

async function readLineageAvoidHosts(orgId: string | null | undefined, name: string): Promise<string[]> {
  if (!orgId || typeof name !== 'string' || !name) return [];
  const lineage = buildLineage(name);
  const rows = await db.execute(lineageOutcomesQuery(orgId, lineage));
  const mine = (rows as any[])
    .filter((r) => typeof r?.name === 'string' && typeof r?.hostId === 'string' && buildLineage(r.name) === lineage);
  const outcomes = mine
    .filter((r) => r.ok === true || !isDeterministicInputFailure(r.err, r.logs))
    .map((r) => ({ hostId: r.hostId as string, ok: r.ok === true }));
  // A final retry that moved (api/hosts.ts) leaves one row, on the host it moved
  // to. The host it left failed the earlier attempts and still counts.
  for (const r of mine) {
    if (typeof r.movedFrom !== 'string' || !r.movedFrom) continue;
    const err = String(r.movedErr ?? '');
    if (NOT_THE_HOSTS_FAULT.some((m) => err.includes(m)) || isDeterministicInputFailure(err, null)) continue;
    outcomes.push({ hostId: r.movedFrom, ok: false });
  }
  const avoid = hostsToAvoid(outcomes);
  if (avoid.length) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const hostId of avoid) {
      recordHostEvent({
        hostId,
        kind: 'template_build_lineage_failing',
        severity: 'warn',
        message: `builds of ${lineage} fail on this host but succeed on another; new ones go elsewhere`,
        context: { orgId, lineage },
        dedupeWithinMinutes: 60,
      });
    }
  }
  return avoid;
}

/**
 * What a queued build's command says of the hosts it can go to, for pickHealthyBuildHost:
 * what they must have, and those to avoid because they had no room for it (afterRefusal).
 */
export function hostNeeds(payload: unknown) {
  const p = (payload ?? {}) as { builder?: unknown; store?: unknown; login?: unknown; tokenSealed?: unknown; staticDir?: unknown; noRoomOn?: unknown };
  return {
    railpack: p.builder === 'railpack' ? 'require' as const : undefined,
    ownStore: p.store === 'own',
    login: p.login === true,
    asksToken: !!p.tokenSealed,
    siteFolder: keepsFolder(p),
    avoidHostIds: Array.isArray(p.noRoomOn) ? p.noRoomOn as string[] : [],
  };
}

/**
 * Where a build leaving its host should go: a healthy host in its region with a
 * free build slot that its lineage is not failing on. Null when there is none;
 * the build then stays where it is.
 *
 * `sourceCanRun`: the source is live and has a free slot (the final retry), so
 * only a fresh, uncordoned host beats it. The pick falls back to cordoned and
 * stale hosts because a queued build otherwise waits on a host that cannot run
 * it; a retry that leaves a healthy host for one of those would likely stall.
 */
export async function buildMoveTarget(
  // `payload`: its command's. It moves only to a host that has what it needs.
  build: { orgId: string | null | undefined; name: string; region: string | null | undefined; payload?: unknown },
  srcHostId: string,
  opts: { sourceCanRun?: boolean } = {},
): Promise<string | null> {
  const needs = hostNeeds(build.payload);
  const avoid = [...needs.avoidHostIds, ...await lineageAvoidHosts(build.orgId, build.name)];
  const { pickHealthyBuildHost } = await import('./api/templates');
  // The pick counts pending builds as load, so each move is seen by the next.
  // forMove: a full or avoided host without a GPU never hides a GPU host with a free slot.
  const target = await pickHealthyBuildHost(build.region ?? undefined, srcHostId, { ...needs, avoidHostIds: avoid, forMove: true });
  if (!target || target.freeSlots <= 0 || avoid.includes(target.id)) return null;
  if (opts.sourceCanRun && (target.cordoned || target.stale)) return null;
  return target.id;
}

/**
 * Where a build goes that `hostId` refused (buildRetry.ts hostRefusal), busy or not, and what
 * changes in its command; null when no host is left for it. `hostId` itself is asked again only
 * when it is the last that can, as it may have been rolled since. One that had no room is not.
 */
export async function afterRefusal(cmd: { op: string; payload: unknown }, hostId: string, refusal: string): Promise<{ hostId: string; payload: Record<string, unknown> } | null> {
  const was = (cmd.payload ?? {}) as Record<string, unknown>;
  if (typeof was.templateId !== 'string') return null;
  const [t] = await db.execute(sql`
    SELECT COALESCE(t.region, h.region) AS region FROM templates t, hosts h
     WHERE t.id = ${was.templateId} AND h.id = ${hostId} AND t.state = 'building'`) as any[];
  if (!t) return null;
  const { pickHealthyBuildHost, railpackRetry } = await import('./api/templates');
  const payload = refusal === NO_RAILPACK_HOST ? railpackRetry(cmd.op, was)
    : refusal === NO_ROOM_HOST ? { noRoomOn: [...hostNeeds(was).avoidHostIds, hostId] } : {};
  const needs = hostNeeds({ ...was, ...payload });
  const host = await pickHealthyBuildHost(t.region ?? undefined, null, { ...needs, avoidHostIds: [...needs.avoidHostIds, hostId] });
  return host && !needs.avoidHostIds.includes(host.id) ? { hostId: host.id, payload } : null;
}

/**
 * A build's command now belongs to another host. Completion re-pins the
 * template to the host that finishes it (api/hosts.ts ratify); this keeps the
 * pin right while the build runs, and tells the new host it has work.
 */
export async function followMovedBuild(templateId: string, srcHostId: string, targetHostId: string): Promise<void> {
  await dbGlobal.execute(sql`
    UPDATE templates SET host_id = ${targetHostId}
     WHERE id = ${templateId} AND state = 'building' AND host_id = ${srcHostId}
  `).catch(() => {});
  wakeHost(targetHostId);
}

/**
 * Move builds that wait `pending` on a host that cannot start them (no free
 * slot, or not polling) to a healthy host in the same region with a free slot.
 * A lost host's pending builds are reconcileWedgedTemplateBuilds' job, except those
 * that were put there to wait (pickHealthyBuildHost orWait): it was away already.
 */
export async function reconcileQueuedBuilds(): Promise<void> {
  const rows = await db.execute(sql`
    SELECT hc.id AS cmd_id, hc.host_id AS src_host_id, hosts.region AS src_region, hc.payload,
           t.id AS template_id, t.org_id, t.name AS template_name, t.region AS template_region
      FROM host_commands hc
      JOIN hosts ON hosts.id = hc.host_id
      JOIN templates t ON t.id = hc.payload->>'templateId'
     WHERE hc.op IN ${BUILD_GATED_OPS_SQL}
       AND hc.status = 'pending' AND hc.picked_at IS NULL AND hc.finished_at IS NULL
       AND hc.created_at < now() - (${BUILD_REBALANCE_AFTER_S} || ' seconds')::interval
       AND t.state = 'building'
       AND (hosts.state <> 'lost' OR ${waitsForAHost('hosts')})
       AND ${regionScope(sql`hosts.region`)}
       AND (
         hosts.state <> 'ready'
         OR hosts.last_heartbeat < now() - interval '60 seconds'
         OR (SELECT count(*) FROM host_commands busy
              WHERE busy.host_id = hc.host_id AND busy.op IN ${BUILD_GATED_OPS_SQL}
                AND busy.status = 'in_progress' AND busy.finished_at IS NULL) >= ${HOST_BUILD_SLOTS_SQL}
       )
     ORDER BY hc.created_at ASC
     LIMIT 20
  `);
  if (!(rows as any[]).length) return;

  const { recordHostEvent } = await import('./hostEvents');
  for (const row of rows as any[]) {
    const target = await buildMoveTarget(
      { orgId: row.org_id, name: row.template_name, region: row.template_region ?? row.src_region, payload: row.payload },
      row.src_host_id,
    );
    if (!target) continue;

    // The fence: still pending, still undelivered, still on the source host.
    const moved = await db.execute(sql`
      UPDATE host_commands SET host_id = ${target}
       WHERE id = ${row.cmd_id} AND status = 'pending' AND picked_at IS NULL
         AND finished_at IS NULL AND host_id = ${row.src_host_id}
      RETURNING id
    `);
    if (!(moved as any[]).length) continue; // the source host claimed it first
    await followMovedBuild(row.template_id, row.src_host_id, target);
    recordHostEvent({
      hostId: target,
      kind: 'template_build_rebalanced',
      severity: 'info',
      message: `template ${row.template_name} build moved from ${row.src_host_id}, which had no free build slot`,
      context: { templateId: row.template_id, orgId: row.org_id, fromHostId: row.src_host_id },
    });
    console.warn(`[build-scheduler] moved build of ${row.template_name} (${row.template_id}) ${row.src_host_id} → ${target}`);
  }
}
