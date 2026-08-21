import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { myDatacenters } from './regions';
import { DB_READY, dbTest, intPg } from './test/integration';
import { requestTemplateMaterialization } from './templatePrewarm';

const SUFFIX = `${process.pid}_${Date.now()}`;
const HOST_ID = `host_materialize_race_${SUFFIX}`;
const TEMPLATE_ID = `tpl_materialize_race_${SUFFIX}`;
const TEMPLATE_NAME = `materialize-race-${SUFFIX}`;
const REGION = myDatacenters()?.[0] ?? 'test-dc';
const ROOTFS_PATH = `/var/platinum/data/templates/${TEMPLATE_NAME}/rootfs.ext4`;
const TOTAL_SIZE_BYTES = 2 * 1024 * 1024 * 1024;
const TARGET_CPU = 900_000;

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  await pg`
    INSERT INTO hosts (
      id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
      cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata
    ) VALUES (
      ${HOST_ID}, ${REGION}, 'test-zone', '203.0.113.98', 'ready', 1000000, 16384, 1000,
      0, 0, 0, now(), ${pg.json({
        s3Configured: true,
        cpu_used_pct: 0,
        mem_used_pct: 0,
        load1: 0,
        diskUsage: {
          fsTotalBytes: 1024 * 1024 * 1024 * 1024,
          fsAvailBytes: 1024 * 1024 * 1024 * 1024,
        },
        templatePresence: { templates: [] },
      })}
    )
  `;
  await pg`
    INSERT INTO templates (
      id, org_id, name, version, kernel_path, rootfs_path, default_cpu,
      default_ram_mb, default_disk_gb, state, manifest_s3_key,
      manifest_s3_bucket, total_size_bytes
    ) VALUES (
      ${TEMPLATE_ID}, NULL, ${TEMPLATE_NAME}, 'v1', '/var/platinum/vmlinux',
      ${ROOTFS_PATH}, 1, 512, 2, 'ready',
      ${`templates/${TEMPLATE_ID}/manifest.json`}, 'test-bucket', ${TOTAL_SIZE_BYTES}
    )
  `;
});

afterAll(async () => {
  if (!pg) return;
  await pg`
    DELETE FROM host_commands
     WHERE op = 'template.materialize'
       AND payload->>'templateId' = ${TEMPLATE_ID}
  `;
  await pg`DELETE FROM sandboxes WHERE template_id = ${TEMPLATE_ID}`;
  await pg`DELETE FROM templates WHERE id = ${TEMPLATE_ID}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST_ID}`;
  await pg.end();
});

dbTest('concurrent exact materialization requests enqueue one command and no sandbox', async () => {
  const waits: Array<{ commandId: string; timeoutMs: number; pollMs: number | undefined }> = [];
  const wait = async (commandId: string, timeoutMs: number, pollMs?: number) => {
    waits.push({ commandId, timeoutMs, pollMs });
    return null;
  };
  const target = {
    // Excludes every ordinary test/prod-shaped host even when another suite
    // shares REGION. The selector must enqueue only on this owned fixture.
    cpu: TARGET_CPU,
    ramMb: 512,
    diskGb: 2,
    datacenters: [REGION],
  };

  const results = await Promise.all([
    requestTemplateMaterialization(TEMPLATE_ID, target, wait),
    requestTemplateMaterialization(TEMPLATE_ID, target, wait),
  ]);
  await pg!`UPDATE hosts SET cpu_allocated = 1000000000 WHERE id = ${HOST_ID}`;
  const saturatedRetry = await requestTemplateMaterialization(TEMPLATE_ID, target, wait);
  const commands = await pg!`
    SELECT id, host_id, sandbox_id, op, payload, status
      FROM host_commands
     WHERE op = 'template.materialize'
       AND payload->>'templateId' = ${TEMPLATE_ID}
  `;
  const [sandboxCount] = await pg!`
    SELECT count(*)::int AS count
      FROM sandboxes
     WHERE template_id = ${TEMPLATE_ID}
  `;

  expect(commands).toHaveLength(1);
  expect(commands[0].host_id).toBe(HOST_ID);
  expect(commands[0].sandbox_id).toBeNull();
  expect(commands[0].status).toBe('pending');
  expect(commands[0].payload).toEqual({
    templateId: TEMPLATE_ID,
    manifestS3Key: `templates/${TEMPLATE_ID}/manifest.json`,
    manifestS3Bucket: 'test-bucket',
    rootfsPath: ROOTFS_PATH,
    totalSizeBytes: TOTAL_SIZE_BYTES,
  });
  expect(results.map((result) => result.status)).toEqual(['in_progress', 'in_progress']);
  expect(results.map((result) => result.queued).sort()).toEqual([0, 1]);
  expect(results.map((result) => result.commandId)).toEqual([commands[0].id, commands[0].id]);
  expect(saturatedRetry).toEqual({
    status: 'in_progress',
    queued: 0,
    hostId: HOST_ID,
    commandId: commands[0].id,
  });
  expect(waits).toEqual([{ commandId: commands[0].id, timeoutMs: 15_000, pollMs: 500 }]);
  expect(sandboxCount.count).toBe(0);
});
