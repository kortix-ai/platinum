// A TEMPLATE IS ONLY PLACED ON A HOST THAT BOOTS THE GUEST KERNEL IT WAS BUILT WITH.
//
// Rig 2026-10-14: three hosts installed from one control plane staged three
// different guest kernels (6.8.0-100, 6.8.0-88, 7.0.0-29). A template built on
// the 6.8.0-100 host carries only 6.8.0-100's vsock/virtiofs modules; the
// scheduler placed it on the 6.8.0-88 host, whose guest never reached
// vsock-ready, and the host-agent relaunched it four times.
//
// Driven end to end against real Postgres: the host reports its guest kernel on
// the heartbeat, the build completion records the builder's on the template,
// and schedule()/scheduleOnHost() honour it. See guestKernel.ts.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { schedule, scheduleOnHost, templateLocalityFor } from './scheduler';
import { hostsRoute } from './api/hosts';
import { guestKernelCompatible, guestKernelMatchSql, normalizeGuestKernel } from './guestKernel';
import { migrateSandbox } from './migration';
import { configValidationError, K, REGISTRY, resetConfig, setConfig } from './config';
import { db } from './db/client';
import { sql } from 'drizzle-orm';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
const hostIds: string[] = [];
const templateIds: string[] = [];
// A unique secrets-policy floor fences every placement here off from ambient
// ready hosts in a shared test database (same trick as the locality suite).
let policyV = 3_100_000 + (process.pid % 10_000) * 10;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((err, c) => c.json({ error: String(err?.message ?? err) }, 500));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  ORG = await makeOrg(pg);
});

afterAll(async () => {
  if (!pg) return;
  if (templateIds.length) await pg`DELETE FROM sandboxes WHERE template_id = ANY(${templateIds})`.catch(() => {});
  if (hostIds.length) await pg`DELETE FROM host_commands WHERE host_id = ANY(${hostIds})`.catch(() => {});
  if (templateIds.length) await pg`DELETE FROM templates WHERE id = ANY(${templateIds})`.catch(() => {});
  if (hostIds.length) await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

async function host(name: string, guestKernel: string | null, policy: number): Promise<string> {
  const id = await makeHost(pg!, { id: `host_gk_${name}_${process.pid}_${Date.now().toString(36)}`, state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts
               SET state = 'ready', proxy_reachable = true,
                   cpu_total = 1000000, cpu_allocated = 0,
                   ram_total_mb = 386303, ram_allocated_mb = 0,
                   disk_total_gb = 6000, disk_allocated_gb = 0,
                   gpu_total = 0, gpu_allocated = 0,
                   secret_policy_v = ${policy}, last_heartbeat = NOW(),
                   guest_kernel = ${guestKernel},
                   metadata = ${pg!.json({
                     cpu_used_pct: 5, mem_used_pct: 5, load1: 1,
                     diskUsage: { fsTotalBytes: 7_450_000_000_000, fsAvailBytes: 4_000_000_000_000 },
                   })}::jsonb
             WHERE id = ${id}`;
  return id;
}

const place = (policy: number, guestKernel: string | null) => schedule({
  cpu: 900_000, ramMb: 4096, diskGb: 20, gpus: 0, gpuType: null, minSecretPolicyV: policy, guestKernel,
});
const release = async () => {
  await pg!`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, last_heartbeat = NOW()
             WHERE id = ANY(${hostIds})`;
};
const guestKernelOf = async (table: 'hosts' | 'templates', id: string) =>
  ((await pg!`SELECT guest_kernel FROM ${pg!(table)} WHERE id = ${id}`) as any[])[0]?.guest_kernel ?? null;

test('normalizeGuestKernel keeps real versions and drops what is not one', () => {
  for (const v of ['6.8.0-100-generic', '7.0.0-29-generic', '6.8.0-1012-aws', '6.8.12+deb13-amd64']) {
    expect(normalizeGuestKernel(v)).toBe(v);
  }
  for (const v of ['', '1', 'version 1', '(SYSV)', 'x'.repeat(300), "6.8.0'; DROP TABLE hosts", 42, null, undefined]) {
    expect(normalizeGuestKernel(v)).toBeNull();
  }
});

dbTest('a template is placed only on a host with its guest kernel (or one that reports none)', async () => {
  const policy = ++policyV;
  const k100 = await host('k100', '6.8.0-100-generic', policy);
  const k88 = await host('k88', '6.8.0-88-generic', policy);
  // The 6.8.0-100 template never lands on the 6.8.0-88 host, however often we ask.
  for (let i = 0; i < 8; i++) {
    const p = await place(policy, '6.8.0-100-generic');
    expect(p?.hostId).toBe(k100);
    await release();
  }
  // No host with its kernel ⇒ no placement at all, rather than a boot loop.
  expect(await place(policy, '7.0.0-29-generic')).toBeNull();
  // A template with no recorded kernel is placeable on either, as before.
  const seen = new Set<string>();
  for (let i = 0; i < 24 && seen.size < 2; i++) {
    const p = await place(policy, null);
    if (p) seen.add(p.hostId);
    await release();
  }
  expect([...seen].sort()).toEqual([k100, k88].sort());
});

dbTest('a host that does not report a guest kernel stays eligible (rollout)', async () => {
  const policy = ++policyV;
  const legacy = await host('legacy', null, policy);
  const p = await place(policy, '6.8.0-100-generic');
  expect(p?.hostId).toBe(legacy);
  await release();
});

dbTest('a NAMED host is refused when its guest kernel cannot boot the template', async () => {
  const policy = ++policyV;
  const k88 = await host('named88', '6.8.0-88-generic', policy);
  const req = { cpu: 1, ramMb: 512, diskGb: 1 };
  expect(await scheduleOnHost(k88, { ...req, guestKernel: '6.8.0-100-generic' })).toBeNull();
  const ok = await scheduleOnHost(k88, { ...req, guestKernel: '6.8.0-88-generic' });
  expect(ok?.hostId).toBe(k88);
  const any = await scheduleOnHost(k88, { ...req });
  expect(any?.hostId).toBe(k88);
  await release();
});

dbTest('the heartbeat replaces hosts.guest_kernel; absent or malformed is NULL', async () => {
  const id = await host('beat', null, 0);
  const beat = (extra: Record<string, unknown>) => app.request(`/h/${id}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': id },
    body: JSON.stringify({ vms: [], ...extra }),
  });
  expect((await beat({ guestKernel: '6.8.0-100-generic' })).status).toBe(200);
  expect(await guestKernelOf('hosts', id)).toBe('6.8.0-100-generic');
  // A re-staged kernel moves the host within one beat.
  expect((await beat({ guestKernel: '7.0.0-29-generic' })).status).toBe(200);
  expect(await guestKernelOf('hosts', id)).toBe('7.0.0-29-generic');
  // Malformed never fails the beat, and never leaves a stale claim behind.
  expect((await beat({ guestKernel: 'version 1' })).status).toBe(200);
  expect(await guestKernelOf('hosts', id)).toBeNull();
  expect((await beat({ guestKernel: 'x'.repeat(300) })).status).toBe(200);
  expect(await guestKernelOf('hosts', id)).toBeNull();
  await beat({ guestKernel: '6.8.0-100-generic' });
  expect((await beat({})).status).toBe(200);
  expect(await guestKernelOf('hosts', id)).toBeNull();
});

dbTest('a completed build records its builder host guest kernel on the template', async () => {
  const builder = await host('builder', '6.8.0-100-generic', 0);
  const tpl = await makeTemplate(pg!, { state: 'building' });
  templateIds.push(tpl);
  await pg!`UPDATE templates SET org_id = ${ORG} WHERE id = ${tpl}`;
  const cmd = await makeHostCommand(pg!, { hostId: builder, templateId: tpl }, { op: 'template.build_from_image', status: 'in_progress' });
  const res = await app.request(`/h/${builder}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': builder },
    body: JSON.stringify({
      commandId: cmd, status: 'done',
      result: {
        templateId: tpl, rootfsPath: '/var/platinum/data/templates/gk/rootfs.ext4',
        manifestS3Key: `templates/${tpl}/manifest.json`, manifestSha256: 'a'.repeat(64),
        chunkSize: 1048576, totalSizeBytes: 4096, chunkCount: 1,
      },
    }),
  });
  expect(res.status).toBe(200);
  expect(await guestKernelOf('templates', tpl)).toBe('6.8.0-100-generic');
  // …and every re-placement of a sandbox from it is held to that kernel.
  const loc = await templateLocalityFor(tpl);
  expect(loc.guestKernel).toBe('6.8.0-100-generic');
  expect(loc.preferTemplateId).toBe(tpl);
});

dbTest('a non-build completion does not rewrite the template guest kernel', async () => {
  const other = await host('chunker', '6.8.0-88-generic', 0);
  const tpl = await makeTemplate(pg!, { state: 'ready' });
  templateIds.push(tpl);
  await pg!`UPDATE templates SET org_id = ${ORG}, guest_kernel = '6.8.0-100-generic' WHERE id = ${tpl}`;
  const cmd = await makeHostCommand(pg!, { hostId: other, templateId: tpl }, { op: 'template.chunkify', status: 'in_progress' });
  const res = await app.request(`/h/${other}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': other },
    body: JSON.stringify({
      commandId: cmd, status: 'done',
      result: { templateId: tpl, manifestS3Key: `templates/${tpl}/manifest.json`, manifestSha256: 'b'.repeat(64), chunkSize: 1048576, totalSizeBytes: 4096, chunkCount: 1 },
    }),
  });
  expect(res.status).toBe(200);
  expect(await guestKernelOf('templates', tpl)).toBe('6.8.0-100-generic');
});

test('guestKernelCompatible is the same rule as the placement gate', () => {
  expect(guestKernelCompatible('6.8.0-100-generic', '6.8.0-100-generic')).toBe(true);
  expect(guestKernelCompatible('6.8.0-100-generic', '6.8.0-88-generic')).toBe(false);
  // Unknown on either side is compatible (rollout).
  expect(guestKernelCompatible('6.8.0-100-generic', null)).toBe(true);
  expect(guestKernelCompatible(null, '6.8.0-88-generic')).toBe(true);
  expect(guestKernelCompatible(undefined, undefined)).toBe(true);
});

// Drain, rebalance and /migrate pick their target themselves and hand it to
// migrateSandbox, so it refuses a target that cannot boot the template.
dbTest('a migration onto a host with another guest kernel is refused', async () => {
  const src = await host('mig_src', '6.8.0-100-generic', 0);
  const k88 = await host('mig_k88', '6.8.0-88-generic', 0);
  await pg!`UPDATE hosts SET family = 'haswell-test-dc' WHERE id IN (${src}, ${k88})`;
  const tpl = await makeTemplate(pg!, { state: 'ready' });
  templateIds.push(tpl);
  await pg!`UPDATE templates SET guest_kernel = '6.8.0-100-generic' WHERE id = ${tpl}`;
  const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: tpl, hostId: src }, { state: 'stopped' });
  await expect(migrateSandbox(sbx, { targetHostId: k88, keepStopped: true })).rejects.toThrow(/guest-kernel migration refused/);
  const [row] = await pg!`SELECT state, host_id FROM sandboxes WHERE id = ${sbx}`;
  expect(row.state).toBe('stopped');
  expect(row.host_id).toBe(src);
});

// PROD 2026-10-15. A 6.8.0-100 host joined four hosts whose agents predate the
// report (all staging 6.8.0-88). Fail-open let the mismatch through BOTH ways:
// the new host took the legacy templates (60/60 creates failed there) and the
// templates it built went to the silent hosts (58/58 failed). With
// placement.unreported_guest_kernel set, unknown means that kernel on both
// sides, so neither direction can mismatch.
const assume = (k: string) => setConfig(K.UNREPORTED_GUEST_KERNEL, k, 'scheduler.guestKernel.int');
const unassume = () => resetConfig(K.UNREPORTED_GUEST_KERNEL, 'scheduler.guestKernel.int');

dbTest('with unreported_guest_kernel set, an unknown kernel is that kernel on both sides', async () => {
  try {
    await assume('6.8.0-88-generic');
    // The new host cannot take a legacy (unstamped) template…
    expect(guestKernelCompatible(null, '6.8.0-100-generic')).toBe(false);
    // …and its builds cannot land on a host that does not report.
    expect(guestKernelCompatible('6.8.0-100-generic', null)).toBe(false);
    // Legacy on legacy, and a stamped 6.8.0-88 template on a silent host, still place.
    expect(guestKernelCompatible(null, null)).toBe(true);
    expect(guestKernelCompatible('6.8.0-88-generic', null)).toBe(true);
    expect(guestKernelCompatible(null, '6.8.0-88-generic')).toBe(true);
    expect(guestKernelCompatible('6.8.0-100-generic', '6.8.0-100-generic')).toBe(true);
  } finally {
    await unassume();
  }
  // Reset: fail-open, the rollout behaviour.
  expect(guestKernelCompatible('6.8.0-100-generic', null)).toBe(true);
  expect(guestKernelCompatible(null, '6.8.0-100-generic')).toBe(true);
});

test('the setting accepts a kernel version or empty, nothing else', () => {
  const def = REGISTRY[K.UNREPORTED_GUEST_KERNEL];
  expect(def.default).toBe('');
  for (const v of ['', '6.8.0-88-generic', '7.0.0-29-generic', '6.8.12+deb13-amd64']) {
    expect(configValidationError(def, v)).toBeNull();
  }
  for (const v of ['version 1', 'x', "6.8.0'; DROP TABLE hosts"]) {
    expect(configValidationError(def, v)).not.toBeNull();
  }
});

dbTest('with unreported_guest_kernel set, schedule() keeps legacy templates off a new-kernel host and its builds off silent hosts', async () => {
  const policy = ++policyV;
  const silent = await host('silent', null, policy);
  const k100 = await host('new100', '6.8.0-100-generic', policy);
  try {
    await assume('6.8.0-88-generic');
    for (let i = 0; i < 8; i++) {
      // An unstamped (legacy) template, or a build with no kernel yet: never the new host.
      expect((await place(policy, null))?.hostId).toBe(silent);
      await release();
      // A template the new host built: never a host that does not report.
      expect((await place(policy, '6.8.0-100-generic'))?.hostId).toBe(k100);
      await release();
    }
    expect((await place(policy, '6.8.0-88-generic'))?.hostId).toBe(silent);
    await release();
    // A NAMED host is held to the same rule.
    const req = { cpu: 1, ramMb: 512, diskGb: 1 };
    expect(await scheduleOnHost(k100, { ...req })).toBeNull();
    expect(await scheduleOnHost(silent, { ...req, guestKernel: '6.8.0-100-generic' })).toBeNull();
    expect((await scheduleOnHost(silent, { ...req }))?.hostId).toBe(silent);
    await release();
  } finally {
    await unassume();
  }
  // Unset again: exactly the rollout behaviour.
  const seen = new Set<string>();
  for (let i = 0; i < 24 && seen.size < 2; i++) {
    const p = await place(policy, null);
    if (p) seen.add(p.hostId);
    await release();
  }
  expect([...seen].sort()).toEqual([silent, k100].sort());
});

dbTest('guestKernelMatchSql follows the setting too (template prewarm, probation)', async () => {
  const match = async (h: string | null, t: string | null) =>
    ((await db.execute(sql`SELECT ${guestKernelMatchSql(sql`${h}::text`, sql`${t}::text`)} AS ok`)) as any[])[0].ok;
  expect(await match(null, '6.8.0-100-generic')).toBe(true);
  expect(await match('6.8.0-100-generic', null)).toBe(true);
  try {
    await assume('6.8.0-88-generic');
    expect(await match(null, '6.8.0-100-generic')).toBe(false);
    expect(await match('6.8.0-100-generic', null)).toBe(false);
    expect(await match(null, null)).toBe(true);
    expect(await match('6.8.0-88-generic', null)).toBe(true);
    expect(await match('6.8.0-100-generic', '6.8.0-100-generic')).toBe(true);
  } finally {
    await unassume();
  }
});
