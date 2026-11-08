// THE PER-ORG IN-FLIGHT CAP HOLDS WHEN 40 CREATES ARRIVE AT ONCE.
//
// limits.org_max_inflight (or an org's `inflight` override) bounds how many of
// an org's sandboxes may be provisioning/starting at once. The create path used
// to enforce it by counting those rows inside the spawn transaction, which is
// only race-free under the per-org sbx-spawn advisory lock. With
// limits.spawn_skip_lock_unlimited_orgs on (prod), an unlimited-pool org skips
// that lock, every concurrent create counts before any of the others commits,
// and all of them pass: the giga load lane (L19, load.rate_limits) saw 40 of 40
// admitted against a cap of 20, 40 in flight at once.
//
// Real router, real Postgres, 40 concurrent POSTs from one org whose cap is 20:
//
//   flag ON  (lock skipped)  -> at most 20 admitted, the rest 429, never more
//                               than 20 in flight; no admission row left behind
//   flag ON + collapsed tx   -> the same on the pipelined-writes create path
//   flag OFF (lock taken)    -> the same, the path that was always correct
//   a crashed create         -> its admission row holds a slot only until it
//                               expires, and is then swept
//   a refused create         -> gives its slot back at once
//   boxes already in flight  -> count against the cap with the admissions
//
// Each burst prints its admission latency (p50/p99 over the 40 requests) so the
// cost of the gate can be compared across branches and flag settings.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { flushAudit } from '../audit';
import { cfgBool, cfgJson, K, setConfig } from '../config';

const N = Number(process.env.PT_INFLIGHT_TEST_N ?? 40);
const CAP = 20;
// Bursts per flag setting. 1 in CI; raise it to compare latency across branches
// (the first burst of a process also pays for opening the pool).
const REPS = Math.max(1, Number(process.env.PT_INFLIGHT_TEST_REPS ?? 1));

let pg: ReturnType<typeof postgres> | null = null;
let TPL = '';
const orgs: string[] = [];
const hostIds: string[] = [];
let prevOverrides: unknown = undefined;
let prevSkip = false;
let prevCollapse = false;
let prevIpRate: string | undefined;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: c.req.header('x-test-org'), apiKeyId: null, userId: 'u_inflight', scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));

const create = (org: string, body: Record<string, unknown> = {}) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-test-org': org },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, ...body }),
});

const inflightOf = async (org: string) => Number((await pg!`
  SELECT count(*)::int AS n FROM sandboxes
   WHERE org_id = ${org} AND deleted_at IS NULL AND state IN ('provisioning', 'starting')`)[0].n);

const admissionsOf = async (org: string) => {
  const r = await pg!`SELECT count(*)::int AS n FROM pg_tables WHERE tablename = 'sandbox_spawn_admissions'`;
  if (!r[0].n) return 0;
  return Number((await pg!`SELECT count(*)::int AS n FROM sandbox_spawn_admissions WHERE org_id = ${org}`)[0].n);
};

/** A fresh org whose pool is unlimited (enterprise) and whose in-flight cap is CAP. */
async function unlimitedOrg(): Promise<string> {
  const org = await makeOrg(pg!);
  orgs.push(org);
  const cur = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...cur, [org]: { tier: 'enterprise', inflight: CAP } }, 'test');
  return org;
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : NaN;
};

/** N creates at once from one org; the peak in-flight count is sampled from a separate connection. */
async function burst(org: string, label: string) {
  let done = false;
  let peak = 0;
  const sampler = (async () => {
    while (!done) {
      peak = Math.max(peak, await inflightOf(org));
      await Bun.sleep(2);
    }
  })();
  // A host whose heartbeat went stale is not placeable; keep a slow run from
  // turning into no-capacity refusals that have nothing to do with the cap.
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id IN ${pg!(hostIds)}`;
  const statuses: number[] = [];
  const lat: number[] = [];
  const latAdmitted: number[] = [];
  let spawnBusy = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: N }, async () => {
    const s = performance.now();
    const res = await create(org);
    const ms = performance.now() - s;
    const body = await res.text();
    statuses.push(res.status);
    lat.push(ms);
    if (res.status === 201) latAdmitted.push(ms);
    if (res.status === 503 && body.includes('spawn_busy')) spawnBusy++;
  }));
  const wallMs = performance.now() - t0;
  done = true;
  await sampler;
  peak = Math.max(peak, await inflightOf(org));
  const count = (st: number) => statuses.filter((x) => x === st).length;
  const out = {
    label, n: N, cap: CAP,
    admitted: count(201), refused429: count(429), shed503: count(503), spawnBusy503: spawnBusy,
    other: statuses.filter((x) => x !== 201 && x !== 429 && x !== 503).length,
    peakInflight: peak,
    p50ms: +pct(lat, 50).toFixed(1), p99ms: +pct(lat, 99).toFixed(1),
    admittedP50ms: +pct(latAdmitted, 50).toFixed(1), admittedP99ms: +pct(latAdmitted, 99).toFixed(1),
    wallMs: +wallMs.toFixed(1),
  };
  console.log(`[inflight-cap] ${JSON.stringify(out)}`);
  return out;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // Capacity for every burst in this file several times over, so a refusal can
  // only ever come from the in-flight gate.
  for (let i = 0; i < 2; i++) {
    const id = await makeHost(pg, { state: 'ready', region: 'fr-par' });
    hostIds.push(id);
    await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
                             proxy_reachable = true, last_heartbeat = now(),
                             metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 5, mem_used_pct: 20, load1: 1, s3Configured: 'true',
                               diskUsage: { fsTotalBytes: 60_000_000_000_000, fsAvailBytes: 50_000_000_000_000 } })}
             WHERE id = ${id}`;
  }
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = NULL, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
  prevOverrides = cfgJson<unknown>(K.ORG_OVERRIDES);
  prevSkip = cfgBool(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS);
  prevCollapse = cfgBool(K.COLLAPSE_SPAWN_TX);
  // The per-IP spawn bucket (5/s, burst 20) would refuse half of a 40-wide burst
  // from one test client before the gate under test is reached. The per-org
  // bucket (burst 100) is left on; every burst uses a fresh org.
  prevIpRate = process.env.PT_SPAWN_RATE_PER_S;
  process.env.PT_SPAWN_RATE_PER_S = '0';
});

afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  if (prevIpRate === undefined) delete process.env.PT_SPAWN_RATE_PER_S; else process.env.PT_SPAWN_RATE_PER_S = prevIpRate;
  await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, prevSkip, 'test').catch(() => {});
  if (prevOverrides !== undefined) await setConfig(K.ORG_OVERRIDES, prevOverrides ?? {}, 'test').catch(() => {});
  for (const o of orgs) {
    await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${o}`.catch(() => {});
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`.catch(() => {});
    await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`.catch(() => {});
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  for (const id of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`.catch(() => {});
    await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  }
  for (const o of orgs) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
}, 60_000);

describe('per-org in-flight cap under a concurrent burst', () => {
  dbTest(`flag ON (spawn lock skipped): ${N} concurrent creates against cap ${CAP} admit at most ${CAP}`, async () => {
    await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'test');
    const runs: Array<{ org: string; r: Awaited<ReturnType<typeof burst>> }> = [];
    for (let i = 0; i < REPS; i++) {
      const org = await unlimitedOrg();
      runs.push({ org, r: await burst(org, 'skip-lock') });
    }
    for (const { org, r } of runs) {
      expect(r.other).toBe(0);
      expect(r.admitted).toBeLessThanOrEqual(CAP);
      expect(r.peakInflight).toBeLessThanOrEqual(CAP);
      expect(await inflightOf(org)).toBeLessThanOrEqual(CAP);
      // Nothing shed and plenty of capacity: the cap is reached exactly, not
      // undershot, and every refusal is the in-flight 429.
      if (r.shed503 === 0) {
        expect(r.admitted).toBe(Math.min(N, CAP));
        expect(r.refused429).toBe(N - Math.min(N, CAP));
      }
      // Every admission was consumed by its sandbox row or given back.
      expect(await admissionsOf(org)).toBe(0);
    }
  }, 120_000);

  dbTest(`flag ON with the collapsed spawn tx: the admission rides the pipelined writes and still holds at ${CAP}`, async () => {
    await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'test');
    await setConfig(K.COLLAPSE_SPAWN_TX, true, 'test');
    try {
      const org = await unlimitedOrg();
      const r = await burst(org, 'skip-lock+collapse');
      expect(r.other).toBe(0);
      expect(r.admitted).toBeLessThanOrEqual(CAP);
      expect(r.peakInflight).toBeLessThanOrEqual(CAP);
      if (r.shed503 === 0) expect(r.admitted).toBe(Math.min(N, CAP));
      expect(await admissionsOf(org)).toBe(0);
    } finally {
      await setConfig(K.COLLAPSE_SPAWN_TX, prevCollapse, 'test');
    }
  }, 120_000);

  dbTest(`flag OFF (spawn lock taken): ${N} concurrent creates against cap ${CAP} admit at most ${CAP}`, async () => {
    await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, false, 'test');
    const runs: Array<Awaited<ReturnType<typeof burst>>> = [];
    for (let i = 0; i < REPS; i++) runs.push(await burst(await unlimitedOrg(), 'lock'));
    for (const r of runs) {
      expect(r.other).toBe(0);
      expect(r.admitted).toBeLessThanOrEqual(CAP);
      expect(r.peakInflight).toBeLessThanOrEqual(CAP);
      if (r.shed503 === 0) expect(r.admitted).toBe(Math.min(N, CAP));
    }
  }, 120_000);
});

describe('in-flight admissions never leak a slot', () => {
  dbTest('a create that died after admission holds its slot until it expires, then the slot is swept', async () => {
    await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'test');
    const org = await unlimitedOrg();
    // CAP creates that were admitted and then lost their control plane: nothing
    // will ever consume or release these rows.
    for (let i = 0; i < CAP; i++) {
      await pg!`INSERT INTO sandbox_spawn_admissions (id, org_id, expires_at)
                VALUES (${`spa_crashed_${process.pid}_${i}`}, ${org}, now() + interval '60 seconds')`;
    }
    const held = await create(org);
    expect(held.status, await held.clone().text()).toBe(429);
    expect((await held.json() as any).inflight).toBe(CAP);

    // Their time is up: they stop counting, and the next admission sweeps them.
    await pg!`UPDATE sandbox_spawn_admissions SET expires_at = now() - interval '1 second' WHERE org_id = ${org}`;
    const freed = await create(org);
    expect(freed.status, await freed.clone().text()).toBe(201);
    expect(await admissionsOf(org)).toBe(0);
    expect(await inflightOf(org)).toBe(1);
  });

  dbTest('a create refused after admission gives its slot back at once', async () => {
    await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'test');
    const org = await unlimitedOrg();
    const name = `dup-${process.pid}`;
    const first = await create(org, { name });
    expect(first.status, await first.clone().text()).toBe(201);
    // Refused inside the create transaction, after the admission was taken.
    for (let i = 0; i < CAP + 5; i++) {
      const again = await create(org, { name });
      expect(again.status, await again.clone().text()).toBe(409);
    }
    expect(await admissionsOf(org)).toBe(0);
    // Every refused attempt gave its slot back, so the org still has CAP - 1.
    for (let i = 0; i < CAP - 1; i++) {
      const res = await create(org);
      expect(res.status, await res.clone().text()).toBe(201);
    }
    const over = await create(org);
    expect(over.status).toBe(429);
    expect(await inflightOf(org)).toBe(CAP);
    expect(await admissionsOf(org)).toBe(0);
  });

  dbTest('the cap counts sandboxes already in flight, not only admissions', async () => {
    await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'test');
    const org = await unlimitedOrg();
    for (let i = 0; i < CAP - 2; i++) expect((await create(org)).status).toBe(201);
    // Two of them move on (host reported running): two slots open, no more.
    await pg!`UPDATE sandboxes SET state = 'running'
               WHERE id IN (SELECT id FROM sandboxes WHERE org_id = ${org} LIMIT 2)`;
    const r = await Promise.all(Array.from({ length: 10 }, () => create(org)));
    expect(r.filter((x) => x.status === 201).length).toBe(4);
    expect(r.filter((x) => x.status === 429).length).toBe(6);
    expect(await inflightOf(org)).toBe(CAP);
  });
});
