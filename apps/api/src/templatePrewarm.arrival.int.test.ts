// Warm on arrival, against a real Postgres.
//
// A template copied into a region (Kortix's release gate prepares each new
// default image in us-east before rollout) has no sandbox there yet, so the
// recurring pass's spawn-based "hot" rule could never pick it: the first create
// paid the host-side assembly (prod us-east 2026-10-02, 5039 ms vs ~2–3 s in EU)
// and the warm-up ran three seconds later. These cases seed exactly that state
// -- a ready copy, no sandbox -- and assert the OUTCOME, a host_commands row, so
// the new SQL must get past the parser and the planner on a real server.
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { DB_READY, dbTest, intPg } from './test/integration';

// This control plane serves us-east, and its hosts are this suite's host.
const realCpRegion = await import('./cpRegion');
mock.module('./cpRegion', () => ({ ...realCpRegion, PT_REGION: 'us-east' }));
mock.module('./regionSql', () => ({ regionScope: () => sql`true` }));
mock.module('./crossRegionProxy', () => ({ servedHere: (region: string) => region === 'us-east' }));
const { resolveRegionToDatacenters } = await import('./regions');
const { prewarmTemplates, prewarmAfterResidency } = await import('./templatePrewarm');

const SUFFIX = `${process.pid}_${Date.now()}`;
/** Metrics a host must report before the placement gates admit it. */
const HEALTHY = {
  s3Configured: true, cpu_used_pct: 0, mem_used_pct: 0, load1: 0,
  diskUsage: { fsTotalBytes: 1024 ** 4, fsAvailBytes: 1024 ** 4 },
  templatePresence: { templates: [] },
};
const HOST_ID = `host_arrival_${SUFFIX}`;
const TEMPLATE_ID = `tpl_arrival_${SUFFIX}`;
const TEMPLATE_NAME = `arrival-${SUFFIX}`;
// The host sits in a datacenter of us-east, as the on-arrival request filters by it.
const HOST_DC = resolveRegionToDatacenters('us-east')?.[0] ?? 'us-east-test-dc';
// org_id IS NULL, so the reaper keep-set rule requires dir === name.
const ROOTFS_PATH = `/var/platinum/data/templates/${TEMPLATE_NAME}/rootfs.ext4`;

let pg: ReturnType<typeof postgres> | null = null;

async function commandsForTemplate(): Promise<Array<{ host_id: string; payload: any }>> {
  return (await pg!`
    SELECT host_id, payload FROM host_commands
     WHERE op = 'template.materialize'
       AND payload->>'templateId' = ${TEMPLATE_ID}
  `) as any;
}

/** The copy row as the residency queue writes it, with an adjustable age/state/region. */
async function copy(state: string, ageHours: number, region = 'us-east'): Promise<void> {
  await pg!`DELETE FROM template_regions WHERE template_id = ${TEMPLATE_ID}`;
  await pg!`
    INSERT INTO template_regions (template_id, region, bucket, manifest_key, state, started_at, updated_at)
    VALUES (${TEMPLATE_ID}, ${region}, 'test-bucket-us', ${`templates/${TEMPLATE_ID}/manifest.json`}, ${state},
            now() - (${ageHours}::float * interval '1 hour'), now() - (${ageHours}::float * interval '1 hour'))`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  await pg`
    INSERT INTO hosts (
      id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
      cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata
    ) VALUES (
      ${HOST_ID}, ${HOST_DC}, 'test-zone', '203.0.113.97', 'ready', 1000000, 1048576, 100000,
      0, 0, 0, now(), ${pg.json(HEALTHY)}
    )`;
  // total_size_bytes = 1: the cheapest candidate, so it takes the pass's slots
  // on a shared database. Deliberately NO sandbox row: nothing has spawned yet.
  await pg`
    INSERT INTO templates (
      id, org_id, name, version, kernel_path, rootfs_path, default_cpu,
      default_ram_mb, default_disk_gb, state, manifest_s3_key,
      manifest_s3_bucket, total_size_bytes
    ) VALUES (
      ${TEMPLATE_ID}, NULL, ${TEMPLATE_NAME}, 'v1', '/var/platinum/vmlinux',
      ${ROOTFS_PATH}, 2, 4096, 20, 'ready',
      ${`templates/${TEMPLATE_ID}/manifest.json`}, 'test-bucket', 1
    )`;
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE op = 'template.materialize' AND payload->>'templateId' = ${TEMPLATE_ID}`;
  await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now(), metadata = ${pg.json(HEALTHY)} WHERE id = ${HOST_ID}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST_ID} OR payload->>'templateId' = ${TEMPLATE_ID}`;
  await pg`DELETE FROM template_regions WHERE template_id = ${TEMPLATE_ID}`;
  await pg`DELETE FROM templates WHERE id = ${TEMPLATE_ID}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST_ID}`;
  await pg.end();
});

dbTest('the recurring pass warms a template copied into this region before anything spawned from it', async () => {
  await copy('ready', 0.1);

  await prewarmTemplates();

  const cmds = await commandsForTemplate();
  expect(cmds).toHaveLength(1);
  expect(cmds[0].payload.rootfsPath).toBe(ROOTFS_PATH);
});

dbTest('a copy older than the hot window is not warmed', async () => {
  await copy('ready', 30);

  await prewarmTemplates();

  expect(await commandsForTemplate()).toHaveLength(0);
});

dbTest('a copy still in progress is not warmed', async () => {
  await copy('replicating', 0.1);

  await prewarmTemplates();

  expect(await commandsForTemplate()).toHaveLength(0);
});

dbTest('a copy into another region does not make it hot here', async () => {
  await copy('ready', 0.1, 'eu-west');

  await prewarmTemplates();

  expect(await commandsForTemplate()).toHaveLength(0);
});

dbTest('the arrival hook respects the host gates: a host with no health data gets nothing', async () => {
  await copy('ready', 0);
  await pg!`UPDATE hosts SET metadata = ${pg!.json({ s3Configured: true, templatePresence: { templates: [] } })} WHERE id = ${HOST_ID}`;

  const result = await prewarmAfterResidency(TEMPLATE_ID, 'us-east');

  expect(result?.status).toBe('unavailable');
  expect(await commandsForTemplate()).toHaveLength(0);
});

dbTest('the arrival hook queues exactly one materialization through the real selector', async () => {
  await copy('ready', 0);

  const first = await prewarmAfterResidency(TEMPLATE_ID, 'us-east');
  const again = await prewarmAfterResidency(TEMPLATE_ID, 'us-east');

  expect(first?.status).toBe('in_progress');
  expect(first?.queued).toBe(1);
  expect(again?.queued).toBe(0);           // reuses the in-flight command, never doubles it
  const cmds = await commandsForTemplate();
  expect(cmds).toHaveLength(1);
  expect(cmds[0].host_id).toBe(HOST_ID);
});
