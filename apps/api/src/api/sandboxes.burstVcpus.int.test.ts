// Burst vCPUs on the real create route against a real Postgres (config.ts sandboxBurstVcpusFor, seedBaker.ts
// burstSnapshotName): a granted org's create of fewer vCPUs restores the template's capture taken at N vCPUs
// and names N to the host (restore_clone cpuMax), only when the placed host reports that capture. Without the
// grant, or on a host that has only the plain capture, the restore is exactly what it was. Every create is
// charged the cpu it asked for: the row and the host's allocation.
import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { K, setConfig } from '../config';
import { flushAudit } from '../audit';
import { refreshStatefulTemplates } from '../seedBaker';
import { sandboxesRoute } from './sandboxes';
import { __resetCreateStormForTest, __setStormWindowMsForTest } from '../createStorm';
import { internalRequest } from '../compat/core/dispatch';

const pg = intPg();
let org = '', host = '', tpl = '', btpl = '';
const NAME = `burst-node-${process.pid}`;
// A platform browser template (global, a browser prefix: seedBaker.ts isPlatformBrowserTemplate) at a browser's
// 2 vCPU, 2 GiB. The sized prefix, so no browsers/service.ts lookup by prefix (previousTemplate) ever serves it.
const BROWSER_NAME = `vcpu4-browser-bvcpu-${process.pid}`;
const keys = [K.ORG_OVERRIDES, K.BILLING_ENFORCED, K.STATEFUL_TEMPLATES, K.COLLAPSE_SPAWN_TX, K.SANDBOX_BURST_STORM_CREATES];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_burst', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const create = (cpu = 1, ramMb = 2048, template = NAME) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template, cpu, ram_mb: ramMb, disk_gb: 10, wait: false }),
});
const createBrowser = (ramMb = 2048) => create(2, ramMb, BROWSER_NAME);
const command = async (sbx: string) => (await pg`SELECT op, payload FROM host_commands WHERE sandbox_id = ${sbx}`)[0];
async function grant(vcpus: number | null, browserVcpus: number | null = null) {
  const base = saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...base, [org]: { tier: 'enterprise', inflight: 1000, maxTotalCpu: 100000, maxTotalRamMb: 100000000, maxTotalDiskGb: 10000000,
    spawnRatePerS: 1000, spawnBurst: 1000, spawnIpRatePerS: 1000, spawnIpBurst: 1000,
    ...(vcpus ? { sandboxBurstVcpus: vcpus } : {}), ...(browserVcpus ? { browserBurstVcpus: browserVcpus } : {}) } }, 'burst-test');
}
async function inventory(names: string[], cpuBurstV: number | null = 1) {
  await pg`UPDATE hosts SET metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, netPolicyV: 3,
    ...(cpuBurstV != null ? { cpuBurstV } : {}), snapshotTemplates: names.map((name) => ({ name })) })} WHERE id = ${host}`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${org}, ${1_000_000_000_000}, now())`;
  host = `host_bvcpu_${process.pid}`;
  tpl = `tpl_bvcpu_${process.pid}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           VALUES (${host}, 'fr-par', 'tz', '203.0.113.96', 'ready', 100000, 100000000, 10000000, now(), now())`;
  await pg`UPDATE hosts SET proxy_reachable = true WHERE id = ${host}`;
  await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, org_id, manifest_s3_key, capture, capture_condition, created_at)
           VALUES (${tpl}, ${NAME}, 'v1', '/x/vmlinux', ${`/x/${tpl}/rootfs.ext4`}, 1, 2048, 10, 'ready', ${org}, ${`templates/${tpl}/manifest.json`}, 'stateful', ${pg.json({ cmd: 'true' })}, now())`;
  btpl = `tpl_bvcpub_${process.pid}`;
  await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, org_id, manifest_s3_key, capture, capture_condition, created_at)
           VALUES (${btpl}, ${BROWSER_NAME}, 'v1', '/x/vmlinux', ${`/x/${btpl}/rootfs.ext4`}, 2, 2048, 10, 'ready', NULL, ${`templates/${btpl}/manifest.json`}, 'stateful', ${pg.json({ cmd: 'true' })}, now())`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  await setConfig(K.BILLING_ENFORCED, true, 'burst-test');
  // The other cases create one after another, quickly: never a storm for them (the storm case sets its own).
  await setConfig(K.SANDBOX_BURST_STORM_CREATES, 1000, 'burst-test');
  await setConfig(K.STATEFUL_TEMPLATES, true, 'burst-test');
  // The seed baker's resolution of the plain capture (1 vCPU, as the template).
  await refreshStatefulTemplates();
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg.begin(async (t: any) => {
    await t`SET LOCAL session_replication_role = replica`;
    for (const tbl of ['host_commands', 'sandbox_billing_watermark', 'sandbox_idempotency_keys']) {
      await t`DELETE FROM ${t(tbl)} WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    }
    await t`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
    await t`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await t`DELETE FROM templates WHERE id IN (${tpl}, ${btpl})`;
    await t`DELETE FROM hosts WHERE id = ${host}`;
    await t`DELETE FROM credit_accounts WHERE org_id = ${org}`;
  });
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'burst-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

// Both reads of the host's captures: its own SELECT, and the placed host's row in hand (create.collapse_spawn_tx).
for (const collapse of [false, true]) dbTest(`a granted org restores the burst capture its host has, with its vCPUs named; every create is charged the cpu it asked (collapse_spawn_tx ${collapse})`, async () => {
  await setConfig(K.COLLAPSE_SPAWN_TX, collapse, 'burst-test');
  const plain = `stateful-${tpl}`, burst = `stateful-${tpl}-vcpu4`;
  const seen: Record<string, { op: string; templateName: unknown; cpuMax: unknown; cpu: unknown }> = {};
  for (const [label, vcpus, names, cap] of [
    ['granted, host has the burst capture', 4, [plain, burst], 1],
    ['granted, host has only the plain capture', 4, [plain], 1],
    ['granted 2, host has only a capture at 4', 2, [plain, burst], 1],
    // An agent that does not advertise burst VMs would drop cpuMax: never sent one.
    ['granted, host agent without cpuBurstV', 4, [plain, burst], null],
    ['not granted', null, [plain, burst], 1],
  ] as const) {
    await grant(vcpus);
    await inventory([...names], cap);
    const before = (await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`)[0].cpu as number;
    const r = await create(); const body = await r.json() as any;
    expect(r.status, `${label}: ${JSON.stringify(body)}`).toBe(201);
    const cmd = await command(body.id);
    const [row] = await pg`SELECT cpu, ram_mb FROM sandboxes WHERE id = ${body.id}`;
    const after = (await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`)[0].cpu as number;
    expect([label, row.cpu, row.ram_mb, after - before]).toEqual([label, 1, 2048, 1]);
    seen[label] = { op: cmd.op, templateName: cmd.payload?.templateName, cpuMax: cmd.payload?.cpuMax, cpu: cmd.payload?.cpu };
  }
  expect(seen).toEqual({
    'granted, host has the burst capture': { op: 'sandbox.restore_clone', templateName: burst, cpuMax: 4, cpu: 1 },
    'granted, host has only the plain capture': { op: 'sandbox.restore_clone', templateName: plain, cpuMax: undefined, cpu: 1 },
    'granted 2, host has only a capture at 4': { op: 'sandbox.restore_clone', templateName: plain, cpuMax: undefined, cpu: 1 },
    'granted, host agent without cpuBurstV': { op: 'sandbox.restore_clone', templateName: plain, cpuMax: undefined, cpu: 1 },
    'not granted': { op: 'sandbox.restore_clone', templateName: plain, cpuMax: undefined, cpu: 1 },
  });
});

// The same grant on a cold boot: a size no capture matches boots cold, and its create asks the host for the
// grant's vCPUs (cpuMax); a restore's cold fallback carries them too. The row and the host's allocation stay
// at the asked cpu.
dbTest('a granted org\'s cold boot asks for its burst vCPUs; the row and the allocation keep the asked cpu', async () => {
  const plain = `stateful-${tpl}`;
  await inventory([plain]);
  const seen: Record<string, unknown> = {};
  for (const [label, vcpus, cpu, ramMb] of [
    ['granted, cold (no capture at 4096 MB)', 4, 1, 4096],
    ['granted, cold at 2 vCPUs', 4, 2, 4096],
    ['granted, cold at the grant', 4, 4, 4096],
    ['not granted, cold', null, 1, 4096],
    ['granted, plain restore', 4, 1, 2048],
  ] as const) {
    await grant(vcpus);
    const before = (await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`)[0].cpu as number;
    const r = await create(cpu, ramMb); const body = await r.json() as any;
    expect(r.status, `${label}: ${JSON.stringify(body)}`).toBe(201);
    const cmd = await command(body.id);
    const [row] = await pg`SELECT cpu FROM sandboxes WHERE id = ${body.id}`;
    const after = (await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`)[0].cpu as number;
    expect([label, row.cpu, after - before]).toEqual([label, cpu, cpu]);
    seen[label] = { op: cmd.op, cpu: cmd.payload?.cpu, cpuMax: cmd.payload?.cpuMax, fallbackCpuMax: cmd.payload?.coldFallback?.cpuMax };
  }
  expect(seen).toEqual({
    'granted, cold (no capture at 4096 MB)': { op: 'sandbox.create', cpu: 1, cpuMax: 4, fallbackCpuMax: undefined },
    'granted, cold at 2 vCPUs': { op: 'sandbox.create', cpu: 2, cpuMax: 4, fallbackCpuMax: undefined },
    'granted, cold at the grant': { op: 'sandbox.create', cpu: 4, cpuMax: undefined, fallbackCpuMax: undefined },
    'not granted, cold': { op: 'sandbox.create', cpu: 1, cpuMax: undefined, fallbackCpuMax: undefined },
    'granted, plain restore': { op: 'sandbox.restore_clone', cpu: 1, cpuMax: undefined, fallbackCpuMax: 4 },
  });
});

// A create storm (createStorm.ts, config.ts sandboxBurstStormed): with limits.sandbox_burst_storm_creates 3, six
// creates of the org sent at once get the burst only for the first two to arrive, on the restore path and on the
// cold one, and so do six sent one after another within the window (none waits, so none is in flight at the next);
// a create on its own after the window gets it again. No create of a storm is refused.
dbTest('a create storm gets no burst vCPUs past the storm size; a lone create after it does', async () => {
  const plain = `stateful-${tpl}`, burst = `stateful-${tpl}-vcpu4`;
  await grant(4);
  await inventory([plain, burst]);
  await setConfig(K.SANDBOX_BURST_STORM_CREATES, 3, 'burst-test');
  __setStormWindowMsForTest(400);
  try {
    for (const [label, ramMb, op] of [['restore', 2048, 'sandbox.restore_clone'], ['cold', 4096, 'sandbox.create']] as const) {
      __resetCreateStormForTest(); // the earlier creates are not part of this storm
      const rs = await Promise.all(Array.from({ length: 6 }, () => create(1, ramMb)));
      const bodies = await Promise.all(rs.map((r) => r.json() as Promise<any>));
      rs.forEach((r, i) => expect(r.status, `${label} ${i}: ${JSON.stringify(bodies[i])}`).toBe(201));
      const cmds = await Promise.all(bodies.map((b) => command(b.id)));
      expect(cmds.every((c: any) => c.op === op), label).toBe(true);
      const bursting = cmds.filter((c: any) => c.payload?.cpuMax === 4).length;
      expect([label, bursting]).toEqual([label, 2]);
      if (op === 'sandbox.restore_clone') {
        expect(cmds.filter((c: any) => c.payload?.templateName === burst).length).toBe(2);
      }
      // Six that do not overlap in flight, one after another inside the window: a storm by its arrivals.
      __resetCreateStormForTest();
      __setStormWindowMsForTest(60_000);
      let seqBursts = 0;
      for (let i = 0; i < 6; i++) {
        const r = await create(1, ramMb); const b = await r.json() as any;
        expect(r.status).toBe(201);
        if ((await command(b.id)).payload?.cpuMax === 4) seqBursts++;
      }
      expect([label, 'sequential', seqBursts]).toEqual([label, 'sequential', 2]);
      __setStormWindowMsForTest(400);
      await Bun.sleep(500);
      const lone = await create(1, ramMb); const lb = await lone.json() as any;
      expect(lone.status).toBe(201);
      expect([label, (await command(lb.id)).payload?.cpuMax]).toEqual([label, 4]);
      await Bun.sleep(500);
    }
  } finally {
    __setStormWindowMsForTest(null);
    await setConfig(K.SANDBOX_BURST_STORM_CREATES, 1000, 'burst-test');
  }
});

// BROWSER burst vCPUs (config.ts browserBurstVcpusFor, seedBaker.ts burstVcpusForTemplate): a create of a platform
// browser template (what browsers/service.ts sends through this route) restores the template's capture taken at N
// under the org's browser grant, charged and placed at the browser's 2 vCPUs. The sandbox grant never bursts a
// browser, even on a host that has the burst capture (baked for another org's browser grant), and the browser grant
// never bursts a sandbox.
for (const collapse of [false, true]) dbTest(`a browser restores its template's burst capture under the browser grant only, charged as 2 vCPUs (collapse_spawn_tx ${collapse})`, async () => {
  await setConfig(K.COLLAPSE_SPAWN_TX, collapse, 'burst-test');
  const plain = `stateful-${btpl}`, burst = `stateful-${btpl}-vcpu4`;
  const seen: Record<string, { op: string; templateName: unknown; cpuMax: unknown; cpu: unknown }> = {};
  for (const [label, sbxGrant, brGrant, names, cap] of [
    ['browser grant, host has the burst capture', null, 4, [plain, burst], 1],
    ['browser grant, host has only the plain capture', null, 4, [plain], 1],
    ['browser grant, host agent without cpuBurstV', null, 4, [plain, burst], null],
    ['sandbox grant only, host has the burst capture', 4, null, [plain, burst], 1],
    ['both grants, host has the burst capture', 8, 4, [plain, burst], 1],
    ['not granted', null, null, [plain, burst], 1],
  ] as const) {
    await grant(sbxGrant, brGrant);
    await inventory([...names], cap);
    const before = (await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`)[0].cpu as number;
    const r = await createBrowser(); const body = await r.json() as any;
    expect(r.status, `${label}: ${JSON.stringify(body)}`).toBe(201);
    const cmd = await command(body.id);
    const [row] = await pg`SELECT cpu, ram_mb FROM sandboxes WHERE id = ${body.id}`;
    const after = (await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`)[0].cpu as number;
    expect([label, row.cpu, row.ram_mb, after - before]).toEqual([label, 2, 2048, 2]);
    seen[label] = { op: cmd.op, templateName: cmd.payload?.templateName, cpuMax: cmd.payload?.cpuMax, cpu: cmd.payload?.cpu };
  }
  expect(seen).toEqual({
    'browser grant, host has the burst capture': { op: 'sandbox.restore_clone', templateName: burst, cpuMax: 4, cpu: 2 },
    'browser grant, host has only the plain capture': { op: 'sandbox.restore_clone', templateName: plain, cpuMax: undefined, cpu: 2 },
    'browser grant, host agent without cpuBurstV': { op: 'sandbox.restore_clone', templateName: plain, cpuMax: undefined, cpu: 2 },
    'sandbox grant only, host has the burst capture': { op: 'sandbox.restore_clone', templateName: plain, cpuMax: undefined, cpu: 2 },
    'both grants, host has the burst capture': { op: 'sandbox.restore_clone', templateName: burst, cpuMax: 4, cpu: 2 },
    'not granted': { op: 'sandbox.restore_clone', templateName: plain, cpuMax: undefined, cpu: 2 },
  });
  // The browser grant never bursts the org's own sandbox template.
  await grant(null, 4);
  await inventory([`stateful-${tpl}`, `stateful-${tpl}-vcpu4`, plain, burst]);
  const r = await create(); const body = await r.json() as any;
  expect(r.status).toBe(201);
  const cmd = await command(body.id);
  expect([cmd.op, cmd.payload?.templateName, cmd.payload?.cpuMax]).toEqual(['sandbox.restore_clone', `stateful-${tpl}`, undefined]);
});

// A browser's cold boot (no capture at the asked size) asks for the browser grant's vCPUs, never the sandbox
// grant's; a browser restore's cold fallback carries them too.
dbTest('a browser\'s cold boot asks for the browser grant\'s vCPUs only', async () => {
  const plain = `stateful-${btpl}`;
  await inventory([plain]);
  const seen: Record<string, unknown> = {};
  for (const [label, sbxGrant, brGrant, ramMb] of [
    ['browser grant, cold (no capture at 4096 MB)', null, 4, 4096],
    ['sandbox grant only, cold', 4, null, 4096],
    ['browser grant, plain restore', null, 4, 2048],
    ['sandbox grant only, plain restore', 4, null, 2048],
  ] as const) {
    await grant(sbxGrant, brGrant);
    const r = await createBrowser(ramMb); const body = await r.json() as any;
    expect(r.status, `${label}: ${JSON.stringify(body)}`).toBe(201);
    const cmd = await command(body.id);
    seen[label] = { op: cmd.op, cpu: cmd.payload?.cpu, cpuMax: cmd.payload?.cpuMax, fallbackCpuMax: cmd.payload?.coldFallback?.cpuMax };
  }
  expect(seen).toEqual({
    'browser grant, cold (no capture at 4096 MB)': { op: 'sandbox.create', cpu: 2, cpuMax: 4, fallbackCpuMax: undefined },
    'sandbox grant only, cold': { op: 'sandbox.create', cpu: 2, cpuMax: undefined, fallbackCpuMax: undefined },
    'browser grant, plain restore': { op: 'sandbox.restore_clone', cpu: 2, cpuMax: undefined, fallbackCpuMax: 4 },
    'sandbox grant only, plain restore': { op: 'sandbox.restore_clone', cpu: 2, cpuMax: undefined, fallbackCpuMax: undefined },
  });
});

// The storm gate holds for browsers: a burst of browser creates past limits.sandbox_burst_storm_creates gets no
// burst vCPUs, exactly as sandbox creates do (browser creates come through this route and its storm count).
dbTest('a storm of browser creates gets no burst vCPUs past the storm size; a lone one after it does', async () => {
  const plain = `stateful-${btpl}`, burst = `stateful-${btpl}-vcpu4`;
  await grant(null, 4);
  await inventory([plain, burst]);
  await setConfig(K.SANDBOX_BURST_STORM_CREATES, 3, 'burst-test');
  __setStormWindowMsForTest(400);
  __resetCreateStormForTest();
  try {
    const rs = await Promise.all(Array.from({ length: 6 }, () => createBrowser()));
    const bodies = await Promise.all(rs.map((r) => r.json() as Promise<any>));
    rs.forEach((r, i) => expect(r.status, `${i}: ${JSON.stringify(bodies[i])}`).toBe(201));
    const cmds = await Promise.all(bodies.map((b) => command(b.id)));
    expect(cmds.every((c: any) => c.op === 'sandbox.restore_clone')).toBe(true);
    expect([cmds.filter((c: any) => c.payload?.cpuMax === 4).length, cmds.filter((c: any) => c.payload?.templateName === burst).length]).toEqual([2, 2]);
    await Bun.sleep(500);
    const lone = await createBrowser(); const lb = await lone.json() as any;
    expect(lone.status).toBe(201);
    expect((await command(lb.id)).payload?.cpuMax).toBe(4);
    await Bun.sleep(500);
    // The path browsers/service.ts takes: the in-process dispatcher (internalRequest) into this same route, with a
    // browser's service metadata. Its creates are counted in the org's storm like any other.
    __resetCreateStormForTest();
    const auth = { role: 'org', orgId: org, apiKeyId: 'key_burst', scopes: undefined } as any;
    const viaService = await Promise.all(Array.from({ length: 6 }, (_, i) => internalRequest<any>(auth, 'POST', '/',
      { template: BROWSER_NAME, cpu: 2, ram_mb: 2048, disk_gb: 10, wait: false }, undefined, { browser_id: `brw_bvcpu_${process.pid}_${i}` })));
    viaService.forEach((r, i) => expect(r.status, `service ${i}: ${JSON.stringify(r.body)}`).toBe(201));
    const sc = await Promise.all(viaService.map((r) => command(r.body.id)));
    expect(['service', sc.filter((c: any) => c.payload?.cpuMax === 4).length, sc.filter((c: any) => c.payload?.templateName === burst).length])
      .toEqual(['service', 2, 2]);
  } finally {
    __setStormWindowMsForTest(null);
    await setConfig(K.SANDBOX_BURST_STORM_CREATES, 1000, 'burst-test');
  }
});
