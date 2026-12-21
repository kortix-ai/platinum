// The publish prewarm (prewarmFreshTemplates), against a real Postgres.
//
// LANE 2026-10-17: right after a new 2 GB template was published, the first
// wave of creates waited 10-16 s (4-5x warm), because every host fetched and
// assembled it inside that wave. The pass warms the other hosts at publish.
// Everything it must NOT do is a bound, so most tests here are refusals:
// the builder host, a host already busy, a full disk, an idle org, a host over
// its hourly rate, a spent region budget, a template outside the window. The
// assertions are about the OUTCOME (rows in host_commands), so a statement the
// server cannot parse fails here too (see templatePrewarm.prewarm.int.test.ts
// for the nine days that cost once).
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { cfgJson, K, setConfig } from './config';
import { myDatacenters } from './regions';
import { DB_READY, dbTest, intPg } from './test/integration';
import { PUBLISH_MAX_INFLIGHT, PUBLISH_PER_HOST_PER_HOUR, PUBLISH_REASON, prewarmFreshTemplates } from './templatePrewarm';

const SUFFIX = `${process.pid}_${Date.now()}`;
const ORG = `org_pubwarm_${SUFFIX}`;
const IDLE_ORG = `org_pubwarm_idle_${SUFFIX}`;
const BUILDER = `host_pubwarm_a_${SUFFIX}`;
const HOST_B = `host_pubwarm_b_${SUFFIX}`;
const HOST_C = `host_pubwarm_c_${SUFFIX}`;
const HOSTS = [BUILDER, HOST_B, HOST_C];
const TPL = `tpl_pubwarm_${SUFFIX}`;
const TPL_NAME = `pubwarm-${SUFFIX}`;
const USED_TPL = `tpl_pubwarm_used_${SUFFIX}`;
const IDLE_TPL = `tpl_pubwarm_idle_${SUFFIX}`;
const REGION = myDatacenters()?.[0] ?? 'test-dc';
const dirOf = (org: string, name: string) => `${org.toLowerCase()}__${name}`;
const DIR = dirOf(ORG, TPL_NAME);
const TB = 7_000_000_000_000;

let pg: ReturnType<typeof postgres> | null = null;
let flagBefore: unknown;
let overridesBefore: Record<string, unknown> = {};

/** A healthy, idle host: every gate in ready_hosts passes. */
const healthy = (over: Record<string, unknown> = {}) => ({
  s3Configured: true,
  cpu_used_pct: 10, mem_used_pct: 20, vm_slice_mem_pct: 10, load1: 1,
  diskUsage: { fsTotalBytes: TB, fsAvailBytes: TB / 2 },
  templatePresence: { templates: [] },
  ...over,
});

async function insertTemplate(id: string, org: string, name: string, createdAgo = '1 minute', lastUsed: string | null = null) {
  await pg!`
    INSERT INTO templates (id, org_id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb,
                           default_disk_gb, state, manifest_s3_key, manifest_s3_bucket, total_size_bytes,
                           created_at, last_used_at)
    VALUES (${id}, ${org}, ${name}, 'v1', '/var/platinum/vmlinux',
            ${`/var/platinum/data/templates/${dirOf(org, name)}/rootfs.ext4`}, 1, 1024, 10, 'ready',
            ${`templates/${id}/manifest.json`}, 'test-bucket', 2147483648,
            now() - ${createdAgo}::interval, ${lastUsed ? pg!`now() - ${lastUsed}::interval` : null})`;
}

/** The publish prewarms queued for a template, by host. */
async function queued(tpl = TPL): Promise<Array<{ host_id: string; status: string; payload: any }>> {
  return (await pg!`
    SELECT host_id, status, payload FROM host_commands
     WHERE op = 'template.materialize' AND payload->>'templateId' = ${tpl}
     ORDER BY host_id`) as any;
}

async function cmd(host: string, opts: { op?: string; status?: string; tpl?: string; reason?: string; ago?: string } = {}) {
  const payload: Record<string, unknown> = { templateId: opts.tpl ?? TPL };
  if (opts.reason) payload.reason = opts.reason;
  await pg!`
    INSERT INTO host_commands (id, host_id, op, payload, status, created_at)
    VALUES (${`cmd_pubwarm_${Math.random().toString(36).slice(2)}`}, ${host}, ${opts.op ?? 'template.materialize'},
            ${pg!.json(payload as any)}, ${opts.status ?? 'done'}, now() - ${opts.ago ?? '1 minute'}::interval)`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  flagBefore = cfgJson(K.TEMPLATE_PUBLISH_PREWARM);
  overridesBefore = (cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}) as Record<string, unknown>;
  for (const org of [ORG, IDLE_ORG]) {
    await pg`INSERT INTO bauth_organization (id, name, slug, created_at) VALUES (${org}, 'publish prewarm', ${org}, now())`;
  }
  for (const h of HOSTS) {
    await pg`
      INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                         cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata, unarchive_refs_v)
      VALUES (${h}, ${REGION}, 'tz', '203.0.113.98', 'ready', 64, 262144, 7000, 0, 0, 0, now(),
              ${pg.json(healthy())}, 1)`;
  }
  // The org spawns: another of its templates was used an hour ago.
  await insertTemplate(USED_TPL, ORG, `pubwarm-used-${SUFFIX}`, '3 days', '1 hour');
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(HOSTS)}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${`sbx_pubwarm_%_${SUFFIX}`}`;
  await pg`DELETE FROM templates WHERE id IN ${pg([TPL, IDLE_TPL])}`;
  for (const h of HOSTS) {
    await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now(), metadata = ${pg.json(healthy())} WHERE id = ${h}`;
  }
  // The builder holds the fresh rootfs; its presence lags a heartbeat, so the
  // build command is what tells the pass to leave it alone.
  await insertTemplate(TPL, ORG, TPL_NAME);
  await cmd(BUILDER, { op: 'template.build_from_spec', status: 'done' });
  await setConfig(K.TEMPLATE_PUBLISH_PREWARM, true, 'templatePrewarm.publish.int');
  await setConfig(K.ORG_OVERRIDES, overridesBefore, 'templatePrewarm.publish.int');
});

afterAll(async () => {
  if (!pg) return;
  await setConfig(K.TEMPLATE_PUBLISH_PREWARM, flagBefore ?? false, 'templatePrewarm.publish.int');
  await setConfig(K.ORG_OVERRIDES, overridesBefore, 'templatePrewarm.publish.int');
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(HOSTS)}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${`sbx_pubwarm_%_${SUFFIX}`}`;
  await pg`DELETE FROM templates WHERE id IN ${pg([TPL, USED_TPL, IDLE_TPL])}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg(HOSTS)}`;
  await pg`DELETE FROM bauth_organization WHERE id IN ${pg([ORG, IDLE_ORG])}`;
  await pg.end();
});

dbTest('THE FIX: a new template is queued on every other host at once, tagged as a publish prewarm', async () => {
  await prewarmFreshTemplates({ templateId: TPL });
  const rows = await queued();
  expect(rows.map((r) => r.host_id)).toEqual([HOST_B, HOST_C].sort());
  for (const r of rows) {
    expect(r.payload.reason).toBe(PUBLISH_REASON);
    expect(r.payload.rootfsPath).toBe(`/var/platinum/data/templates/${DIR}/rootfs.ext4`);
    expect(r.payload.manifestS3Key).toBe(`templates/${TPL}/manifest.json`);
  }
});

dbTest('off by default: with the flag off and no org override, nothing is queued', async () => {
  await setConfig(K.TEMPLATE_PUBLISH_PREWARM, false, 'templatePrewarm.publish.int');
  expect(await prewarmFreshTemplates({ templateId: TPL })).toBe(0);
  expect(await queued()).toHaveLength(0);
});

dbTest('the org override turns it on for one org while the flag is off, and off for one org while it is on', async () => {
  await setConfig(K.TEMPLATE_PUBLISH_PREWARM, false, 'templatePrewarm.publish.int');
  await setConfig(K.ORG_OVERRIDES, { ...overridesBefore, [ORG]: { templatePublishPrewarm: true } }, 'templatePrewarm.publish.int');
  await prewarmFreshTemplates({ templateId: TPL });
  expect(await queued()).toHaveLength(2);

  await pg!`DELETE FROM host_commands WHERE host_id IN ${pg!([HOST_B, HOST_C])}`;
  await setConfig(K.TEMPLATE_PUBLISH_PREWARM, true, 'templatePrewarm.publish.int');
  await setConfig(K.ORG_OVERRIDES, { ...overridesBefore, [ORG]: { templatePublishPrewarm: false } }, 'templatePrewarm.publish.int');
  await prewarmFreshTemplates({ templateId: TPL });
  expect(await queued()).toHaveLength(0);
});

dbTest('dedupe: a second pass queues nothing, while queued and after it ran', async () => {
  await prewarmFreshTemplates({ templateId: TPL });
  expect(await queued()).toHaveLength(2);
  await prewarmFreshTemplates();
  expect(await queued()).toHaveLength(2);
  // Done, but the heartbeat has not reported the rootfs yet: still once.
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now()
             WHERE op = 'template.materialize' AND payload->>'templateId' = ${TPL}`;
  await prewarmFreshTemplates();
  expect(await queued()).toHaveLength(2);
});

/** A sandbox of `tpl` created on `host` `ago` ago: what a create leaves behind. */
async function sandboxOn(host: string, ago = '1 minute', tpl = TPL) {
  await pg!`
    INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at)
    VALUES (${`sbx_pubwarm_${Math.random().toString(36).slice(2, 10)}_${SUFFIX}`}, ${ORG}, ${tpl}, ${host},
            'running', 1, 1024, 10, now() - ${ago}::interval)`;
}

// A create is read from its sandbox row, not its command: the command scan
// detoasted every payload in the window (prod 2026-11-03: 12,450 buffers,
// 4.1 s per 10 s pass, a create's payload 16 KB and a start's 103 KB).
dbTest('a host that created a sandbox of the fresh template in the window is left alone', async () => {
  await sandboxOn(HOST_B);
  await prewarmFreshTemplates({ templateId: TPL });
  expect((await queued()).map((r) => r.host_id)).toEqual([HOST_C]);
});

dbTest('a sandbox of the template made before the window, or of another template, does not count', async () => {
  await sandboxOn(HOST_B, '3 hours');
  await sandboxOn(HOST_C, '1 minute', USED_TPL);
  await prewarmFreshTemplates({ templateId: TPL });
  expect((await queued()).map((r) => r.host_id)).toEqual([HOST_B, HOST_C].sort());
});

dbTest('a host that already holds the rootfs, or is materializing anything, is skipped', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json(healthy({ templatePresence: { templates: [{ name: DIR, hasRootfs: true }] } }))}
             WHERE id = ${HOST_B}`;
  await cmd(HOST_C, { tpl: USED_TPL, status: 'in_progress' });
  await prewarmFreshTemplates({ templateId: TPL });
  expect(await queued()).toHaveLength(0);
});

dbTest('disk headroom: a host at 80% data disk, or with no disk reading, gets nothing', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json(healthy({ diskUsage: { fsTotalBytes: TB, fsAvailBytes: TB * 0.2 } }))}
             WHERE id = ${HOST_B}`;
  await pg!`UPDATE hosts SET metadata = ${pg!.json(healthy({ diskUsage: undefined }))} WHERE id = ${HOST_C}`;
  await prewarmFreshTemplates({ templateId: TPL });
  expect(await queued()).toHaveLength(0);
});

dbTest('an unhealthy, cordoned or silent host gets nothing', async () => {
  await pg!`UPDATE hosts SET metadata = ${pg!.json(healthy({ cpu_used_pct: 99 }))} WHERE id = ${HOST_B}`;
  await pg!`UPDATE hosts SET metadata = ${pg!.json(healthy({ cordoned: 'true' }))} WHERE id = ${HOST_C}`;
  await prewarmFreshTemplates({ templateId: TPL });
  expect(await queued()).toHaveLength(0);
  await pg!`UPDATE hosts SET metadata = ${pg!.json(healthy())}, last_heartbeat = now() - interval '5 minutes'
             WHERE id IN ${pg!([HOST_B, HOST_C])}`;
  await prewarmFreshTemplates({ templateId: TPL });
  expect(await queued()).toHaveLength(0);
});

dbTest('popularity: a template of an org that spawns nothing is not warmed anywhere', async () => {
  await insertTemplate(IDLE_TPL, IDLE_ORG, `pubwarm-idle-${SUFFIX}`);
  await prewarmFreshTemplates({ templateId: IDLE_TPL });
  expect(await queued(IDLE_TPL)).toHaveLength(0);
});

dbTest('the window: a template built over two hours ago is left to the hot pass', async () => {
  await pg!`UPDATE templates SET created_at = now() - interval '3 hours' WHERE id = ${TPL}`;
  await prewarmFreshTemplates({ templateId: TPL });
  expect(await queued()).toHaveLength(0);
});

dbTest('rate: a host that ran its hourly share of publish prewarms waits', async () => {
  for (let i = 0; i < PUBLISH_PER_HOST_PER_HOUR; i++) await cmd(HOST_B, { tpl: USED_TPL, reason: PUBLISH_REASON, ago: '10 minutes' });
  await prewarmFreshTemplates({ templateId: TPL });
  expect((await queued()).map((r) => r.host_id)).toEqual([HOST_C]);
});

dbTest('budget: with the region\'s publish prewarms all in flight, nothing more is queued', async () => {
  // In flight on the builder (not for this template), so the region is full.
  for (let i = 0; i < PUBLISH_MAX_INFLIGHT; i++) await cmd(BUILDER, { tpl: USED_TPL, reason: PUBLISH_REASON, status: 'pending' });
  expect(await prewarmFreshTemplates({ templateId: TPL })).toBe(0);
  expect(await queued()).toHaveLength(0);
});

dbTest('failure backoff: a template that failed on three hosts in the last hour is not retried', async () => {
  for (let i = 0; i < 3; i++) await cmd(BUILDER, { status: 'failed', ago: '5 minutes' });
  await prewarmFreshTemplates({ templateId: TPL });
  expect((await queued()).filter((r) => r.status !== 'failed')).toHaveLength(0);
});

// CPU-FIRST (templatePrewarm.ts cpuFirstSql), per template and guest kernel:
// a GPU host is warmed only when no host without one could boot the template.
dbTest('a GPU host is skipped while a host without one runs the kernel, and warmed when none does', async () => {
  try {
    await pg!`UPDATE hosts SET gpu_total = 1 WHERE id = ${HOST_C}`;
    await prewarmFreshTemplates({ templateId: TPL });
    expect((await queued()).map((r) => r.host_id)).toEqual([HOST_B]);
    // HOST_B warmed and HOST_C a GPU host: the builder (no GPU, no room asked of
    // it) still runs the kernel, so HOST_C stays cold.
    await pg!`DELETE FROM host_commands WHERE host_id IN ${pg!(HOSTS)} AND op = 'template.materialize'`;
    await pg!`UPDATE hosts SET gpu_total = 1 WHERE id = ${HOST_B}`;
    await prewarmFreshTemplates({ templateId: TPL });
    expect(await queued()).toHaveLength(0);
    // A kernel only the GPU hosts run: they are warmed.
    const K = `k-pubwarm-gpu-${SUFFIX}`;
    await pg!`UPDATE templates SET guest_kernel = ${K} WHERE id = ${TPL}`;
    await pg!`UPDATE hosts SET guest_kernel = ${K} WHERE id IN ${pg!([HOST_B, HOST_C])}`;
    await pg!`UPDATE hosts SET guest_kernel = ${`k-other-${SUFFIX}`} WHERE id = ${BUILDER}`;
    await prewarmFreshTemplates({ templateId: TPL });
    expect((await queued()).map((r) => r.host_id)).toEqual([HOST_B, HOST_C].sort());
  } finally {
    await pg!`UPDATE hosts SET gpu_total = 0, guest_kernel = NULL WHERE id IN ${pg!(HOSTS)}`;
  }
});
