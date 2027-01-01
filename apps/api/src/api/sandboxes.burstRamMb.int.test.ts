// Burst RAM on the real create route against a real Postgres (config.ts sandboxBurstRamMbFor, seedBaker.ts
// burstSnapshotName, scheduler.ts GUEST_RAM_SQL): a granted org's lone create of less RAM than the grant gets a guest
// of the grant's RAM only by restoring its template's capture taken at that RAM. It is admitted to the org's pool and
// placed on its host at that RAM, the host restores that capture, and the row keeps the RAM it asked for in ram_mb,
// what billing reads, with the guest's in burst_ram_mb. A create that would cold-boot, or one placed on a host without
// that capture, keeps the RAM it asked for: its row, its host command and its host booking are the ask's. A create
// storm gets none of it. Every host allocation and org pool sum counts the guest's RAM afterwards.
import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { K, setConfig } from '../config';
import { flushAudit } from '../audit';
import { refreshStatefulTemplates } from '../seedBaker';
import { reconcileHostCapacity, releaseRamAboveLive } from '../scheduler';
import { orgPoolUsage } from '../orgPool';
import { db } from '../db/client';
import { sampleUptime } from '../billing';
import { sandboxesRoute } from './sandboxes';
import { __resetCreateStormForTest, __setStormWindowMsForTest } from '../createStorm';

const pg = intPg();
let org = '', host = '', tpl = '';
const NAME = `burst-ram-${process.pid}`;
const ASK = 2048, GRANT = 8192;
const keys = [K.ORG_OVERRIDES, K.BILLING_ENFORCED, K.STATEFUL_TEMPLATES, K.COLLAPSE_SPAWN_TX, K.SANDBOX_BURST_STORM_CREATES];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_burst_ram', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const create = (ramMb: number | null = ASK, cpu = 1, extra: Record<string, unknown> = {}) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: NAME, cpu, ...(ramMb != null ? { ram_mb: ramMb } : {}), disk_gb: 10, wait: false, ...extra }),
});
const command = async (sbx: string) => (await pg`SELECT op, payload FROM host_commands WHERE sandbox_id = ${sbx}`)[0];
const hostRam = async () => Number((await pg`SELECT ram_allocated_mb::int AS r FROM hosts WHERE id = ${host}`)[0].r);
// The host's booking once a create's commit has settled: a burst RAM create that did not land gives back M - ask after
// its commit, off the answer's path. Waits up to 2 s for `want`, then answers what the host holds.
async function hostRamSettled(want: number): Promise<number> {
  for (let i = 0; i < 40; i++) {
    const r = await hostRam();
    if (r === want) return r;
    await Bun.sleep(50);
  }
  return hostRam();
}
async function grant(ramMb: number | null, vcpus: number | null = null, pool: Record<string, unknown> = {}) {
  const base = saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...base, [org]: { tier: 'enterprise', inflight: 1000, maxTotalCpu: 100000, maxTotalRamMb: 100000000, maxTotalDiskGb: 10000000,
    spawnRatePerS: 1000, spawnBurst: 1000, spawnIpRatePerS: 1000, spawnIpBurst: 1000, ...pool,
    ...(ramMb ? { sandboxBurstRamMb: ramMb } : {}), ...(vcpus ? { sandboxBurstVcpus: vcpus } : {}) } }, 'burst-ram-test');
}
async function inventory(names: string[], canBurst = true) {
  await pg`UPDATE hosts SET metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, netPolicyV: 3,
    ...(canBurst ? { cpuBurstV: 1 } : {}), snapshotTemplates: names.map((name) => ({ name })) })} WHERE id = ${host}`;
}
// Every sandbox of the org out of the way: the pool and host sums below see only what a case made.
async function clearSandboxes() {
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`UPDATE hosts SET ram_allocated_mb = 0, cpu_allocated = 0, disk_allocated_gb = 0 WHERE id = ${host}`;
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ${host}`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${org}, ${1_000_000_000_000}, now())`;
  host = `host_bram_${process.pid}`;
  tpl = `tpl_bram_${process.pid}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           VALUES (${host}, 'fr-par', 'tz', '203.0.113.97', 'ready', 100000, 100000000, 10000000, now(), now())`;
  await pg`UPDATE hosts SET proxy_reachable = true WHERE id = ${host}`;
  await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, org_id, manifest_s3_key, capture, capture_condition, created_at)
           VALUES (${tpl}, ${NAME}, 'v1', '/x/vmlinux', ${`/x/${tpl}/rootfs.ext4`}, 1, ${ASK}, 10, 'ready', ${org}, ${`templates/${tpl}/manifest.json`}, 'stateful', ${pg.json({ cmd: 'true' })}, now())`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  await setConfig(K.BILLING_ENFORCED, true, 'burst-ram-test');
  // The other cases create one after another, quickly: never a storm for them (the storm case sets its own).
  await setConfig(K.SANDBOX_BURST_STORM_CREATES, 1000, 'burst-ram-test');
  await setConfig(K.STATEFUL_TEMPLATES, true, 'burst-ram-test');
  await refreshStatefulTemplates();
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg.begin(async (t: any) => {
    await t`SET LOCAL session_replication_role = replica`;
    for (const tbl of ['host_commands', 'sandbox_billing_watermark', 'sandbox_idempotency_keys', 'billing_events']) {
      await t`DELETE FROM ${t(tbl)} WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    }
    await t`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
    await t`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await t`DELETE FROM templates WHERE id = ${tpl}`;
    await t`DELETE FROM host_recent_reservations WHERE host_id = ${host}`;
    await t`DELETE FROM hosts WHERE id = ${host}`;
    await t`DELETE FROM credit_accounts WHERE org_id = ${org}`;
  });
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'burst-ram-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

// Both reads of the host's captures: its own SELECT, and the placed host's row in hand (create.collapse_spawn_tx).
for (const collapse of [false, true]) dbTest(`a granted org's lone create gets a guest of the grant's RAM only by restoring the capture taken at it, placed and admitted at it, its row at the ask (collapse_spawn_tx ${collapse})`, async () => {
  await setConfig(K.COLLAPSE_SPAWN_TX, collapse, 'burst-ram-test');
  const plain = `stateful-${tpl}`, ram = `stateful-${tpl}-ram${GRANT}`, both = `stateful-${tpl}-vcpu4-ram${GRANT}`, vcpu = `stateful-${tpl}-vcpu4`;
  const seen: Record<string, unknown> = {};
  for (const [label, g, vcpus, names, ask, extra, canBurst] of [
    ['granted, host has the capture at its RAM', GRANT, null, [plain, ram], ASK, {}, true],
    ['granted RAM and vCPUs, host has the capture of both', GRANT, 4, [plain, vcpu, both], ASK, {}, true],
    // The burst capture alone, without the plain one: it is what the create restores.
    ['granted, host has the capture at its RAM but not the plain one', GRANT, null, [ram], ASK, {}, true],
    // Placed on a host without the capture at its RAM: no burst RAM; the capture of its ask restores it.
    ['granted, host has only the plain capture', GRANT, null, [plain], ASK, {}, true],
    ['granted, host has only the vCPU capture', GRANT, 4, [plain, vcpu], ASK, {}, true],
    // A host whose agent runs no burst VMs is never sent a burst capture.
    ['granted, host has the capture but runs no burst VMs', GRANT, null, [plain, ram], ASK, {}, false],
    // Cold boots: no capture of the ask's size, or the caller skips the warm pool. Never at the grant's RAM.
    ['granted, an ask of no capture size', GRANT, null, [plain, ram], 4096, {}, true],
    ['granted, skipWarmPool', GRANT, null, [plain, ram], ASK, { skipWarmPool: true }, true],
    ['granted, an ask at the grant', GRANT, null, [plain, ram], GRANT, {}, true],
    ['not granted', null, null, [plain, ram], ASK, {}, true],
  ] as const) {
    await clearSandboxes();
    await grant(g, vcpus);
    await inventory([...names], canBurst);
    const r = await create(ask, 1, extra); const body = await r.json() as any;
    expect(r.status, `${label}: ${JSON.stringify(body)}`).toBe(201);
    const cmd = await command(body.id);
    const [row] = await pg`SELECT ram_mb, burst_ram_mb FROM sandboxes WHERE id = ${body.id}`;
    seen[label] = { op: cmd.op, templateName: cmd.payload?.templateName, ramMb: cmd.payload?.ramMb, cpu: cmd.payload?.cpu, cpuMax: cmd.payload?.cpuMax,
      fallbackCpuMax: cmd.payload?.coldFallback?.cpuMax, row: [row.ram_mb, row.burst_ram_mb],
      host: await hostRamSettled(Math.max(row.ram_mb, row.burst_ram_mb ?? 0)) };
  }
  expect(seen).toEqual({
    'granted, host has the capture at its RAM': { op: 'sandbox.restore_clone', templateName: `stateful-${tpl}-ram${GRANT}`, ramMb: GRANT, cpu: 1, cpuMax: undefined, fallbackCpuMax: undefined, row: [ASK, GRANT], host: GRANT },
    'granted RAM and vCPUs, host has the capture of both': { op: 'sandbox.restore_clone', templateName: both, ramMb: GRANT, cpu: 1, cpuMax: 4, fallbackCpuMax: 4, row: [ASK, GRANT], host: GRANT },
    'granted, host has the capture at its RAM but not the plain one': { op: 'sandbox.restore_clone', templateName: ram, ramMb: GRANT, cpu: 1, cpuMax: undefined, fallbackCpuMax: undefined, row: [ASK, GRANT], host: GRANT },
    'granted, host has only the plain capture': { op: 'sandbox.restore_clone', templateName: plain, ramMb: ASK, cpu: 1, cpuMax: undefined, fallbackCpuMax: undefined, row: [ASK, null], host: ASK },
    'granted, host has only the vCPU capture': { op: 'sandbox.restore_clone', templateName: vcpu, ramMb: ASK, cpu: 1, cpuMax: 4, fallbackCpuMax: 4, row: [ASK, null], host: ASK },
    'granted, host has the capture but runs no burst VMs': { op: 'sandbox.restore_clone', templateName: plain, ramMb: ASK, cpu: 1, cpuMax: undefined, fallbackCpuMax: undefined, row: [ASK, null], host: ASK },
    'granted, an ask of no capture size': { op: 'sandbox.create', templateName: undefined, ramMb: 4096, cpu: 1, cpuMax: undefined, fallbackCpuMax: undefined, row: [4096, null], host: 4096 },
    'granted, skipWarmPool': { op: 'sandbox.create', templateName: undefined, ramMb: ASK, cpu: 1, cpuMax: undefined, fallbackCpuMax: undefined, row: [ASK, null], host: ASK },
    'granted, an ask at the grant': { op: 'sandbox.create', templateName: undefined, ramMb: GRANT, cpu: 1, cpuMax: undefined, fallbackCpuMax: undefined, row: [GRANT, null], host: GRANT },
    'not granted': { op: 'sandbox.restore_clone', templateName: plain, ramMb: ASK, cpu: 1, cpuMax: undefined, fallbackCpuMax: undefined, row: [ASK, null], host: ASK },
  });
});

// Scoped to the default template (limits.org_overrides[org].sandboxBurstRamDefaultTemplateOnly): only a create of the
// template the org's defaultTemplate names gets the burst RAM. A create of any other of its templates (its inline image
// templates among them) restores the capture of its ask, with its burst vCPUs, on the same host with the same captures:
// placed, admitted and booked at its ask.
dbTest("scoped to the default template, only its creates get the burst RAM; another template's keep their ask and their burst vCPUs", async () => {
  const plain = `stateful-${tpl}`, vcpu = `stateful-${tpl}-vcpu4`, both = `stateful-${tpl}-vcpu4-ram${GRANT}`;
  const seen: Record<string, unknown> = {};
  for (const [label, scope] of [
    ['scoped, the template is the default', { sandboxBurstRamDefaultTemplateOnly: true, defaultTemplate: NAME }],
    ['scoped, another template is the default', { sandboxBurstRamDefaultTemplateOnly: true, defaultTemplate: `${NAME}-default` }],
    ['scoped, no default template', { sandboxBurstRamDefaultTemplateOnly: true }],
    ['not scoped, another template is the default', { defaultTemplate: `${NAME}-default` }],
  ] as const) {
    await clearSandboxes();
    await grant(GRANT, 4, { ...scope });
    await inventory([plain, vcpu, both]);
    const r = await create(); const body = await r.json() as any;
    expect(r.status, `${label}: ${JSON.stringify(body)}`).toBe(201);
    const cmd = await command(body.id);
    const [row] = await pg`SELECT ram_mb, burst_ram_mb FROM sandboxes WHERE id = ${body.id}`;
    seen[label] = { templateName: cmd.payload?.templateName, ramMb: cmd.payload?.ramMb, cpuMax: cmd.payload?.cpuMax,
      row: [row.ram_mb, row.burst_ram_mb], host: await hostRamSettled(Math.max(row.ram_mb, row.burst_ram_mb ?? 0)) };
  }
  expect(seen).toEqual({
    'scoped, the template is the default': { templateName: both, ramMb: GRANT, cpuMax: 4, row: [ASK, GRANT], host: GRANT },
    'scoped, another template is the default': { templateName: vcpu, ramMb: ASK, cpuMax: 4, row: [ASK, null], host: ASK },
    'scoped, no default template': { templateName: vcpu, ramMb: ASK, cpuMax: 4, row: [ASK, null], host: ASK },
    'not scoped, another template is the default': { templateName: both, ramMb: GRANT, cpuMax: 4, row: [ASK, GRANT], host: GRANT },
  });
});

// The give-back of a burst that did not land runs after the commit. A capacity recompute between the two (a pinned
// host's reservation writes no recent-reservation row) has already set the counter to what the host runs: the
// give-back then leaves it there instead of booking the host below its live sandboxes.
dbTest("a burst that did not land gives back M - ask, never below what the host's live sandboxes hold", async () => {
  await clearSandboxes();
  await grant(GRANT);
  await inventory([`stateful-${tpl}`]);
  const r = await create(); const b = await r.json() as any;
  expect(r.status).toBe(201);
  expect(await hostRamSettled(ASK)).toBe(ASK);
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${b.id}`;
  // As the recompute leaves it: the live sum, the ask.
  await pg`UPDATE hosts SET ram_allocated_mb = ${ASK} WHERE id = ${host}`;
  await releaseRamAboveLive(host, GRANT - ASK);
  expect(await hostRam()).toBe(ASK);
  // With a reservation still on top of it, the give-back takes exactly M - ask.
  await pg`UPDATE hosts SET ram_allocated_mb = ${GRANT + 1000} WHERE id = ${host}`;
  await releaseRamAboveLive(host, GRANT - ASK);
  expect(await hostRam()).toBe(ASK + 1000);
});

// Placement ranks the hosts with the capture at the grant's RAM first, then those with the capture at the burst
// vCPUs alone, then those with the plain capture: what restores the create where its burst RAM does not land.
dbTest('a granted create is placed on the host with the burst capture, else the vCPU capture, else the plain one', async () => {
  const other = `host_bram2_${process.pid}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           VALUES (${other}, 'fr-par', 'tz', '203.0.113.98', 'ready', 100000, 100000000, 10000000, now(), now())`;
  await pg`UPDATE hosts SET proxy_reachable = true WHERE id = ${other}`;
  const plain = `stateful-${tpl}`, vcpu = `stateful-${tpl}-vcpu4`, both = `stateful-${tpl}-vcpu4-ram${GRANT}`;
  const meta = (names: string[]) => pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, netPolicyV: 3, cpuBurstV: 1,
    snapshotTemplates: names.map((name) => ({ name })) });
  try {
    const seen: Record<string, unknown> = {};
    for (const [label, mine, theirs] of [
      ['the burst capture over the plain one', [plain, vcpu, both], [plain]],
      ['the vCPU capture over the plain one', [plain, vcpu], [plain]],
      ['the plain capture over none', [plain], []],
    ] as const) {
      const picks = new Set<string>();
      for (let i = 0; i < 4; i++) {
        await clearSandboxes();
        await pg`UPDATE hosts SET ram_allocated_mb = 0, cpu_allocated = 0, disk_allocated_gb = 0 WHERE id = ${other}`;
        await grant(GRANT, 4);
        await pg`UPDATE hosts SET metadata = ${meta([...mine])} WHERE id = ${host}`;
        await pg`UPDATE hosts SET metadata = ${meta([...theirs])} WHERE id = ${other}`;
        const r = await create(); const b = await r.json() as any;
        expect(r.status, `${label}: ${JSON.stringify(b)}`).toBe(201);
        picks.add((await pg`SELECT host_id FROM sandboxes WHERE id = ${b.id}`)[0].host_id === host ? 'the host with it' : 'the other');
      }
      seen[label] = [...picks];
    }
    expect(seen).toEqual({
      'the burst capture over the plain one': ['the host with it'],
      'the vCPU capture over the plain one': ['the host with it'],
      'the plain capture over none': ['the host with it'],
    });
  } finally {
    await pg.begin(async (t: any) => {
      await t`SET LOCAL session_replication_role = replica`;
      await t`DELETE FROM host_commands WHERE host_id = ${other}`;
      await t`UPDATE sandboxes SET host_id = ${host} WHERE host_id = ${other}`;
      await t`DELETE FROM host_recent_reservations WHERE host_id = ${other}`;
      await t`DELETE FROM hosts WHERE id = ${other}`;
    });
  }
});

// A create storm (createStorm.ts, config.ts sandboxBurstStormed, the burst vCPUs' gate): with
// limits.sandbox_burst_storm_creates 3, six creates of the org sent at once get the burst RAM only for the first two to
// arrive; the other four are placed, admitted and booted at the RAM they asked for. A lone create after the window gets
// it again.
dbTest('a create storm gets no burst RAM past the storm size; a lone create after it does', async () => {
  await clearSandboxes();
  const plain = `stateful-${tpl}`, ram = `stateful-${tpl}-ram${GRANT}`;
  await grant(GRANT);
  await inventory([plain, ram]);
  await setConfig(K.SANDBOX_BURST_STORM_CREATES, 3, 'burst-ram-test');
  __setStormWindowMsForTest(400);
  __resetCreateStormForTest();
  try {
    const rs = await Promise.all(Array.from({ length: 6 }, () => create()));
    const bodies = await Promise.all(rs.map((r) => r.json() as Promise<any>));
    rs.forEach((r, i) => expect(r.status, `${i}: ${JSON.stringify(bodies[i])}`).toBe(201));
    const cmds = await Promise.all(bodies.map((b) => command(b.id)));
    const rows = await pg`SELECT ram_mb, burst_ram_mb FROM sandboxes WHERE id = ANY(${bodies.map((b) => b.id)})`;
    expect(cmds.filter((c: any) => c.payload?.ramMb === GRANT).length).toBe(2);
    expect(cmds.filter((c: any) => c.payload?.ramMb === ASK && c.payload?.templateName === plain).length).toBe(4);
    expect(rows.filter((r: any) => r.burst_ram_mb === GRANT).length).toBe(2);
    expect(rows.every((r: any) => r.ram_mb === ASK)).toBe(true);
    expect(await hostRam()).toBe(2 * GRANT + 4 * ASK);
    await Bun.sleep(500);
    const lone = await create(); const lb = await lone.json() as any;
    expect(lone.status).toBe(201);
    expect((await command(lb.id)).payload?.ramMb).toBe(GRANT);
  } finally {
    __setStormWindowMsForTest(null);
    await setConfig(K.SANDBOX_BURST_STORM_CREATES, 1000, 'burst-ram-test');
  }
});

// After the create: every host allocation recompute and every org pool read count the guest's RAM, and the org's
// pool refuses a create that only the guest's RAM leaves no room for.
dbTest('the host recompute and the org pool count a burst sandbox at its guest RAM; the pool refuses past it', async () => {
  await clearSandboxes();
  await grant(GRANT);
  await inventory([`stateful-${tpl}`, `stateful-${tpl}-ram${GRANT}`]);
  const r = await create(); const b = await r.json() as any;
  expect(r.status).toBe(201);
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${b.id}`;
  // The reservation's grace is over: the recompute alone says what the host holds.
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ${host}`;
  await pg`UPDATE hosts SET ram_allocated_mb = 0 WHERE id = ${host}`;
  await reconcileHostCapacity();
  expect(await hostRam()).toBe(GRANT);
  expect((await orgPoolUsage(db, org)).ramMb).toBe(GRANT);
  const [adm] = await pg`SELECT used::bigint AS used FROM sandbox_spawn_check_pool(${org}, 1000, 0, 0, 0, 1000000, 0, 1000000)`;
  expect(Number(adm.used)).toBe(GRANT);
  // A pool of GRANT + ASK - 1: room for another create of the ask only if the burst sandbox counted its ask.
  await grant(null, null, { maxTotalRamMb: GRANT + ASK - 1 });
  const refused = await create(); const rb = await refused.json() as any;
  expect([refused.status, rb.code, rb.resource]).toEqual([429, 'pool_exceeded', 'ram_mb']);
});

// Billed at the RAM it asked for: the uptime sampler meters the row's ram_mb, never the guest's burst_ram_mb.
dbTest('a burst sandbox is billed at the RAM it asked for', async () => {
  await clearSandboxes();
  await grant(GRANT);
  await inventory([`stateful-${tpl}`, `stateful-${tpl}-ram${GRANT}`]);
  const r = await create(); const b = await r.json() as any;
  expect(r.status).toBe(201);
  expect((await pg`SELECT burst_ram_mb FROM sandboxes WHERE id = ${b.id}`)[0].burst_ram_mb).toBe(GRANT);
  // The API answers the RAM it asked for, and the guest's beside it.
  const got = await (await app.request(`/v1/sandboxes/${b.id}`)).json() as any;
  expect([got.ram_mb ?? got.ramMb, got.burst_ram_mb ?? got.burstRamMb]).toEqual([ASK, GRANT]);
  await pg`UPDATE sandboxes SET state = 'running', started_at = now() - interval '200 seconds' WHERE id = ${b.id}`;
  // The transition stamps billable_since now (trg_sandbox_billable_since): back it up with the anchor.
  await pg`UPDATE sandboxes SET billable_since = now() - interval '200 seconds' WHERE id = ${b.id}`;
  await pg`UPDATE sandbox_billing_watermark SET billed_through = now() - interval '100 seconds', storage_billed_through = now() - interval '100 seconds' WHERE sandbox_id = ${b.id}`;
  await sampleUptime();
  const [q] = await pg`SELECT COALESCE(SUM(quantity), 0)::bigint AS q FROM billing_events
                        WHERE sandbox_id = ${b.id} AND event_type = 'sandbox.uptime' AND size_class = 'ram_gib'`;
  // ~100 s at 2 GiB (the ask), not 8 GiB (the guest).
  expect(Number(q.q)).toBeGreaterThanOrEqual(100 * ASK / 1024);
  expect(Number(q.q)).toBeLessThanOrEqual(110 * ASK / 1024);
});
