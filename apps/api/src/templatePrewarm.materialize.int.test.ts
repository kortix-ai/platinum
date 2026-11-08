import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { myDatacenters } from './regions';
import { DB_READY, dbTest, intPg } from './test/integration';
import { requestTemplateMaterialization } from './templatePrewarm';

const SUFFIX = `${process.pid}_${Date.now()}`;
const HOST_ID = `host_materialize_race_${SUFFIX}`;
const LOST_HOST_ID = `host_materialize_lost_${SUFFIX}`;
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
    INSERT INTO hosts (
      id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
      cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata
    ) VALUES (
      ${LOST_HOST_ID}, ${REGION}, 'test-zone', '203.0.113.99', 'lost', 1000000, 16384, 1000,
      0, 0, 0, now() - interval '10 minutes', ${pg.json({ s3Configured: true })}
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

beforeEach(async () => {
  if (!pg) return;
  await pg`
    DELETE FROM host_commands
     WHERE op = 'template.materialize'
       AND payload->>'templateId' = ${TEMPLATE_ID}
  `;
  await pg`
    UPDATE hosts
       SET state = 'ready', last_heartbeat = now(), cpu_allocated = 0,
           metadata = ${pg.json({ volChunkV: 3,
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
     WHERE id = ${HOST_ID}
  `;
  await pg`
    UPDATE hosts
       SET state = 'lost', last_heartbeat = now() - interval '10 minutes'
     WHERE id = ${LOST_HOST_ID}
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
  await pg`DELETE FROM hosts WHERE id IN (${HOST_ID}, ${LOST_HOST_ID})`;
  await pg.end();
});

dbTest('pending, running, and in_progress commands stay idempotent on a live host', async () => {
  for (const status of ['pending', 'running', 'in_progress']) {
    await pg!`
      DELETE FROM host_commands
       WHERE op = 'template.materialize'
         AND payload->>'templateId' = ${TEMPLATE_ID}
    `;
    const commandId = `cmd_materialize_${status}_${SUFFIX}`;
    await pg!`
      INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status)
      VALUES (
        ${commandId}, ${HOST_ID}, NULL, 'template.materialize',
        ${pg!.json({ templateId: TEMPLATE_ID })}, ${status}
      )
    `;

    const result = await requestTemplateMaterialization(TEMPLATE_ID, {
      cpu: TARGET_CPU,
      ramMb: 512,
      diskGb: 2,
      datacenters: [REGION],
    }, async () => { throw new Error('reused work must not wait'); });

    expect(result).toEqual({
      status: 'in_progress',
      queued: 0,
      hostId: HOST_ID,
      commandId,
    });
  }
});

dbTest('a pending command on a lost or stale host cannot wedge the template', async () => {
  for (const lostHost of [
    { state: 'lost', heartbeat: new Date() },
    { state: 'ready', heartbeat: new Date(Date.now() - 10 * 60_000) },
  ]) {
    await pg!`
      DELETE FROM host_commands
       WHERE op = 'template.materialize'
         AND payload->>'templateId' = ${TEMPLATE_ID}
    `;
    await pg!`
      UPDATE hosts
         SET state = ${lostHost.state}, last_heartbeat = ${lostHost.heartbeat}
       WHERE id = ${LOST_HOST_ID}
    `;
    const lostCommandId = `cmd_lost_${lostHost.state}_${SUFFIX}`;
    await pg!`
      INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status)
      VALUES (
        ${lostCommandId}, ${LOST_HOST_ID}, NULL, 'template.materialize',
        ${pg!.json({ templateId: TEMPLATE_ID })}, 'pending'
      )
    `;

    const result = await requestTemplateMaterialization(TEMPLATE_ID, {
      cpu: TARGET_CPU,
      ramMb: 512,
      diskGb: 2,
      datacenters: [REGION],
    }, async () => null);
    const [retired] = await pg!`
      SELECT status, finished_at, error_message
        FROM host_commands
       WHERE id = ${lostCommandId}
    `;

    expect(result.status).toBe('in_progress');
    expect(result.queued).toBe(1);
    expect(result.hostId).toBe(HOST_ID);
    expect(result.commandId).not.toBe(lostCommandId);
    expect(retired.status).toBe('failed');
    expect(retired.finished_at).not.toBeNull();
    expect(retired.error_message).toContain('materialization host unavailable before completion');
  }
});

dbTest('same rootfs directory without a recent exact template marker queues materialization', async () => {
  await pg!`
    UPDATE hosts
       SET metadata = metadata || ${pg!.json({
         templatePresence: {
           templates: [{
             name: TEMPLATE_NAME,
             hasRootfs: true,
             sizeBytes: TOTAL_SIZE_BYTES,
           }],
         },
       })}
     WHERE id = ${HOST_ID}
  `;

  const result = await requestTemplateMaterialization(TEMPLATE_ID, {
    cpu: TARGET_CPU,
    ramMb: 512,
    diskGb: 2,
    datacenters: [REGION],
  }, async () => null);
  const commands = await pg!`
    SELECT id, host_id, payload
      FROM host_commands
     WHERE op = 'template.materialize'
       AND payload->>'templateId' = ${TEMPLATE_ID}
  `;

  expect(result.status).toBe('in_progress');
  expect(result.queued).toBe(1);
  expect(result.hostId).toBe(HOST_ID);
  expect(commands).toHaveLength(1);
  expect(commands[0].host_id).toBe(HOST_ID);
  expect(commands[0].payload.templateId).toBe(TEMPLATE_ID);
});

dbTest('a recent exact template marker returns ready without duplicate work', async () => {
  await pg!`
    UPDATE hosts
       SET metadata = metadata || ${pg!.json({
         recentMaterializations: { [TEMPLATE_ID]: Date.now() },
       })}
     WHERE id = ${HOST_ID}
  `;

  const result = await requestTemplateMaterialization(TEMPLATE_ID, {
    cpu: TARGET_CPU,
    ramMb: 512,
    diskGb: 2,
    datacenters: [REGION],
  }, async () => { throw new Error('exact ready work must not wait'); });
  const commands = await pg!`
    SELECT id
      FROM host_commands
     WHERE op = 'template.materialize'
       AND payload->>'templateId' = ${TEMPLATE_ID}
  `;

  expect(result).toEqual({ status: 'ready', queued: 0, hostId: HOST_ID });
  expect(commands).toHaveLength(0);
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
