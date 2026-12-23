// The RECURRING prewarm pass, against a real Postgres.
//
// Why this file exists: prewarmTemplates() shipped a bound parameter with no
// type cast inside jsonb_build_object() (PR #722). postgres.js sends a plain JS
// string with NO type OID, and jsonb_build_object is variadic "any", so Postgres
// could not infer it and failed the whole statement with 42P18 "could not
// determine data type of parameter $1" -- on every host, every cycle, for nine
// days. The pass caught it into a console.warn, so the feature was silently
// inert while prod logged 456 failures an hour and prewarmed nothing.
//
// The existing coverage could not have caught it. templatePrewarm.materialize
// .test.ts mocks the database, and a mock cannot refuse a type it never parses:
// all 11 of its tests pass with the bug present. Its integration sibling exists
// but exercises requestTemplateMaterialization -- the ON-DEMAND path -- so the
// recurring pass's SQL had no real-server coverage at all.
//
// So these assertions are deliberately about the OUTCOME (a row in
// host_commands), not about the query text: any statement this pass cannot get
// past the parser fails here, including the next un-cast parameter someone adds.
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { myDatacenters } from './regions';
import { DB_READY, dbTest, intPg } from './test/integration';
import { prewarmTemplates } from './templatePrewarm';

const SUFFIX = `${process.pid}_${Date.now()}`;
const HOST_ID = `host_prewarm_pass_${SUFFIX}`;
const ORG_ID = `org_prewarm_pass_${SUFFIX}`;
const TEMPLATE_ID = `tpl_prewarm_pass_${SUFFIX}`;
const TEMPLATE_NAME = `prewarm-pass-${SUFFIX}`;
const SANDBOX_ID = `sbx_prewarm_pass_${SUFFIX}`;
const REGION = myDatacenters()?.[0] ?? 'test-dc';
// org_id IS NULL, so the reaper keep-set rule requires dir === name.
const ROOTFS_PATH = `/var/platinum/data/templates/${TEMPLATE_NAME}/rootfs.ext4`;

let pg: ReturnType<typeof postgres> | null = null;

/** One entry of a heartbeat's templatePresence array. */
type PresenceEntry = { name: string; hasRootfs: boolean; sizeBytes?: number };

/** Host metadata with an explicit templatePresence, the pass's skip signal. */
const presence = (templates: PresenceEntry[]) => ({
  s3Configured: true,
  templatePresence: { templates },
});

/**
 * Commands enqueued for THIS SUITE'S TEMPLATE, on any host.
 *
 * Deliberately not scoped to this suite's host. prewarmTemplates() is a
 * fleet-wide pass whose candidate list is `ORDER BY total_size_bytes LIMIT 3`
 * with no tiebreak, so on a database that holds any other ready host this
 * suite's host is not guaranteed to win a slot -- a host-scoped assertion is
 * flaky by construction. The template is what identifies our work: total_size
 * _bytes = 1 makes it the cheapest candidate, so it takes the slots, and
 * activeTemplateMaterialization is fleet-wide, so exactly one command results
 * however many hosts are eligible.
 */
async function commandsForTemplate(): Promise<Array<{ payload: any }>> {
  return (await pg!`
    SELECT payload FROM host_commands
     WHERE op = 'template.materialize'
       AND payload->>'templateId' = ${TEMPLATE_ID}
  `) as any;
}

/** Commands landed on THIS suite's host for this suite's template. */
async function commandsForHost(): Promise<Array<{ payload: any }>> {
  return (await pg!`
    SELECT payload FROM host_commands
     WHERE host_id = ${HOST_ID}
       AND op = 'template.materialize'
       AND payload->>'templateId' = ${TEMPLATE_ID}
  `) as any;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  await pg`INSERT INTO bauth_organization (id, name, slug, created_at)
           VALUES (${ORG_ID}, 'prewarm pass', ${ORG_ID}, now())`;
  await pg`
    INSERT INTO hosts (
      id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
      cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata
    ) VALUES (
      ${HOST_ID}, ${REGION}, 'test-zone', '203.0.113.96', 'ready', 1000000, 16384, 1000,
      0, 0, 0, now(), ${pg.json(presence([]))}
    )`;
  // total_size_bytes = 1: the pass orders candidates cheapest-first under
  // MAX_PREWARMS_PER_CYCLE, so this row wins the slot on a shared dev database.
  await pg`
    INSERT INTO templates (
      id, org_id, name, version, kernel_path, rootfs_path, default_cpu,
      default_ram_mb, default_disk_gb, state, manifest_s3_key,
      manifest_s3_bucket, total_size_bytes
    ) VALUES (
      ${TEMPLATE_ID}, NULL, ${TEMPLATE_NAME}, 'v1', '/var/platinum/vmlinux',
      ${ROOTFS_PATH}, 1, 512, 2, 'ready',
      ${`templates/${TEMPLATE_ID}/manifest.json`}, 'test-bucket', 1
    )`;
  // Only "hot" templates are prewarmed: one create inside the 24h window.
  await pg`
    INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at)
    VALUES (${SANDBOX_ID}, ${ORG_ID}, ${TEMPLATE_ID}, 'running', 1, 512, 2, now())`;
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands
            WHERE op = 'template.materialize'
              AND payload->>'templateId' = ${TEMPLATE_ID}`;
  await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now(),
                            metadata = ${pg.json(presence([]))}
            WHERE id = ${HOST_ID}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands
            WHERE host_id = ${HOST_ID}
               OR payload->>'templateId' = ${TEMPLATE_ID}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SANDBOX_ID}`;
  await pg`DELETE FROM templates WHERE id = ${TEMPLATE_ID}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST_ID}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG_ID}`;
  await pg.end();
});

// THE REGRESSION GUARD. With the un-cast parameter this enqueues nothing and
// the pass only warns, so this assertion is what turns a silent nine-day outage
// into a red build.
dbTest('enqueues a materialize command for a host missing a hot template', async () => {
  await prewarmTemplates();

  const cmds = await commandsForTemplate();
  expect(cmds).toHaveLength(1);
  expect(cmds[0].payload.templateId).toBe(TEMPLATE_ID);
  expect(cmds[0].payload.rootfsPath).toBe(ROOTFS_PATH);
});

// A host whose data disk is at or above PREWARM_DISK_MAX_PCT (80%) is left alone: prod us-east 2026-12-22, this pass
// filled the 1.7 TB host past the 90% placement cordon with one org's template generations. Below the line it still warms.
const diskAt = (usedPct: number) => ({ fsTotalBytes: 1_000_000_000_000, fsAvailBytes: (100 - usedPct) * 10_000_000_000 });
dbTest('skips a host whose data disk is 85% used', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json({ ...presence([]), diskUsage: diskAt(85) })} WHERE id = ${HOST_ID}`;
  await prewarmTemplates();
  expect(await commandsForHost()).toHaveLength(0);
});
dbTest('still warms a host at 79% used, and one with no disk report', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json({ ...presence([]), diskUsage: diskAt(79) })} WHERE id = ${HOST_ID}`;
  await prewarmTemplates();
  expect(await commandsForHost()).toHaveLength(1);
  await pg!`DELETE FROM host_commands WHERE host_id = ${HOST_ID}`;
  await pg!`UPDATE hosts SET metadata = ${pg!.json(presence([]))} WHERE id = ${HOST_ID}`;
  await prewarmTemplates();
  expect(await commandsForHost()).toHaveLength(1);
});

// The cast must not change what the containment check MEANS. A false negative
// here re-enqueues every cycle and fights the host's template reaper (the
// 2026-08-06 incident), which is worse than warming nothing.
dbTest('skips a host that already reports the rootfs assembled', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json(presence([{ name: TEMPLATE_NAME, hasRootfs: true }]))}
             WHERE id = ${HOST_ID}`;

  await prewarmTemplates();

  expect(await commandsForHost()).toHaveLength(0);
});

// Presence without a rootfs is not presence: the directory exists but the image
// is not assembled, so the create would still pay full cost.
dbTest('still enqueues when the directory is present but hasRootfs is false', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json(presence([{ name: TEMPLATE_NAME, hasRootfs: false }]))}
             WHERE id = ${HOST_ID}`;

  await prewarmTemplates();

  expect(await commandsForTemplate()).toHaveLength(1);
});

// Heartbeats carry extra keys (sizeBytes and friends). jsonb containment is a
// subset match, and the cast must not turn it into an equality match.
dbTest('containment still matches when the presence entry carries extra keys', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json(presence([
              { name: TEMPLATE_NAME, hasRootfs: true, sizeBytes: 4096 },
            ]))}
             WHERE id = ${HOST_ID}`;

  await prewarmTemplates();

  expect(await commandsForHost()).toHaveLength(0);
});

// PROD 2026-10-14: two templates referencing a chunk S3 could no longer serve
// were re-enqueued every pass on every host, 399 failures a day. A failure here
// holds this host off the template for 30 minutes.
dbTest('a host where the template just failed to materialize is not retried at once', async () => {
  await pg!`
    INSERT INTO host_commands (id, host_id, op, payload, status, error_message, created_at, finished_at)
    VALUES (${`cmd_prewarm_failed_${SUFFIX}`}, ${HOST_ID}, 'template.materialize',
            ${pg!.json({ templateId: TEMPLATE_ID, rootfsPath: ROOTFS_PATH })}, 'failed',
            'template.materialize: chunk 4442 (c6a0): chunk fetch after retry: unexpected EOF', now(), now())`;

  await prewarmTemplates();

  const here = await pg!`
    SELECT status FROM host_commands
     WHERE host_id = ${HOST_ID} AND op = 'template.materialize'
       AND payload->>'templateId' = ${TEMPLATE_ID}`;
  expect(here.map((r: any) => r.status)).toEqual(['failed']);
});

// …and once it has failed 3 times in an hour across the fleet, on no host.
dbTest('a template that keeps failing everywhere is not prewarmed anywhere', async () => {
  for (let i = 0; i < 3; i++) {
    await pg!`
      INSERT INTO host_commands (id, host_id, op, payload, status, error_message, created_at, finished_at)
      VALUES (${`cmd_prewarm_failed_${SUFFIX}_${i}`}, ${HOST_ID}, 'template.materialize',
              ${pg!.json({ templateId: TEMPLATE_ID, rootfsPath: ROOTFS_PATH })}, 'failed',
              'unexpected EOF', now() - interval '40 minutes', now() - interval '40 minutes')`;
  }

  await prewarmTemplates();

  const open = await pg!`
    SELECT 1 FROM host_commands
     WHERE op = 'template.materialize' AND status <> 'failed'
       AND payload->>'templateId' = ${TEMPLATE_ID}`;
  expect(open).toHaveLength(0);
});

// CPU-FIRST (templatePrewarm.ts cpuFirstSql): creates without a GPU go to hosts
// without one, so a GPU host is not warmed while one of those runs the
// template's kernel, even when that host already has the rootfs (it is then no
// candidate, but it still serves every create). With none left, the GPU host is.
dbTest('a GPU host is not warmed while a host without one runs the kernel; it is once none does', async () => {
  const K = `k-cpufirst-${SUFFIX}`;
  const CPU_HOST = `host_prewarm_cpu_${SUFFIX}`;
  await pg!`UPDATE templates SET guest_kernel = ${K} WHERE id = ${TEMPLATE_ID}`;
  await pg!`UPDATE hosts SET gpu_total = 1, guest_kernel = ${K} WHERE id = ${HOST_ID}`;
  await pg!`
    INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                       cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata, guest_kernel)
    VALUES (${CPU_HOST}, ${REGION}, 'test-zone', '203.0.113.95', 'ready', 64, 16384, 1000, 0, 0, 0, now(),
            ${pg!.json(presence([{ name: TEMPLATE_NAME, hasRootfs: true }]))}, ${K})`;
  try {
    await prewarmTemplates();
    expect(await commandsForHost()).toHaveLength(0);
    await pg!`UPDATE hosts SET state = 'draining' WHERE id = ${CPU_HOST}`;
    await prewarmTemplates();
    expect(await commandsForHost()).toHaveLength(1);
  } finally {
    await pg!`DELETE FROM host_commands WHERE host_id = ${CPU_HOST}`;
    await pg!`DELETE FROM hosts WHERE id = ${CPU_HOST}`;
    await pg!`UPDATE hosts SET gpu_total = 0, guest_kernel = NULL WHERE id = ${HOST_ID}`;
    await pg!`UPDATE templates SET guest_kernel = NULL WHERE id = ${TEMPLATE_ID}`;
  }
});
