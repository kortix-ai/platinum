// The org setting spawnFewerRoundTrips (flags.spawn_fewer_round_trips, off by
// default) on the real create, clone and fork routes against a real Postgres:
// the round trips it removes are gone, and what a caller or a host sees is what
// it sees without the setting (op, payload, rows, answer, refusals).
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { db } from '../db/client';
import { hosts } from '../db/schema';
import { K, setConfig } from '../config';
import * as scheduler from '../scheduler';
import * as orgPool from '../orgPool';
import * as gateCache from '../creditGateCache';
import { CREDIT_GATE_CACHE_MS } from '../creditGateCache';
import * as residency from '../templateResidency';
import { invalidateOrgSuspension } from '../orgSuspension';
import { lookupTemplate, lookupTemplateAhead } from '../templateLookup';
import { notifyCommand } from '../sandboxEvents';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';

const pg = intPg();
const dialect = new PgDialect();
const sqlText = (q: any): string => { try { return dialect.sqlToQuery(q).sql; } catch { return ''; } };
let org = '', host = '', coldTpl = '', warmTpl = '', seq = 0;
const coldName = `frt-cold-${process.pid}`;
// seedBaker's static warm pool for a platform template of this name and shape.
const WARM = { name: 'kortix-computer', cpu: 4, ram_mb: 8192, disk_gb: 16, snap: 'warm-kortix-16g' };
const keys = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED, K.ONDEMAND_RESTORE];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_frt', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const POOL = { maxTotalCpu: 100000, maxTotalRamMb: 100000000, maxTotalDiskGb: 10000000 };
async function setting(on: boolean, pool: Partial<typeof POOL> = {}) {
  const base = saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...base, [org]: { tier: 'enterprise', inflight: 1000, ...POOL, ...pool, spawnFewerRoundTrips: on } }, 'frt-test');
}
const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const createWarm = (extra: Record<string, unknown> = {}) => post('/v1/sandboxes', { template: WARM.name, cpu: WARM.cpu, ram_mb: WARM.ram_mb, disk_gb: WARM.disk_gb, wait: false, ...extra });
const createCold = (extra: Record<string, unknown> = {}) => post('/v1/sandboxes', { template: coldName, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, ...extra });
const command = async (sbx: string) => (await pg`SELECT op, payload, status, visibility_timeout_s, max_attempts FROM host_commands WHERE sandbox_id = ${sbx}`)[0];
const allocated = async () => (await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`)[0].cpu as number;
/** A command's payload without what differs per sandbox (its id and cid). */
const shape = (p: any) => { const { sandboxId: _s, vsockCid: _v, ...rest } = p ?? {}; const fb = rest.coldFallback ? { ...rest.coldFallback, vsockCid: undefined } : undefined; return fb ? { ...rest, coldFallback: fb } : rest; };

/** Counts the in-transaction host-facts read (placedReads) and the post-COMMIT region read. */
function observe() {
  let facts = 0, regionReads = 0;
  const real = db.transaction.bind(db);
  const tx = spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => real(async (t: any) => {
    const select = t.select.bind(t);
    t.select = (projection: any) => {
      const q = select(projection), from = q.from.bind(q);
      q.from = (table: any) => { if (table === hosts && projection?.secretPolicyV) facts++; return from(table); };
      return q;
    };
    return fn(t);
  }, ...rest)) as any);
  const realExec = db.execute.bind(db);
  const exec = spyOn(db, 'execute').mockImplementation(((q: any) => {
    if (sqlText(q).includes('SELECT region FROM hosts WHERE id =')) regionReads++;
    return realExec(q);
  }) as any);
  const probe = spyOn(scheduler, 'placeReserved');
  return {
    facts: () => facts, regionReads: () => regionReads, probes: () => probe.mock.calls.length,
    restore: () => { tx.mockRestore(); exec.mockRestore(); probe.mockRestore(); },
  };
}

async function source(opts: { snapshot?: boolean; metadata?: Record<string, unknown> } = {}) {
  const id = `sbx_frtsrc_${process.pid}_${++seq}`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, vsock_cid, region, metadata, created_at, runtime)
           VALUES (${id}, ${org}, ${coldTpl}, ${host}, 'running', 1, 512, 2, ${800_000 + seq}, 'fr-par', ${pg.json((opts.metadata ?? {}) as any)}, now(), 'microvm')`;
  await pg`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at) VALUES (${id}, now(), now(), now())`;
  if (opts.snapshot) await pg`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes)
           VALUES (${`snap_frt_${process.pid}_${seq}`}, ${id}, 'local://x', 'unsigned-v1', 1, 1)`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${org}, ${1_000_000_000_000}, now())`;
  host = `host_frt_${process.pid}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           VALUES (${host}, 'fr-par', 'tz', '203.0.113.96', 'ready', 100000, 100000000, 10000000, now(), now())`;
  await pg`UPDATE hosts SET proxy_reachable = true, metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, netPolicyV: 3,
    snapshotTemplates: [{ name: WARM.snap }] })} WHERE id = ${host}`;
  coldTpl = `tpl_frt_cold_${process.pid}`; warmTpl = `tpl_frt_warm_${process.pid}`;
  for (const [id, name, orgId, cpu, ram, disk] of [[coldTpl, coldName, org, 1, 512, 2], [warmTpl, WARM.name, null, WARM.cpu, WARM.ram_mb, WARM.disk_gb]] as const) {
    await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, org_id, manifest_s3_key, created_at)
             VALUES (${id}, ${name}, 'v1', '/x/vmlinux', ${`/x/${id}/rootfs.ext4`}, ${cpu}, ${ram}, ${disk}, 'ready', ${orgId}, ${`templates/${id}/manifest.json`}, now())`;
  }
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  await setting(false);
  for (const key of keys.filter((k) => k !== K.ORG_OVERRIDES)) await setConfig(key, true, 'frt-test');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg.begin(async (t: any) => {
    await t`SET LOCAL session_replication_role = replica`;
    for (const tbl of ['host_commands', 'sandbox_billing_watermark', 'snapshots', 'sandbox_idempotency_keys']) {
      await t`DELETE FROM ${t(tbl)} WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    }
    await t`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
    await t`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await t`DELETE FROM templates WHERE id IN (${coldTpl}, ${warmTpl})`;
    await t`DELETE FROM hosts WHERE id = ${host}`;
    await t`DELETE FROM credit_accounts WHERE org_id = ${org}`;
  });
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'frt-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

dbTest('restore create: no in-transaction host read, no cid probe, no region read after COMMIT; the same op, payload, row and answer', async () => {
  const runs: Record<string, any> = {};
  for (const on of [false, true]) {
    await setting(on);
    const seen = observe();
    try {
      const r = await createWarm(); const body = await r.json() as any;
      expect(r.status, JSON.stringify(body)).toBe(201);
      const [row] = await pg`SELECT region, placed_pool, host_id FROM sandboxes WHERE id = ${body.id}`;
      runs[String(on)] = { body, row, cmd: await command(body.id), facts: seen.facts(), probes: seen.probes(), regionReads: seen.regionReads() };
    } finally { seen.restore(); }
  }
  const off = runs.false, on = runs.true;
  // Without the setting: the read wave this removes, and the read after COMMIT.
  expect({ facts: off.facts, probes: off.probes, regionReads: off.regionReads }).toEqual({ facts: 1, probes: 1, regionReads: 1 });
  expect({ facts: on.facts, probes: on.probes, regionReads: on.regionReads }).toEqual({ facts: 0, probes: 0, regionReads: 0 });
  expect(on.cmd.op).toBe('sandbox.restore_clone');
  expect({ op: on.cmd.op, payload: shape(on.cmd.payload), status: on.cmd.status, v: on.cmd.visibility_timeout_s, m: on.cmd.max_attempts })
    .toEqual({ op: off.cmd.op, payload: shape(off.cmd.payload), status: off.cmd.status, v: off.cmd.visibility_timeout_s, m: off.cmd.max_attempts });
  expect({ ...on.row }).toEqual({ ...off.row });
  const answer = (b: any) => { const { id: _i, ...rest } = b; return rest; };
  expect(answer(on.body)).toEqual(answer(off.body));
  expect(on.body.via).toBe('restore');
});

dbTest('the reservation\'s facts decide the restore: a host without the snapshot gets a cold create', async () => {
  await setting(true);
  await pg`UPDATE hosts SET metadata = metadata || '{"snapshotTemplates": []}'::jsonb WHERE id = ${host}`;
  try {
    const r = await createWarm(); const body = await r.json() as any;
    expect(r.status, JSON.stringify(body)).toBe(201);
    expect((await command(body.id)).op).toBe('sandbox.create');
    expect(body.via).toBe('cold-boot');
  } finally {
    await pg`UPDATE hosts SET metadata = metadata || ${pg.json({ snapshotTemplates: [{ name: WARM.snap }] })}::jsonb WHERE id = ${host}`;
  }
});

dbTest('a duplicate name: 409 name_taken, the reservation given back, nothing left behind', async () => {
  await setting(true);
  const n = `frt-name-${process.pid}-${++seq}`;
  const before = await allocated();
  const first = await createWarm({ name: n }); expect(first.status).toBe(201);
  const afterOne = await allocated();
  const second = await createWarm({ name: n });
  expect(second.status).toBe(409);
  expect(await second.json()).toMatchObject({ code: 'name_taken', name: n });
  expect(afterOne - before).toBe(WARM.cpu);
  expect(await allocated()).toBe(afterOne);
  const [c] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org} AND name = ${n}`;
  expect(c.n).toBe(1);
  const [a] = await pg`SELECT count(*)::int AS n FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  expect(a.n).toBe(0);
});

dbTest('the credit gate: without the setting a zero balance refuses at once; with it, an admit is reused for at most CREDIT_GATE_CACHE_MS', async () => {
  const balance = (micros: number) => pg`UPDATE credit_accounts SET balance_micros = ${micros} WHERE org_id = ${org}`;
  try {
    await setting(false);
    expect((await createCold()).status).toBe(201);
    await balance(0);
    expect((await createCold()).status).toBe(402);
    await balance(1_000_000_000_000);
    await setting(true);
    expect((await createCold()).status).toBe(201);  // a fresh admit
    await balance(0);
    expect((await createCold()).status).toBe(201);  // the admit, reused
    await Bun.sleep(CREDIT_GATE_CACHE_MS + 100);
    const late = await createCold();
    expect(late.status).toBe(402);                  // the bound: refused once it is CREDIT_GATE_CACHE_MS old
    expect(await late.json()).toMatchObject({ code: 'insufficient_credits' });
  } finally { await balance(1_000_000_000_000); }
});

dbTest('template refresh-ahead (the route passes the setting): past half its TTL a hit refreshes in the background; never served past the TTL', async () => {
  const auth = { role: 'org', orgId: org, apiKeyId: null } as any;
  const realNow = Date.now.bind(Date);
  for (const on of [false, true]) {
    const id = `tpl_frt_ra_${process.pid}_${on}`, name = `frt-ra-${process.pid}-${on}`;
    await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, org_id, created_at)
             VALUES (${id}, ${name}, 'v1', '/x/vmlinux', '/x/old.ext4', 1, 512, 2, 'ready', ${org}, now())`;
    const t0 = realNow();
    const clock = spyOn(Date, 'now').mockImplementation(() => t0);
    try {
      expect((await (on ? lookupTemplateAhead(name, auth, true) : lookupTemplate(name, auth))).rootfsPath).toBe('/x/old.ext4');
      await pg`UPDATE templates SET rootfs_path = '/x/new.ext4' WHERE id = ${id}`;
      clock.mockImplementation(() => t0 + 3_000);
      expect((await (on ? lookupTemplateAhead(name, auth, true) : lookupTemplate(name, auth))).rootfsPath).toBe('/x/old.ext4'); // a hit returns its row
      await Bun.sleep(150);                                                       // the background read, if any
      clock.mockImplementation(() => t0 + 3_001);
      expect((await (on ? lookupTemplateAhead(name, auth, true) : lookupTemplate(name, auth))).rootfsPath).toBe(on ? '/x/new.ext4' : '/x/old.ext4');
      clock.mockImplementation(() => t0 + 5_001);                                  // off: expired, read in line
      if (!on) expect((await (on ? lookupTemplateAhead(name, auth, true) : lookupTemplate(name, auth))).rootfsPath).toBe('/x/new.ext4');
    } finally { clock.mockRestore(); await pg`DELETE FROM templates WHERE id = ${id}`; }
  }
});

dbTest('clone: the same rows and the same host command (inherited egress replayed) as without the setting', async () => {
  const runs: Record<string, any> = {};
  for (const on of [false, true]) {
    await setting(on);
    const src = await source({ snapshot: true, metadata: { egress: { mode: 'deny', cidrs: ['10.0.0.0/8'] } } });
    const r = await post(`/v1/sandboxes/${src}/clone`, {}); const body = await r.json() as any;
    expect(r.status, JSON.stringify(body)).toBe(201);
    const [row] = await pg`SELECT state, region, host_id, cpu, ram_mb, disk_gb, parent_id, metadata, vsock_cid FROM sandboxes WHERE id = ${body.id}`;
    const [w] = await pg`SELECT count(*)::int AS n FROM sandbox_billing_watermark WHERE sandbox_id = ${body.id}`;
    runs[String(on)] = { src, body, row, cmd: await command(body.id), watermark: w.n };
  }
  const off = runs.false, on = runs.true;
  expect(on.cmd.payload.egress).toBeDefined(); // the replay produced a policy, so the comparison covers it
  const cmd = (r: any) => ({ op: r.cmd.op, payload: { ...shape(r.cmd.payload), sourceSandboxId: undefined, snapshotId: undefined, egress: { ...r.cmd.payload.egress, sandboxId: undefined } },
    status: r.cmd.status, v: r.cmd.visibility_timeout_s, m: r.cmd.max_attempts });
  expect(cmd(on)).toEqual(cmd(off));
  const row = (r: any) => ({ ...r.row, vsock_cid: typeof r.row.vsock_cid, metadata: { ...r.row.metadata, clonedFrom: undefined, snapshotId: undefined } });
  expect(row(on)).toEqual(row(off));
  expect([on.watermark, off.watermark]).toEqual([1, 1]);
  expect(Object.keys(on.body).sort()).toEqual(Object.keys(off.body).sort());
});

dbTest('clone: a pool that filled after the early read is refused under the spawn lock, the capacity given back', async () => {
  await setting(true, { maxTotalCpu: 1 }); // the org already holds more than 1 vCPU
  const src = await source({ snapshot: true });
  const early = spyOn(orgPool, 'orgPoolUsage').mockImplementation(async () => ({ cpu: 0, ramMb: 0, diskGb: 0 }));
  try {
    const before = await allocated();
    const r = await post(`/v1/sandboxes/${src}/clone`, {});
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ code: 'pool_exceeded' });
    expect(early).toHaveBeenCalled();         // the early read admitted it
    expect(await allocated()).toBe(before);
    const [c] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE metadata->>'clonedFrom' = ${src}`;
    expect(c.n).toBe(0);
  } finally { early.mockRestore(); await setting(true); }
});

dbTest('fork: the same rows and host command as without the setting', async () => {
  let loop = true;
  const standIn = (async () => {
    while (loop) {
      const done = await pg`UPDATE host_commands SET status = 'done', finished_at = now(), picked_at = now(),
          result = ${pg.json({ path: 'local://frt', sizeBytes: 1, tookMs: 1 })}
        WHERE host_id = ${host} AND op = 'sandbox.snapshot' AND status = 'pending' RETURNING id`;
      for (const d of done) notifyCommand(d.id);
      await Bun.sleep(5);
    }
  })();
  try {
    const runs: Record<string, any> = {};
    for (const on of [false, true]) {
      await setting(on);
      const src = await source();
      const r = await post(`/v1/sandboxes/${src}/fork`, {}); const body = await r.json() as any;
      expect(r.status, JSON.stringify(body)).toBe(201);
      const [row] = await pg`SELECT state, region, host_id, cpu, forked_from_id IS NOT NULL AS forked, metadata FROM sandboxes WHERE id = ${body.id}`;
      runs[String(on)] = { row, cmd: await command(body.id) };
    }
    const cmd = (r: any) => ({ op: r.cmd.op, payload: { ...shape(r.cmd.payload), sourceSandboxId: undefined, snapshotId: undefined }, v: r.cmd.visibility_timeout_s });
    expect(cmd(runs.true)).toEqual(cmd(runs.false));
    const row = (r: any) => ({ ...r.row, metadata: Object.keys(r.row.metadata).sort() });
    expect(row(runs.true)).toEqual(row(runs.false));
  } finally { loop = false; await standIn; }
});

dbTest('a suspension written elsewhere refuses within CREDIT_GATE_CACHE_MS of the cached admit\'s query (postpaid org); one this process writes refuses at once', async () => {
  await setting(true);
  await pg`UPDATE bauth_organization SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"postpaid": "true"}'::jsonb WHERE id = ${org}`;
  const suspend = () => pg`INSERT INTO org_suspensions (org_id, reason, suspended_by, expires_at) VALUES (${org}, 'frt test', 'frt', now() + interval '1 hour')
    ON CONFLICT (org_id) DO UPDATE SET expires_at = excluded.expires_at`;
  const lift = () => pg`DELETE FROM org_suspensions WHERE org_id = ${org}`;
  try {
    // Another control plane suspends: only the bound protects this one.
    gateCache.forgetCreditGate(org);
    const t0 = performance.now();
    expect((await createCold()).status).toBe(201);  // the admit, its query sent after t0
    await suspend();
    let refusedAt = -1, admitted = 0;
    while (performance.now() - t0 < CREDIT_GATE_CACHE_MS + 1_000) {
      const r = await createCold();
      if (r.status === 201) { admitted++; await Bun.sleep(100); continue; }
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ code: 'organization_suspended' });
      refusedAt = performance.now() - t0;
      break;
    }
    expect(refusedAt).toBeGreaterThan(0);
    expect(refusedAt).toBeLessThanOrEqual(CREDIT_GATE_CACHE_MS + 150);
    await lift(); invalidateOrgSuspension(org);
    // This process suspends (invalidateOrgSuspension, as admin.ts and abuseResponse.ts do): refused at once.
    expect((await createCold()).status).toBe(201);
    expect((await createCold()).status).toBe(201);  // served from the admit
    await suspend(); invalidateOrgSuspension(org);
    expect((await createCold()).status).toBe(403);
  } finally {
    await lift(); invalidateOrgSuspension(org);
    await pg`UPDATE bauth_organization SET metadata = metadata - 'postpaid' WHERE id = ${org}`;
  }
});

dbTest('p_credit never reuses an early cached answer past CREDIT_GATE_CACHE_MS of its query, however recent the request', async () => {
  await setting(true);
  const balance = (micros: number) => pg`UPDATE credit_accounts SET balance_micros = ${micros} WHERE org_id = ${org}`;
  const real = residency.residencyFor;
  try {
    gateCache.forgetCreditGate(org);
    expect((await createCold()).status).toBe(201);  // the admit's query: t0
    await Bun.sleep(700);                            // young: the next create's early answer is this admit
    await balance(0);
    // The create takes 1.5 s between its early answer and p_credit (an inline
    // build or a slow residency read does): the admit is ~2.2 s old by then.
    const slow = spyOn(residency, 'residencyFor').mockImplementation(async (...a: any[]) => { await Bun.sleep(1_500); return (real as any)(...a); });
    try {
      const r = await createCold();
      expect(r.status).toBe(402);
      expect(await r.json()).toMatchObject({ code: 'insufficient_credits' });
    } finally { slow.mockRestore(); }
  } finally { await balance(1_000_000_000_000); }
});

dbTest('clone of a missing or foreign sandbox, and a memory fork: none of the read-ahead queries go out', async () => {
  await setting(true);
  const credit = spyOn(gateCache, 'creditGateCached');
  try {
    const missing = await post(`/v1/sandboxes/sbx_frt_missing_${process.pid}/clone`, {});
    expect(missing.status).toBe(404);
    const otherOrg = await makeOrg(pg);
    const foreign = `sbx_frt_foreign_${process.pid}`;
    await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
             VALUES (${foreign}, ${otherOrg}, ${coldTpl}, ${host}, 'running', 1, 512, 2, now(), 'microvm')`;
    try {
      expect((await post(`/v1/sandboxes/${foreign}/clone`, {})).status).toBe(404);
      expect((await post(`/v1/sandboxes/${foreign}/fork`, {})).status).toBe(404);
    } finally {
      await pg`DELETE FROM sandboxes WHERE id = ${foreign}`;
      await cleanupOrg(pg, otherOrg);
    }
    const src = await source();
    await post(`/v1/sandboxes/${src}/fork`, { memory: true }); // its own path, whatever it answers
    expect(credit).not.toHaveBeenCalled();
  } finally { credit.mockRestore(); }
});
