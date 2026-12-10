// Round trips a create no longer sends, on the real create route against a real
// Postgres: each test counts the statements (or the sequential round trips) of
// the path it covers, and checks the answer is the one it was before.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { countStatements } from '../test/statementCounter';
import { roundTrips } from '../test/roundTrips';
import { db } from '../db/client';
import { regionSupply, resetRegionSupplyCache } from '../orgPool';
import { K, setConfig } from '../config';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';

const pg = intPg();
let org = '', host = '', seq = 0;
const tpls: string[] = [];
const keys = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_ctc', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const POOL = { maxTotalCpu: 100000, maxTotalRamMb: 100000000, maxTotalDiskGb: 10000000 };
async function setting(on: boolean) {
  const base = saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...base, [org]: { tier: 'enterprise', inflight: 1000, ...POOL, spawnFewerRoundTrips: on } }, 'ctc-test');
}
const post = (body: unknown) => app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const create = async (body: Record<string, unknown>) => {
  const r = await post({ cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, ...body });
  const json = await r.json() as any;
  return { status: r.status, body: json };
};
/** A ready template of this org, booted cold from its manifest. */
async function template(name = `ctc-${process.pid}-${++seq}`): Promise<{ id: string; name: string }> {
  const id = `tpl_ctc_${process.pid}_${++seq}`;
  await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, org_id, manifest_s3_key, created_at)
           VALUES (${id}, ${name}, 'v1', '/x/vmlinux', ${`/x/${id}/rootfs.ext4`}, 1, 512, 2, 'ready', ${org}, ${`templates/${id}/manifest.json`}, now())`;
  tpls.push(id);
  return { id, name };
}
/** Lets the create's fire-and-forget statements leave before the count closes. */
const settle = () => Bun.sleep(150);

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${org}, ${1_000_000_000_000}, now())`;
  host = `host_ctc_${process.pid}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           VALUES (${host}, 'fr-par', 'tz', '203.0.113.95', 'ready', 100000, 100000000, 10000000, now(), now())`;
  await pg`UPDATE hosts SET proxy_reachable = true, metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, netPolicyV: 3 })} WHERE id = ${host}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  await setting(false);
  for (const key of keys.filter((k) => k !== K.ORG_OVERRIDES)) await setConfig(key, true, 'ctc-test');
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
    await t`DELETE FROM templates WHERE id = ANY(${tpls}) OR org_id = ${org}`;
    await t`DELETE FROM hosts WHERE id = ${host}`;
    await t`DELETE FROM credit_accounts WHERE org_id = ${org}`;
  });
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'ctc-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

// ── 1. the template's last_used_at bump ──────────────────────────────────────
const isUseBump = (q: string) => /^update "templates" set "last_used_at"/i.test(q);

dbTest('last_used_at: one bump per template per 2 minutes from this process, not one per create', async () => {
  const tpl = await template();
  const counted = await countStatements(async () => {
    const out = [await create({ template: tpl.name }), await create({ template: tpl.name }), await create({ template: tpl.name })];
    await settle();
    return out;
  });
  for (const r of counted.out) expect(r.status, JSON.stringify(r.body)).toBe(201);
  // Before: three UPDATEs, the second and third a no-op in SQL (the stamp was under 2 minutes old).
  expect(counted.all.filter(isUseBump)).toHaveLength(1);
  // The one that went out wrote the stamp.
  const [row] = await pg`SELECT last_used_at FROM templates WHERE id = ${tpl.id}`;
  expect(row.last_used_at).not.toBeNull();
  // Another template is its own entry: its first create bumps it.
  const other = await template();
  const second = await countStatements(async () => { const r = await create({ template: other.name }); await settle(); return r; });
  expect(second.out.status).toBe(201);
  expect(second.all.filter(isUseBump)).toHaveLength(1);
});

// ── 2. the region supply read ────────────────────────────────────────────────
const isSupplyRead = (q: string) => q.includes("COALESCE(pool, 'general') AS pool, cpu_total");

dbTest('region supply: under steady traffic no create waits for its read (it is refreshed in the background)', async () => {
  const tpl = await template();
  const real = Date.now.bind(Date);
  let offset = 0;
  const clock = spyOn(Date, 'now').mockImplementation(() => real() + offset);
  // Creates 12-20 s apart on this control plane: every other cache of the route (template 5 s, credit 2 s, ...)
  // is in the same state at each of them, so only the supply read can make one longer than another.
  const at = async (advanceMs: number) => {
    offset += advanceMs;
    await pg`UPDATE hosts SET last_heartbeat = ${new Date(Date.now())} WHERE id = ${host}`;
    const t = await roundTrips(() => create({ template: tpl.name }));
    expect(t.result.status, JSON.stringify(t.result.body)).toBe(201);
    await settle();
    return { rt: t.rt, supplyReads: t.stmts.filter((s) => isSupplyRead(s.sql)).length };
  };
  try {
    await create({ template: tpl.name });
    resetRegionSupplyCache();
    await regionSupply(db);                 // read at t=0
    const t20 = await at(20_000);           // 20 s old: answered as it is, read again behind the create
    const t32 = await at(12_000);           // 12 s after that read (32 s after the first: expired before)
    const t44 = await at(12_000);           // 24 s old: answered, read again behind the create
    console.log(`[ctc] create rt: t20=${t20.rt} t32=${t32.rt} t44=${t44.rt}; supply reads t20=${t20.supplyReads} t32=${t32.supplyReads} t44=${t44.supplyReads}`);
    // Before: t32 found its entry expired and read the supply in line, one round trip more than t44.
    expect(t32.supplyReads).toBe(0);
    expect(t32.rt).toBe(t44.rt);
    // The background reads do not lengthen the creates that sent them.
    expect(t20.supplyReads).toBe(1);
    expect(t20.rt).toBe(t44.rt);
  } finally {
    clock.mockRestore();
    await pg`UPDATE hosts SET last_heartbeat = now() WHERE id = ${host}`;
  }
});
