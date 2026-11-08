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

import { expect, beforeAll, afterAll, describe, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { flushAudit } from '../audit';
import * as scheduler from '../scheduler';
import { db } from '../db/client';
import { sandboxIdempotencyKeys as awaitedIdemTable, hosts as placedHostTable } from '../db/schema';
import { cfgBool, cfgJson, K, setConfig } from '../config';

const RACERS = 8;

let pg: ReturnType<typeof postgres> | null = null;
let TPL = '';
let HOST = '';
const orgs: string[] = [];
let prevOverrides: unknown = undefined;
let prevSkip = false;
let prevCollapse = false;
let prevReserve = false;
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
                           metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 5, mem_used_pct: 20, load1: 1, s3Configured: 'true',
                             diskUsage: { fsTotalBytes: 60_000_000_000_000, fsAvailBytes: 50_000_000_000_000 } })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = NULL, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
  prevOverrides = cfgJson<unknown>(K.ORG_OVERRIDES);
  prevSkip = cfgBool(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS);
  prevCollapse = cfgBool(K.COLLAPSE_SPAWN_TX);
  prevReserve = cfgBool(K.SPAWN_RESERVE_BEFORE_TX);
  await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'test');
  prevIpRate = process.env.PT_SPAWN_RATE_PER_S;
  process.env.PT_SPAWN_RATE_PER_S = '0';
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

dbTest('reserved placement wave sends host facts beside keyed lookup and consumes CID once', async () => {
  await setConfig(K.SPAWN_RESERVE_BEFORE_TX, true, 'test');
  const org = await unlimitedOrg(), key = `probe-${org}`;
  const original = scheduler.placeReserved;
  const entered = deferred<void>(), resume = deferred<void>();
  let calls = 0, lookups = 0, facts = 0;
  const probe = spyOn(scheduler, 'placeReserved').mockImplementation(async (...args) => {
    calls++; entered.resolve(); await resume.promise; return original(...args);
  });
  const transaction = db.transaction.bind(db);
  const wrap = spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => transaction(async (tx: any) => {
    const select = tx.select.bind(tx);
    tx.select = (...a: any[]) => {
      const query = select(...a), from = query.from.bind(query);
      query.from = (table: any) => {
        if (table === awaitedIdemTable) lookups++;
        if (table === placedHostTable && a[0]?.secretPolicyV) facts++;
        return from(table);
      };
      return query;
    };
    return fn(tx);
  }, ...rest)) as any);
  const request = create(org, key);
  try {
    await entered.promise;
    await Bun.sleep(20);
    expect(lookups).toBeGreaterThan(0);
    expect(facts).toBe(1);
    resume.resolve();
    const res = await request;
    expect(res.status, await res.clone().text()).toBe(201);
    expect(calls).toBe(1);
  } finally { resume.resolve(); await request; probe.mockRestore(); wrap.mockRestore(); await setConfig(K.SPAWN_RESERVE_BEFORE_TX, prevReserve, 'test'); }
});

dbTest('[create-timing] says which keyed creates took the reserved wave', async () => {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...a: any[]) => { lines.push(a.join(' ')); });
  const timingOf = async (org: string, key: string) => {
    lines.length = 0;
    const res = await create(org, key);
    expect(res.status, await res.clone().text()).toBe(201);
    return lines.find((l) => l.startsWith('[create-timing]')) ?? '';
  };
  try {
    await setConfig(K.SPAWN_RESERVE_BEFORE_TX, true, 'test');
    const on = await unlimitedOrg();
    expect(await timingOf(on, `wave-${on}`)).toContain('keyed_wave=');
    await setConfig(K.SPAWN_RESERVE_BEFORE_TX, false, 'test');
    const off = await unlimitedOrg();
    const line = await timingOf(off, `wave-${off}`);
    expect(line).toContain('[create-timing]');
    expect(line).not.toContain('keyed_wave=');
  } finally {
    log.mockRestore();
    await setConfig(K.SPAWN_RESERVE_BEFORE_TX, false, 'test');
  }
});

dbTest('placement failure rolls back rows and releases admission', async () => {
  await setConfig(K.SPAWN_RESERVE_BEFORE_TX, true, 'test');
  const org = await unlimitedOrg(), key = `probe-failure-${org}`;
  const probe = spyOn(scheduler, 'placeReserved').mockRejectedValue(new Error('probe unavailable'));
  try {
    const res = await create(org, key);
    expect(res.status).toBe(500);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await pg!`SELECT id FROM sandboxes WHERE org_id = ${org}`).toHaveLength(0);
    expect(await pg!`SELECT id FROM sandbox_spawn_admissions WHERE org_id = ${org}`).toHaveLength(0);
    expect(await pg!`SELECT key FROM sandbox_idempotency_keys WHERE org_id = ${org}`).toHaveLength(0);
  } finally { probe.mockRestore(); await setConfig(K.SPAWN_RESERVE_BEFORE_TX, prevReserve, 'test'); }
});

for (const failing of [false, true]) {
  dbTest(`transaction replay drains the CID probe and keeps replay, rejected=${failing}`, async () => {
    await setConfig(K.SPAWN_RESERVE_BEFORE_TX, true, 'test');
    const org = await unlimitedOrg(), key = `replay-probe-${org}`;
    const first = await create(org, key);
    expect(first.status).toBe(201);
    const id = (await first.json() as any).id;
    // A winner commits its key after the outer lookup, during our reserve.
    const [saved] = await pg!`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org} RETURNING *`;
    const reserve = scheduler.reserveHost;
    const hide = spyOn(scheduler, 'reserveHost').mockImplementation(async (...args) => {
      const result = await reserve(...args);
      await pg!`INSERT INTO sandbox_idempotency_keys ${pg!(saved!)}`;
      return result;
    });
    const entered = deferred<void>(), resume = deferred<void>();
    const original = scheduler.placeReserved;
    const probe = spyOn(scheduler, 'placeReserved').mockImplementation(async (...args) => {
      entered.resolve(); await resume.promise;
      if (failing) throw new Error('probe rejected after replay');
      return original(...args);
    });
    let done = false;
    const request = Promise.resolve(create(org, key)).then((r) => { done = true; return r; });
    try {
      await Promise.race([entered.promise, request.then(async (r) => { throw new Error('request ended before probe: ' + r.status + ' ' + await r.clone().text()); })]); await Bun.sleep(20);
      expect(done).toBe(false); resume.resolve();
      const res = await request;
      expect(res.status, await res.clone().text()).toBeLessThan(300);
      expect((await res.json() as any).id).toBe(id);
    } finally { resume.resolve(); await request; probe.mockRestore(); hide.mockRestore(); await setConfig(K.SPAWN_RESERVE_BEFORE_TX, prevReserve, 'test'); }
    expect(await pg!`SELECT id FROM sandboxes WHERE org_id = ${org}`).toHaveLength(1);
    expect(await pg!`SELECT id FROM sandbox_spawn_admissions WHERE org_id = ${org}`).toHaveLength(0);
  });
}

// Hold a real host SELECT's reply (not its execution), so the create must
// drain it even if the other branch has already refused or failed.
for (const failLookup of [false, true]) {
  dbTest(`host-facts reply is drained before completion, lookup failure=${failLookup}`, async () => {
    await setConfig(K.SPAWN_RESERVE_BEFORE_TX, true, 'test');
    const org = await unlimitedOrg(), key = `facts-drain-${org}`;
    const transaction = db.transaction.bind(db);
    const entered = deferred<void>(), resume = deferred<void>();
    let facts = 0;
    const wrap = spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => transaction(async (tx: any) => {
      const select = tx.select.bind(tx);
      tx.select = (...a: any[]) => {
        const query = select(...a), from = query.from.bind(query);
        query.from = (table: any) => {
          const result = from(table);
          const hostFacts = table === placedHostTable && a[0]?.secretPolicyV;
          if (hostFacts || (failLookup && table === awaitedIdemTable)) {
            const limit = result.limit.bind(result);
            result.limit = (...n: any[]) => {
              const q = limit(...n);
              if (hostFacts) {
                const then = q.then.bind(q);
                q.then = (ok: any, bad: any) => then(async (rows: any) => {
                  facts++; entered.resolve(); await resume.promise; return rows;
                }).then(ok, bad);
              } else {
                const prepare = q._prepare.bind(q);
                q._prepare = (...args: any[]) => ({ ...prepare(...args), customResultMapper: () => {
                  throw new Error('lookup refused before host facts reply');
                } });
              }
              return q;
            };
          }
          return result;
        };
        return query;
      };
      return fn(tx);
    }, ...rest)) as any);
    let done = false;
    const request = Promise.resolve(create(org, key)).then((r) => { done = true; return r; });
    try {
      await Promise.race([entered.promise, request.then(() => { throw new Error('host wave not reached'); })]);
      await Bun.sleep(20);
      expect(done).toBe(false);
      resume.resolve();
      const response = await request;
      expect(response.status, await response.clone().text()).toBe(failLookup ? 500 : 201);
      expect(facts).toBe(1);
      expect(await pg!`SELECT id FROM sandboxes WHERE org_id = ${org}`).toHaveLength(failLookup ? 0 : 1);
      expect(await pg!`SELECT id FROM sandbox_spawn_admissions WHERE org_id = ${org}`).toHaveLength(0);
    } finally { resume.resolve(); await request; wrap.mockRestore(); await setConfig(K.SPAWN_RESERVE_BEFORE_TX, prevReserve, 'test'); }
  });
}

afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  if (prevIpRate === undefined) delete process.env.PT_SPAWN_RATE_PER_S; else process.env.PT_SPAWN_RATE_PER_S = prevIpRate;
  await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, prevSkip, 'test').catch(() => {});
  await setConfig(K.COLLAPSE_SPAWN_TX, prevCollapse, 'test').catch(() => {});
  await setConfig(K.SPAWN_RESERVE_BEFORE_TX, prevReserve, 'test').catch(() => {});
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
