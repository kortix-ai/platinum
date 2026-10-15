// A cordon must stop ALL new placement, and a host must EARN its way back in.
//
// PROD 2026-08-05, on node-2's replacement (.125) during its own installation:
//
//     20:03:09  host_lost           (reboot)
//     20:09:44  host_recovered      (the agent's HTTP listener came back)
//     20:09:51  5 placements, all failed mid-materialize ('context canceled')
//     20:09:58  boot_health_cordon
//     20:10:47  MORE work placed — 49 seconds AFTER the cordon
//
// Two defects, one incident:
//
//   1. The lost → ready auto-revert accepted a single heartbeat as proof of
//      readiness. A heartbeat proves the agent's listener is up; it says nothing
//      about reaching S3, materializing a template, or booting a guest. The box
//      had a cold CAS and a still-starting agent.
//
//   2. The cordon that followed did not stop placement, because scheduleOnHost()
//      — the named-host path used by the seed baker, admin-pinned creates and
//      replica placement — never read metadata.cordoned. Only schedule()'s
//      hostHealthGate() did. That is why work landed 49s after the cordon.
//
// Both are pinned here. The second is the more dangerous of the two: it made
// EVERY cordon in the system partially decorative, no matter what set it.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { scheduleOnHost } from './scheduler';
import { myDatacenters } from './regions';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_probation_test';
// Inside this CP's region scope when one is set (PT_REGION), so the probation
// pass, which only probes its own datacenters, can see the host.
const DC = myDatacenters()?.[0] ?? 'test-dc';

// A host that satisfies every OTHER predicate in scheduleOnHost, so a refusal
// can only be the cordon. cpu_used_pct matters: the gate COALESCEs a missing
// value to 100, which would refuse for an unrelated reason and make the test
// pass for the wrong one.
async function resetHost(meta: Record<string, unknown> = {}) {
  // pg.json(), NOT JSON.stringify(...)::jsonb — postgres.js JSON-serializes a
  // string parameter, so the cast yields a jsonb STRING SCALAR rather than an
  // object. metadata->>'cordoned' is then NULL and every cordon assertion here
  // passes for the wrong reason.
  const md = pg!.json({ cpu_used_pct: 5, ...meta } as any);
  await pg!`
    INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                       disk_total_gb, cpu_allocated, ram_allocated_mb, disk_allocated_gb,
                       last_heartbeat, created_at, metadata)
    VALUES (${HOST}, ${DC}, 'tz', '203.0.113.90', 'ready', 64, 131072, 2000, 0, 0, 0,
            now(), now(), ${md})
    ON CONFLICT (id) DO UPDATE
      SET state = 'ready', last_heartbeat = now(),
          region = ${DC}, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
          metadata = ${md}`;
  // Guard the harness itself: if the encoding regresses, fail here loudly
  // instead of silently making every cordon test vacuous.
  const [chk] = await pg!`SELECT jsonb_typeof(metadata) AS t FROM hosts WHERE id = ${HOST}`;
  if (chk.t !== 'object') throw new Error(`test harness: metadata is jsonb '${chk.t}', not an object`);
}

const cordonMeta = (reason: string) => ({
  cordoned: 'true', cordonReason: reason, cordonedAt: new Date().toISOString(),
});

const PROBE = { cpu: 1, ramMb: 1024, diskGb: 5 };

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandboxes WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

describe('a cordon stops named-host placement, not just free-choice scheduling', () => {
  dbTest('an uncordoned host accepts placement (the control)', async () => {
    await resetHost();
    expect(await scheduleOnHost(HOST, PROBE)).not.toBeNull();
  });

  dbTest('THE BUG: a cordoned host must refuse it', async () => {
    // This is the 20:10:47 placement — 49s after boot-health cordoned the host.
    await resetHost(cordonMeta('boot_health'));
    expect(await scheduleOnHost(HOST, PROBE)).toBeNull();
  });

  dbTest('refuses regardless of WHICH cordon it is', async () => {
    // Every cordon reason in the system routed through this same blind spot.
    for (const reason of ['slow_boot', 'disk_pressure', 'cgroup_isolation', 'host_reset', 'probation', 'edge_down']) {
      await resetHost(cordonMeta(reason));
      expect(await scheduleOnHost(HOST, PROBE)).toBeNull();
    }
  });

  dbTest('a refused placement reserves NO capacity', async () => {
    // The UPDATE both gates and allocates. If a refusal ever leaked an
    // allocation, a cordoned host would slowly lose capacity it never used and
    // never get it back — invisible until it stopped accepting work.
    await resetHost(cordonMeta('boot_health'));
    await scheduleOnHost(HOST, PROBE);
    const [h] = await pg!`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id = ${HOST}`;
    expect(Number(h.cpu_allocated)).toBe(0);
    expect(Number(h.ram_allocated_mb)).toBe(0);
    expect(Number(h.disk_allocated_gb)).toBe(0);
  });

  dbTest('allowCordoned is the single deliberate exception — the probation probe', async () => {
    // The probe must reach a cordoned host; proving the cordon can be lifted is
    // its whole purpose. Nothing else in the codebase may pass this flag.
    await resetHost(cordonMeta('probation'));
    expect(await scheduleOnHost(HOST, { ...PROBE, allowCordoned: true })).not.toBeNull();
  });
});

// The auto-uncordon step clears on the ABSENCE of failed_start events. A
// cordoned host is given no work, so absence is guaranteed — it would lift
// probation having proven nothing, which is exactly the false confidence that
// let the scheduler load .125 seven seconds after it came back.
describe('probation cannot be cleared by absence of failure', () => {
  // Verbatim from the uncordon step's exclusion list in reconciler.ts.
  const clearable = (p: any) => p`
    SELECT h.id FROM hosts h
     WHERE h.state = 'ready'
       AND (h.metadata->>'cordoned') = 'true'
       AND COALESCE(h.metadata->>'cordonReason', '') <> 'cgroup_isolation'
       AND COALESCE(h.metadata->>'cordonReason', '') <> 'host_reset'
       AND COALESCE(h.metadata->>'cordonReason', '') <> 'probation'
       AND h.id = ${HOST}`;

  dbTest('an ordinary slow_boot cordon stays auto-clearable', async () => {
    await resetHost(cordonMeta('slow_boot'));
    expect((await clearable(pg!)).length).toBe(1);
  });

  dbTest('a probation cordon is NOT', async () => {
    await resetHost(cordonMeta('probation'));
    expect((await clearable(pg!)).length).toBe(0);
  });

  dbTest('neither are the two that were already exempt', async () => {
    for (const reason of ['cgroup_isolation', 'host_reset']) {
      await resetHost(cordonMeta(reason));
      expect((await clearable(pg!)).length).toBe(0);
    }
  });
});

describe('the probation verdict', () => {
  // PASS drops the cordon keys entirely; the host becomes schedulable again.
  dbTest('a verified host is fully un-cordoned and can take work', async () => {
    await resetHost(cordonMeta('probation'));
    await pg!`
      UPDATE hosts
         SET metadata = (COALESCE(metadata,'{}'::jsonb)
                         - 'cordoned' - 'cordonReason' - 'cordonedAt'
                         - 'probationAttemptAt' - 'probationFailures')
       WHERE id = ${HOST} AND COALESCE(metadata->>'cordonReason','') = 'probation'`;
    const [h] = await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`;
    expect(h.metadata.cordoned).toBeUndefined();
    expect(h.metadata.cordonReason).toBeUndefined();
    expect(await scheduleOnHost(HOST, PROBE)).not.toBeNull();
  });

  dbTest('a FAILED probe leaves the host cordoned and counts the attempt', async () => {
    await resetHost(cordonMeta('probation'));
    for (const expected of [1, 2, 3]) {
      const [r] = await pg!`
        UPDATE hosts
           SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
                 'probationFailures',
                 (COALESCE((metadata->>'probationFailures')::int, 0) + 1)::text)
         WHERE id = ${HOST} AND COALESCE(metadata->>'cordonReason','') = 'probation'
        RETURNING (metadata->>'probationFailures')::int AS n`;
      expect(Number(r.n)).toBe(expected);
    }
    // Still cordoned, still refusing work — the containment held throughout.
    expect(await scheduleOnHost(HOST, PROBE)).toBeNull();
  });

  dbTest("'host_verified' and 'probation_failed' are writable event kinds", async () => {
    for (const [kind, severity] of [['host_verified', 'info'], ['probation_failed', 'error']] as const) {
      const id = `he_prob_${kind}_${Date.now()}`;
      await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
                VALUES (${id}, ${HOST}, ${kind}, ${severity}, 'test', now())`;
      const [row] = await pg!`SELECT kind, severity FROM host_events WHERE id = ${id}`;
      expect(row.kind).toBe(kind);
      expect(row.severity).toBe(severity);
    }
  });
});

// PROD 2026-09-22, node-1: six probes in a row died on "cas.materialize
// manifest read: The specified key does not exist." The smallest ready template
// had lost its manifest, so the probe failed on every host alike and node-1
// stayed cordoned with nothing wrong with it.
describe('a probe that fails on the template does not fail the host', () => {
  const BROKEN = 'tpl_probation_broken';
  const GOOD = 'tpl_probation_good';
  const FOREIGN = 'tpl_probation_foreign';
  const OTHER_HOST = 'host_probation_other';
  const ORG = 'org_probation_test';

  const cleanup = async () => {
    await pg!`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OTHER_HOST})`;
    await pg!`DELETE FROM sandboxes WHERE template_id IN (${BROKEN}, ${GOOD}, ${FOREIGN})`;
    await pg!`DELETE FROM templates WHERE id IN (${BROKEN}, ${GOOD}, ${FOREIGN})`;
    await pg!`DELETE FROM hosts WHERE id = ${OTHER_HOST}`;
    await pg!`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  };
  afterAll(async () => { if (pg) await cleanup(); });

  dbTest('the host is re-probed with a template that has booted, and no failure is counted', async () => {
    await cleanup();
    for (const [id, slug] of [[ORG, 'probation-test'], ['org_pool_warm_internal', 'pool-warm-internal']]) {
      await pg!`INSERT INTO bauth_organization (id, name, slug, created_at)
                VALUES (${id}, ${id}, ${slug}, now()) ON CONFLICT (id) DO NOTHING`;
    }
    await resetHost({ ...cordonMeta('probation'), probationAttemptAt: new Date().toISOString() });
    await pg!`
      INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                         disk_total_gb, cpu_allocated, ram_allocated_mb, disk_allocated_gb,
                         last_heartbeat, created_at, metadata)
      VALUES (${OTHER_HOST}, ${DC}, 'tz', '203.0.113.91', 'ready', 64, 131072, 2000, 0, 0, 0,
              now(), now(), ${pg!.json({ cpu_used_pct: 5 } as any)})`;
    // Both readable here, so only the fault handling decides between them.
    const { bucketForRegion, publicRegionForDatacenter } = await import('./regions');
    const { PT_REGION } = await import('./cpRegion');
    const bucket = bucketForRegion(publicRegionForDatacenter(PT_REGION));
    for (const [id, size] of [[BROKEN, 1], [GOOD, 2]] as const) {
      await pg!`
        INSERT INTO templates (id, org_id, name, version, kernel_path, rootfs_path, default_cpu,
                               default_ram_mb, default_disk_gb, state, manifest_s3_key,
                               manifest_s3_bucket, total_size_bytes)
        VALUES (${id}, NULL, ${id}, 'v1', '/k', '/r', 1, 512, 2, 'ready',
                ${`templates/${id}/manifest.json`}, ${bucket}, ${size})`;
    }
    // GOOD demonstrably materializes: a customer sandbox runs from it elsewhere.
    await pg!`
      INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at)
      VALUES ('sbx_probation_customer', ${ORG}, ${GOOD}, ${OTHER_HOST}, 'running', 1, 512, 2, now())`;
    await pg!`
      INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                             created_at, error_message, metadata)
      VALUES ('sbx_probation_probe_old', 'org_pool_warm_internal', ${BROKEN}, ${HOST}, 'failed-start',
              1, 1024, 5, now(),
              'template materialize failed: cas.materialize manifest read: The specified key does not exist.',
              ${pg!.json({ pool: true, probationProbe: true } as any)})`;

    const { verifyProbationHosts } = await import('./probation');
    await verifyProbationHosts();

    const [h] = await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`;
    expect(h.metadata.cordonReason).toBe('probation');
    expect(h.metadata.probationFailures).toBeUndefined();
    const [probe] = await pg!`
      SELECT template_id FROM sandboxes
       WHERE host_id = ${HOST} AND deleted_at IS NULL
         AND metadata->>'probationProbe' = 'true'`;
    expect(probe?.template_id).toBe(GOOD);
  });

  // The actual node-1 cause: the eu-west CP chose a us-east template whose
  // manifest lives only in the us bucket, and sent no bucket in the payload.
  // Only meaningful where this CP declares a regional bucket (PT_REGION +
  // PT_S3_BUCKET, as prod does); residency is inert otherwise.
  dbTest('a template this region cannot read is never the probe, and the payload names its bucket', async () => {
    const { bucketForRegion, publicRegionForDatacenter } = await import('./regions');
    const { PT_REGION } = await import('./cpRegion');
    const regional = bucketForRegion(publicRegionForDatacenter(PT_REGION));
    if (!regional) return;
    await cleanup();
    for (const [id, slug] of [[ORG, 'probation-test'], ['org_pool_warm_internal', 'pool-warm-internal']]) {
      await pg!`INSERT INTO bauth_organization (id, name, slug, created_at)
                VALUES (${id}, ${id}, ${slug}, now()) ON CONFLICT (id) DO NOTHING`;
    }
    await resetHost(cordonMeta('probation'));
    for (const [id, size, bucket] of [[FOREIGN, 1, 'some-other-region-bucket'], [GOOD, 2, regional]] as const) {
      await pg!`
        INSERT INTO templates (id, org_id, name, version, kernel_path, rootfs_path, default_cpu,
                               default_ram_mb, default_disk_gb, state, manifest_s3_key,
                               manifest_s3_bucket, total_size_bytes)
        VALUES (${id}, NULL, ${id}, 'v1', '/k', '/r', 1, 512, 2, 'ready',
                ${`templates/${id}/manifest.json`}, ${bucket}, ${size})`;
    }
    const { verifyProbationHosts } = await import('./probation');
    await verifyProbationHosts();
    const [cmd] = await pg!`
      SELECT payload FROM host_commands WHERE host_id = ${HOST} AND op = 'sandbox.create'
       ORDER BY created_at DESC LIMIT 1`;
    expect(cmd?.payload.templateId).toBe(GOOD);
    expect(cmd?.payload.manifestS3Bucket).toBe(regional);
  });
});

// Found on a test rig running the control plane with no PT_S3_*: every build
// logged "chunk-upload skipped: S3 not configured (template stays host-pinned)",
// so no template was ever chunked, every pass logged "no chunked ready template
// available — cannot verify any host", and a host back from 'lost' stayed
// cordoned until someone called the admin uncordon. A template already on the
// host is a real boot through the real path; with none at all the host must
// say why it is stuck, not just stay stuck.
describe('a control plane with no chunked template', () => {
  const PINNED = 'tpl_probation_pinned_here';
  const ELSEWHERE = 'tpl_probation_pinned_elsewhere';
  const PREBAKED = 'tpl_probation_prebaked';
  const ABSENT = 'tpl_probation_prebaked_absent';
  const CHUNKED = 'tpl_probation_chunked';
  const OTHER_HOST = 'host_probation_nos3_other';
  const BLOCKED_HOSTS = ['host_probation_nos3_blocked_0', 'host_probation_nos3_blocked_1'];
  const ALL = [PINNED, ELSEWHERE, PREBAKED, ABSENT, CHUNKED];

  const cleanup = async () => {
    const others = [OTHER_HOST, ...BLOCKED_HOSTS];
    await pg!`DELETE FROM host_events WHERE host_id IN ${pg!([HOST, ...BLOCKED_HOSTS])}
                                         AND kind = 'probation_blocked'`;
    await pg!`DELETE FROM host_commands WHERE host_id IN ${pg!([HOST, ...others])}`;
    await pg!`DELETE FROM sandboxes WHERE host_id IN ${pg!([HOST, ...others])}`;
    await pg!`DELETE FROM templates WHERE id IN ${pg!(ALL)}`;
    await pg!`DELETE FROM hosts WHERE id IN ${pg!(others)}`;
  };
  afterAll(async () => { if (pg) await cleanup(); });

  // The no-S3 world is "no chunked ready template anywhere". A suite sharing
  // this database may have left one behind; then these cases cannot be set up
  // and asserting on them would prove nothing.
  const noForeignChunked = async () => {
    const [r] = await pg!`SELECT count(*)::int AS n FROM templates
                           WHERE state = 'ready' AND manifest_s3_key IS NOT NULL
                             AND id NOT IN ${pg!(ALL)}`;
    return Number(r.n) === 0;
  };

  const setup = async (presence: string[] = []) => {
    await cleanup();
    await pg!`INSERT INTO bauth_organization (id, name, slug, created_at)
              VALUES ('org_pool_warm_internal', 'org_pool_warm_internal', 'pool-warm-internal', now())
              ON CONFLICT (id) DO NOTHING`;
    await resetHost({
      ...cordonMeta('probation'), s3Configured: false,
      templatePresence: {
        templates: presence.map((name) => ({ name, hasRootfs: true, sizeBytes: 1 })),
        casChunksCount: 0, casChunksBytes: 0, kernelPresent: true,
      },
    });
    await pg!`
      INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                         disk_total_gb, cpu_allocated, ram_allocated_mb, disk_allocated_gb,
                         last_heartbeat, created_at, metadata)
      VALUES (${OTHER_HOST}, ${DC}, 'tz', '203.0.113.92', 'ready', 64, 131072, 2000, 0, 0, 0,
              now(), now(), ${pg!.json({ cpu_used_pct: 5 } as any)})`;
  };

  const tpl = async (id: string, size: number, hostId: string | null, manifest: string | null = null) => {
    // A chunked row names this region's bucket, so residency is not what decides.
    const { bucketForRegion, publicRegionForDatacenter } = await import('./regions');
    const { PT_REGION } = await import('./cpRegion');
    const bucket = manifest ? bucketForRegion(publicRegionForDatacenter(PT_REGION)) ?? null : null;
    await pg!`
      INSERT INTO templates (id, org_id, name, version, kernel_path, rootfs_path, default_cpu,
                             default_ram_mb, default_disk_gb, state, manifest_s3_key,
                             manifest_s3_bucket, host_id, total_size_bytes)
      VALUES (${id}, NULL, ${id}, 'v1', '/var/platinum/data/templates/_kernel/vmlinux',
              ${`/var/platinum/data/templates/${id}/rootfs.ext4`}, 1, 512, 2, 'ready',
              ${manifest}, ${bucket}, ${hostId}, ${size})`;
  };

  const lastCreate = async () => {
    const [cmd] = await pg!`
      SELECT payload FROM host_commands WHERE host_id = ${HOST} AND op = 'sandbox.create'
       ORDER BY created_at DESC LIMIT 1`;
    return cmd?.payload as Record<string, unknown> | undefined;
  };

  dbTest('a host-pinned template on THIS host is the probe, booted from local disk', async () => {
    if (!(await noForeignChunked())) return;
    await setup();
    // Smaller, but its rootfs is on another host: booting it here would fail
    // for a reason that has nothing to do with this host.
    await tpl(ELSEWHERE, 1, OTHER_HOST);
    await tpl(PINNED, 2, HOST);

    const { verifyProbationHosts } = await import('./probation');
    await verifyProbationHosts();

    const payload = await lastCreate();
    expect(payload?.templateId).toBe(PINNED);
    expect(payload?.rootfsPath).toBe(`/var/platinum/data/templates/${PINNED}/rootfs.ext4`);
    // No manifest: the agent must not try to reach S3 it does not have.
    expect(payload?.manifestS3Key).toBeUndefined();
    const [h] = await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`;
    expect(h.metadata.cordonReason).toBe('probation');
    expect(h.metadata.probationAttemptAt).toBeDefined();
    expect(h.metadata.probationBlocked).toBeUndefined();
  });

  dbTest('an unpinned template the host reports present is a probe too; one it lacks is not', async () => {
    if (!(await noForeignChunked())) return;
    await setup([PREBAKED]);
    await tpl(ABSENT, 1, null);
    await tpl(PREBAKED, 2, null);

    const { verifyProbationHosts } = await import('./probation');
    await verifyProbationHosts();

    expect((await lastCreate())?.templateId).toBe(PREBAKED);
  });

  dbTest('the probe running lifts the cordon, as it does for a chunked probe', async () => {
    if (!(await noForeignChunked())) return;
    await setup();
    await tpl(PINNED, 2, HOST);
    await pg!`UPDATE hosts SET metadata = metadata || jsonb_build_object(
                'probationBlocked', 'stale', 'probationBlockedAt', now()::text) WHERE id = ${HOST}`;
    await pg!`
      INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, metadata)
      VALUES ('sbx_probation_local_probe', 'org_pool_warm_internal', ${PINNED}, ${HOST}, 'running',
              1, 1024, 5, now(), ${pg!.json({ pool: true, probationProbe: true } as any)})`;

    const { verifyProbationHosts } = await import('./probation');
    await verifyProbationHosts();

    const [h] = await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`;
    expect(h.metadata.cordoned).toBeUndefined();
    expect(h.metadata.cordonReason).toBeUndefined();
    expect(h.metadata.probationBlocked).toBeUndefined();
    expect(h.metadata.probationBlockedAt).toBeUndefined();
  });

  // placement.unreported_guest_kernel names the legacy kernel. A host that
  // stages ANOTHER one must still be probeable with a template of its own kernel,
  // or it can never leave probation.
  dbTest('a host on another guest kernel is still probed when unreported_guest_kernel is set', async () => {
    if (!(await noForeignChunked())) return;
    await setup();
    await tpl(PINNED, 2, HOST);
    const { setConfig, resetConfig, K } = await import('./config');
    try {
      await pg!`UPDATE hosts SET guest_kernel = '6.8.0-100-generic' WHERE id = ${HOST}`;
      await pg!`UPDATE templates SET guest_kernel = '6.8.0-100-generic' WHERE id = ${PINNED}`;
      await setConfig(K.UNREPORTED_GUEST_KERNEL, '6.8.0-88-generic', 'probation.int');
      const { verifyProbationHosts } = await import('./probation');
      await verifyProbationHosts();
      expect((await lastCreate())?.templateId).toBe(PINNED);
    } finally {
      await resetConfig(K.UNREPORTED_GUEST_KERNEL, 'probation.int');
      await pg!`UPDATE hosts SET guest_kernel = NULL WHERE id = ${HOST}`;
    }
  });

  dbTest('nothing bootable: stays cordoned, and says why on the row and once in the timeline', async () => {
    if (!(await noForeignChunked())) return;
    await setup();
    await tpl(ELSEWHERE, 1, OTHER_HOST);   // not on this host, so not a probe

    const { verifyProbationHosts } = await import('./probation');
    await verifyProbationHosts();
    await verifyProbationHosts();

    const [h] = await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`;
    // Still cordoned: absence of a probe is not a pass.
    expect(h.metadata.cordonReason).toBe('probation');
    expect(h.metadata.probationBlocked).toContain('S3 is not configured');
    expect(h.metadata.probationBlockedAt).toBeDefined();
    // No attempt was spent, so the first template to appear is probed at once
    // rather than after the retry backoff.
    expect(h.metadata.probationAttemptAt).toBeUndefined();
    expect(await lastCreate()).toBeUndefined();
    expect(await scheduleOnHost(HOST, PROBE)).toBeNull();

    // recordHostEvent is fire-and-forget; give the inserts a moment to land.
    await Bun.sleep(200);
    const events = await pg!`SELECT severity FROM host_events
                              WHERE host_id = ${HOST} AND kind = 'probation_blocked'`;
    expect(events.length).toBe(1);
    expect(events[0].severity).toBe('error');

    // A template built on the host clears the block on the next pass.
    await tpl(PINNED, 2, HOST);
    await verifyProbationHosts();
    expect((await lastCreate())?.templateId).toBe(PINNED);
    const [after] = await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`;
    expect(after.metadata.probationBlocked).toBeUndefined();
  });

  // A blocked host spends no attempt, so it is never backed off. When the pass
  // capped its CANDIDATES rather than the probes it started, two blocked hosts
  // with fresher heartbeats filled the cap every pass and a host that could
  // boot a probe was never reached.
  dbTest('blocked hosts do not starve a bootable one', async () => {
    if (!(await noForeignChunked())) return;
    await setup();
    await tpl(PINNED, 2, HOST);
    await pg!`UPDATE hosts SET last_heartbeat = now() - interval '10 seconds' WHERE id = ${HOST}`;
    for (const [i, id] of BLOCKED_HOSTS.entries()) {
      await pg!`
        INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                           disk_total_gb, cpu_allocated, ram_allocated_mb, disk_allocated_gb,
                           last_heartbeat, created_at, metadata)
        VALUES (${id}, ${DC}, 'tz', ${`203.0.113.${93 + i}`}, 'ready', 64, 131072, 2000, 0, 0, 0,
                now(), now(), ${pg!.json({ cpu_used_pct: 5, ...cordonMeta('probation'), s3Configured: false } as any)})`;
    }

    const { verifyProbationHosts } = await import('./probation');
    await verifyProbationHosts();

    expect((await lastCreate())?.templateId).toBe(PINNED);
    const blocked = await pg!`SELECT metadata FROM hosts WHERE id IN ${pg!(BLOCKED_HOSTS)}`;
    expect(blocked.map((h) => h.metadata.probationBlocked)).toEqual([
      expect.stringContaining('S3 is not configured'), expect.stringContaining('S3 is not configured'),
    ]);
  });

  // The S3 path must not change: where a chunked template exists it is still
  // the probe, even when a cheaper host-local one is sitting on the host.
  dbTest('a readable chunked template still wins over a host-local one', async () => {
    if (!(await noForeignChunked())) return;
    await setup([PREBAKED]);
    await tpl(PINNED, 1, HOST);
    await tpl(PREBAKED, 1, null);
    await tpl(CHUNKED, 2, null, `templates/${CHUNKED}/manifest.json`);

    const { verifyProbationHosts } = await import('./probation');
    await verifyProbationHosts();

    const payload = await lastCreate();
    expect(payload?.templateId).toBe(CHUNKED);
    expect(payload?.manifestS3Key).toBe(`templates/${CHUNKED}/manifest.json`);
  });
});
