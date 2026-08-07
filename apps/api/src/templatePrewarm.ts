// Pre-assemble hot template rootfs images on every host, so the FIRST sandbox
// to land on a host doesn't pay the assembly cost inside a user's session.
//
// THE MEASUREMENT (prod, 2026-08-05). First create of a template generation on a
// given host: p50 11.03s, p95 13.57s. Every create after it on that host: p50
// 1.57s. The cost is NOT S3 — of the slow materializes fleet-wide, 89% had
// s3_hit=0 bytes_fetched=0, e.g. `local_hit=20480 s3_hit=0 bytes_fetched=0
// elapsed=11.126s`: the chunks were already local and the time went into
// reflink-assembling ~20480 of them into a 20 GiB rootfs.
//
// WHY IT KEEPS HAPPENING: Kortix spawned from 86 distinct template generations
// in 7 days (every ppwarm/patch mints a new one), and the scheduler only prefers
// hosts that already hold the rootfs. A brand-new generation is on ZERO hosts,
// so the first placement is a lottery and whoever wins pays ~11s of a real
// session — which is most of the gap against Daytona's ~6s.
//
// This is the PLAIN chunked rootfs, deliberately not the stateful/snapshot path:
// same assembly sandbox.create already performs, just done before a user needs
// it. Nothing here boots a VM.
//
// Cost control, because "warm everything everywhere" would be a storm:
//   - only templates actually spawned recently (HOT_WINDOW)
//   - only ready, uncordoned, heartbeating hosts
//   - a hard cap of in-flight prewarms per host, so it never queues behind itself
//   - the host runs it under heavyOp, so a booting guest always wins the disk

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { hosts, templates, sandboxes, hostCommands } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { regionScope } from './regionSql';
import { wakeHost } from './commandWake';

// A template counts as HOT if something spawned from it recently. Long enough to
// cover a working day's generations, short enough that we don't warm the fleet
// with images nobody will ask for again.
const HOT_WINDOW = '24 hours';

// Per cycle. The reconciler runs continuously, so this is a rate, not a limit:
// small enough that prewarming never looks like a storm, large enough that a
// newly added host fills in minutes.
const MAX_PREWARMS_PER_CYCLE = 3;

// Never let prewarms pile up on one host. Assembly is disk-heavy; two at once on
// the same box is already more than we want competing with real boots.
const MAX_INFLIGHT_PER_HOST = 1;

type Row = {
  host_id: string;
  template_id: string;
  rootfs_path: string;
  manifest_s3_key: string;
  total_size_bytes: string | number | null;
  dir: string;
};

export async function prewarmTemplates(): Promise<void> {
  // The host reports presence as metadata.templatePresence.templates[] with
  // {name, hasRootfs, sizeBytes}, where `name` is the on-disk DIRECTORY
  // (org_x__tpl-name), not the template id — hence the regexp against
  // rootfs_path (/var/platinum/data/templates/<dir>/rootfs.ext4).
  const missing = (await db.execute(sql`
    WITH hot AS (
      SELECT t.id, t.rootfs_path, t.manifest_s3_key, t.total_size_bytes,
             t.org_id, t.name,
             (regexp_match(t.rootfs_path, '/templates/([^/]+)/'))[1] AS dir
        FROM ${templates} t
       WHERE t.state = 'ready'
         AND t.manifest_s3_key IS NOT NULL
         AND t.rootfs_path IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM ${sandboxes} s
            WHERE s.template_id = t.id
              AND s.created_at > NOW() - ${sql.raw(`INTERVAL '${HOT_WINDOW}'`)}
         )
    )
    SELECT h.id AS host_id, hot.id AS template_id, hot.rootfs_path,
           hot.manifest_s3_key, hot.total_size_bytes, hot.dir
      FROM ${hosts} h
      CROSS JOIN hot
     WHERE h.state = 'ready'
       AND COALESCE(h.metadata->>'cordoned', '') <> 'true'
       AND extract(epoch from now() - h.last_heartbeat) < 60
       AND ${regionScope(sql`h.region`)}
       AND hot.dir IS NOT NULL
       -- and the dir we would CREATE is the same one the reaper agrees to KEEP.
       --
       -- PROD 2026-08-06: this pass fought the host's template reaper ~465 times
       -- per template per host for three hours -- 1078 real materializations of
       -- disk and S3 I/O, competing with customer boots, achieving nothing.
       --
       --   19:36:24  prewarm materialize=5363ms (tpl_01KWH25GMN...)
       --   19:36:39  heartbeat: reaped 1 orphaned template dir(s)
       --   19:37:18  prewarm materialize=1737ms (tpl_01KWH25GMN...)
       --   19:37:39  heartbeat: reaped 1 orphaned template dir(s)
       --
       -- The two disagree on the directory name. We materialize into
       -- templates.rootfs_path; the reaper's keep-set (api/hosts.ts) derives
       -- lower(org_id)||'__'||name. For templates whose org CHANGED after the
       -- build, rootfs_path still carries the OLD org prefix:
       --
       --   rootfs_path dir : org_01kvjsrfeqqqk4g1xgxt9sxkpt__kortix-default-2d43c6bc5aed
       --   keep-set dir    : org_01kve121txmt2h3jw4raetz3fv__kortix-default-2d43c6bc5aed
       --
       -- so every dir we created was, by the reaper's rule, an orphan. Warming
       -- something that is about to be deleted is worse than not warming it: the
       -- create still pays full cost AND the fleet burns I/O in a loop.
       --
       -- Skipping these leaves the underlying rootfs_path/org_id inconsistency
       -- visible rather than papered over -- it is a real data bug worth fixing
       -- separately, and a template in that state simply never gets prewarmed.
       AND hot.dir = CASE WHEN hot.org_id IS NULL THEN hot.name
                          ELSE lower(hot.org_id) || '__' || hot.name END
       -- the host does not already have this rootfs assembled
       AND NOT EXISTS (
         SELECT 1
           FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(h.metadata->'templatePresence'->'templates') = 'array'
                       THEN h.metadata->'templatePresence'->'templates'
                       ELSE '[]'::jsonb END) e
          WHERE e.value->>'name' = hot.dir
            AND COALESCE((e.value->>'hasRootfs')::boolean, false)
       )
       -- and we are not already warming it (or anything else) there
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} c
          WHERE c.host_id = h.id
            AND c.op = 'template.materialize'
            AND c.status IN ('pending', 'running', 'in_progress')
       )
       -- and this host actually UNDERSTANDS the op.
       --
       -- The CP deploys ahead of the hosts by design ("CP↔host-agent are kept
       -- backward-compatible across a deploy, so the CP can lead the hosts
       -- safely" — deploy-cp.yml). A brand-new op breaks that contract: an
       -- un-rolled agent answers "unknown op: template.materialize", and a pass
       -- that re-enqueues every cycle turns one missing feature into a failure
       -- storm. PROD 2026-08-06: ~40 failed commands per 5 minutes, paging
       -- continuously, purely because the CP shipped before the host roll.
       --
       -- So the pass disables itself per host on that exact answer, and re-enables
       -- itself automatically once the host is rolled and stops saying it.
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} c
          WHERE c.host_id = h.id
            AND c.op = 'template.materialize'
            AND c.error_message ILIKE '%unknown op%'
            AND c.created_at > NOW() - INTERVAL '2 hours'
       )
     ORDER BY hot.total_size_bytes ASC NULLS LAST
     LIMIT ${MAX_PREWARMS_PER_CYCLE}
  `)) as Row[];

  if (!missing.length) return;

  // One per host per pass, cheapest first — a small template lands sooner and
  // starts paying off while a 20 GiB one is still assembling.
  const perHost = new Map<string, Row>();
  for (const r of missing) {
    if ((perHost.get(r.host_id) ? 1 : 0) >= MAX_INFLIGHT_PER_HOST) continue;
    if (!perHost.has(r.host_id)) perHost.set(r.host_id, r);
  }

  for (const r of perHost.values()) {
    try {
      await enqueueHostCommand({
        hostId: r.host_id,
        sandboxId: null,
        op: 'template.materialize',
        payload: {
          templateId: r.template_id,
          manifestS3Key: r.manifest_s3_key,
          rootfsPath: r.rootfs_path,
          totalSizeBytes: Number(r.total_size_bytes ?? 0) || undefined,
        },
      });
      wakeHost(r.host_id);
      console.log(`[prewarm] ${r.template_id} → host ${r.host_id} (${r.dir}) — first create there won't pay assembly`);
    } catch (e: any) {
      console.warn(`[prewarm] enqueue failed for ${r.template_id} on ${r.host_id}: ${e?.message ?? e}`);
    }
  }
}
