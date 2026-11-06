// CREATES RACING ON ONE IDEMPOTENCY-KEY, ON THE PATH PROD RUNS.
//
// sandboxes.idempotency.test.ts proves the responses over a stub, and says so:
// its races are raised by hand. This one races real creates on a real Postgres
// with prod's flags: the spawn lock skipped for an unlimited org, and the spawn
// writes collapsed. Both racers pass the lookups, so the loser blocks on the
// winner's uncommitted key row and then takes the 23505. With the writes
// collapsed, the enqueue is already pipelined behind that INSERT when it fails.
//
// Whichever way it lands, a key means one sandbox: one row, one command, one
// watermark, one key, every caller answered with the same id, and the capacity
// each loser reserved given back.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { flushAudit } from '../audit';
import { cfgBool, cfgJson, K, setConfig } from '../config';

const RACERS = 8;

let pg: ReturnType<typeof postgres> | null = null;
let TPL = '';
let HOST = '';
const orgs: string[] = [];
let prevOverrides: unknown = undefined;
let prevSkip = false;
let prevCollapse = false;
let prevIpRate: string | undefined;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: c.req.header('x-test-org'), apiKeyId: null, userId: 'u_idem_race', scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));

const create = (org: string, key: string) => app.request('/v1/sandboxes', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-test-org': org, 'idempotency-key': key },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false }),
});

async function unlimitedOrg(): Promise<string> {
  const org = await makeOrg(pg!);
  orgs.push(org);
  const cur = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...cur, [org]: { tier: 'enterprise', inflight: 1000 } }, 'test');
  return org;
}

const allocated = async () => {
  const [h] = await pg!`SELECT cpu_allocated, ram_allocated_mb FROM hosts WHERE id = ${HOST}`;
  return { cpu: Number(h!.cpu_allocated), ram: Number(h!.ram_allocated_mb) };
};

async function race(collapse: boolean) {
  await setConfig(K.COLLAPSE_SPAWN_TX, collapse, 'test');
  const org = await unlimitedOrg();
  const key = `race-${org}`;
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${HOST}`;
  const before = await allocated();
  const answers = await Promise.all(Array.from({ length: RACERS }, async () => {
    const res = await create(org, key);
    return { status: res.status, body: await res.json().catch(() => null) as any };
  }));
  await flushAudit();

  const statuses = answers.map((a) => a.status).sort();
  expect(statuses.every((s) => s < 300), `answers ${JSON.stringify(answers.map((a) => [a.status, a.body?.code]))}`).toBe(true);
  expect(new Set(answers.map((a) => a.body?.id)).size).toBe(1);

  const rows = await pg!`SELECT id, state FROM sandboxes WHERE org_id = ${org}` as unknown as Array<{ id: string; state: string }>;
  expect(rows.length).toBe(1);
  expect(rows[0]!.id).toBe(answers[0]!.body.id);
  const [c] = await pg!`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${rows[0]!.id} AND op = 'sandbox.create'`;
  expect(c!.n).toBe(1);
  const [w] = await pg!`SELECT count(*)::int AS n FROM sandbox_billing_watermark WHERE sandbox_id = ${rows[0]!.id}`;
  expect(w!.n).toBe(1);
  const [k] = await pg!`SELECT count(*)::int AS n, min(sandbox_id) AS sandbox FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  expect(k!.n).toBe(1);
  expect(k!.sandbox).toBe(rows[0]!.id);
  const [a] = await pg!`SELECT count(*)::int AS n FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  expect(a!.n).toBe(0);

  // Every racer reserved a box's worth before its transaction; only the winner keeps it.
  const after = await allocated();
  expect({ cpu: after.cpu - before.cpu, ram: after.ram - before.ram }).toEqual({ cpu: 1, ram: 512 });
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
                           proxy_reachable = true, last_heartbeat = now(),
                           metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, load1: 1, s3Configured: 'true',
                             diskUsage: { fsTotalBytes: 60_000_000_000_000, fsAvailBytes: 50_000_000_000_000 } })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = NULL, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
  prevOverrides = cfgJson<unknown>(K.ORG_OVERRIDES);
  prevSkip = cfgBool(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS);
  prevCollapse = cfgBool(K.COLLAPSE_SPAWN_TX);
  await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'test');
  prevIpRate = process.env.PT_SPAWN_RATE_PER_S;
  process.env.PT_SPAWN_RATE_PER_S = '0';
});

afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  if (prevIpRate === undefined) delete process.env.PT_SPAWN_RATE_PER_S; else process.env.PT_SPAWN_RATE_PER_S = prevIpRate;
  await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, prevSkip, 'test').catch(() => {});
  await setConfig(K.COLLAPSE_SPAWN_TX, prevCollapse, 'test').catch(() => {});
  if (prevOverrides !== undefined) await setConfig(K.ORG_OVERRIDES, prevOverrides ?? {}, 'test').catch(() => {});
  for (const o of orgs) {
    await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${o}`.catch(() => {});
    await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${o}`.catch(() => {});
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`.catch(() => {});
    await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`.catch(() => {});
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  for (const o of orgs) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
});

describe('creates racing on one Idempotency-Key', () => {
  dbTest('the spawn writes collapsed, as on prod: one sandbox, and the losers give their capacity back', () => race(true), 30_000);
  dbTest('the spawn writes in sequence: the same', () => race(false), 30_000);
});
