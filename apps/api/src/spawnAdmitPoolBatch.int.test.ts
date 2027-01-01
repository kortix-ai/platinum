// sandbox_spawn_admit_pool_batch (drizzle 0284, flags.create_admit_setwise) answers what the same items'
// sandbox_spawn_admit_pool statements answer one after the other: a property test on a real Postgres.
//
// Each trial builds a random org (sandboxes in every state, deleted ones, warm-pool rows, burst RAM rows, live
// and expired admissions, another org's rows beside them) and a random sequence of admissions whose caps and
// pools put refusals of every kind mid-batch. The sequence runs both ways, each in a transaction that is rolled
// back: the sequential statements as an admission batch transaction sends them, and the one set-wise statement.
// Every item's answer and the admission rows left behind must be the same.
import { afterAll, beforeAll, expect } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { setwiseAdmitStatement } from './spawnInflightGate';

const pg = intPg();
let org = '', other = '', tpl = '';

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  other = await makeOrg(pg);
  tpl = await makeTemplate(pg, { state: 'ready', hostId: null });
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const o of [org, other]) {
    await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${o}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg.end();
});

/** A seeded PRNG (mulberry32): a failing trial is reproduced by its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

const STATES = ['provisioning', 'starting', 'running', 'paused', 'stopping', 'stopped', 'archived', 'archiving', 'failed-start', 'deleted'] as const;

type Item = { id: string; cap: number; cpu: number; ramMb: number; diskGb: number; maxCpu: number; maxRamMb: number; maxDiskGb: number };

/** A random org: its sandboxes and admissions, and another org's beside them. Returns its live totals, to aim caps at. */
async function seedOrg(r: ReturnType<typeof rng>, trial: number) {
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id IN (${org}, ${other})`;
  await pg`DELETE FROM sandboxes WHERE org_id IN (${org}, ${other})`;
  const rows: any[] = [];
  for (const o of [org, other]) {
    const n = r.int(0, o === org ? 40 : 5);
    for (let i = 0; i < n; i++) {
      const state = r.pick(STATES);
      const ramMb = r.pick([256, 512, 1024, 2048]);
      rows.push({
        id: `sbx_prop_${trial}_${o === org ? 'a' : 'b'}${i}`, org_id: o, template_id: tpl, state,
        cpu: r.int(1, 4), ram_mb: ramMb, disk_gb: r.int(1, 10), runtime: 'microvm',
        deleted_at: r.next() < 0.25 ? new Date() : null,
        metadata: r.next() < 0.15 ? { pool: 'true' } : r.next() < 0.1 ? { pool: 'false' } : {},
        burst_ram_mb: r.next() < 0.2 ? r.pick([128, 1024, 4096, 16384]) : null,
      });
    }
  }
  for (const x of rows) {
    await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, runtime, created_at, deleted_at, metadata, burst_ram_mb)
             VALUES (${x.id}, ${x.org_id}, ${x.template_id}, ${x.state}, ${x.cpu}, ${x.ram_mb}, ${x.disk_gb}, ${x.runtime}, now(),
                     ${x.deleted_at}, ${pg.json(x.metadata)}, ${x.burst_ram_mb})`;
  }
  for (const o of [org, other]) {
    const n = r.int(0, 6);
    for (let i = 0; i < n; i++) {
      const live = r.next() < 0.6;
      await pg`INSERT INTO sandbox_spawn_admissions (id, org_id, expires_at, cpu, ram_mb, disk_gb)
               VALUES (${`spa_prop_${trial}_${o === org ? 'a' : 'b'}${i}`}, ${o},
                       now() + make_interval(secs => ${live ? r.int(5, 60) : -r.int(1, 600)}), ${r.int(1, 4)}, ${r.pick([512, 1024])}, ${r.int(1, 5)})`;
    }
  }
  const [t] = await pg`
    SELECT (count(*) FILTER (WHERE state IN ('provisioning', 'starting')))::int AS n, COALESCE(sum(cpu), 0)::int AS cpu,
           COALESCE(sum(GREATEST(ram_mb, COALESCE(burst_ram_mb, 0))), 0)::int AS ram, COALESCE(sum(disk_gb), 0)::int AS disk
      FROM sandboxes WHERE org_id = ${org} AND deleted_at IS NULL
       AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted') AND (metadata->>'pool') IS DISTINCT FROM 'true'`;
  return t as { n: number; cpu: number; ram: number; disk: number };
}

/** Items whose caps sit near what the org holds, so each kind of refusal lands mid-batch, and some admissions in between. */
function itemsFor(r: ReturnType<typeof rng>, trial: number, t: { n: number; cpu: number; ram: number; disk: number }): Item[] {
  const k = r.int(1, 40);
  const cap = t.n + r.int(0, 12);
  const room = (used: number, step: number) => used + r.int(-2, 12) * step;
  const pool = { cpu: room(t.cpu, 2), ram: room(t.ram, 1024), disk: room(t.disk, 4) };
  return Array.from({ length: k }, (_, i) => {
    // Most items share the org's limits, as one org's creates do; some carry their own (a limit changed mid-burst).
    const own = r.next() < 0.15;
    return {
      id: `spa_prop_${trial}_i${i}`,
      cap: own ? r.int(0, cap + 5) : cap,
      cpu: r.int(1, 8), ramMb: r.pick([256, 512, 1024, 4096]), diskGb: r.int(1, 10),
      maxCpu: own ? r.pick([0, -1, pool.cpu, pool.cpu + 20]) : pool.cpu,
      maxRamMb: own ? r.pick([0, pool.ram, pool.ram + 8192]) : pool.ram,
      maxDiskGb: own ? r.pick([0, pool.disk, pool.disk + 40]) : pool.disk,
    };
  });
}

/** One item's own statement, as a lone admission or an admission batch transaction sends it. */
const sequential = (t: any, it: Item) => t`
  SELECT admitted, inflight, resource, used, cap FROM sandbox_spawn_admit_pool(
    ${it.id}, ${org}, ${it.cap}, 60, ${it.cpu}, ${it.ramMb}, ${it.diskGb}, ${it.maxCpu}, ${it.maxRamMb}, ${it.maxDiskGb})`;

/** The statement the control plane sends (spawnInflightGate.ts), rendered as it goes on the wire. */
function setwise(items: Item[]) {
  const q = new PgDialect().sqlToQuery(setwiseAdmitStatement(org, items.map((i) => ({
    id: i.id, orgId: org, cap: i.cap,
    pool: { cpu: i.cpu, ramMb: i.ramMb, diskGb: i.diskGb, maxTotalCpu: i.maxCpu, maxTotalRamMb: i.maxRamMb, maxTotalDiskGb: i.maxDiskGb },
  }))));
  return { text: q.sql, params: q.params as any[] };
}

const answer = (r: any) => ({
  admitted: r.admitted, inflight: Number(r.inflight), resource: r.resource ?? null,
  used: r.used == null ? null : Number(r.used), cap: r.cap == null ? null : Number(r.cap),
});
const leftBehind = (t: any) => t`
  SELECT id, org_id, cpu, ram_mb, disk_gb, extract(epoch FROM expires_at - now())::int AS ttl
    FROM sandbox_spawn_admissions WHERE org_id IN (${org}, ${other}) ORDER BY id`;

class Rollback extends Error {}
/** Run `fn` in a transaction that is always rolled back; answer what it returned. */
async function rolledBack<T>(fn: (t: any) => Promise<T>): Promise<T> {
  let out: T | undefined;
  await pg.begin(async (t: any) => { out = await fn(t); throw new Rollback(); }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
  return out as T;
}

dbTest('set-wise admission answers each item what the sequential statements answer, refusals mid-batch included (300 random orgs)', async () => {
  const kinds = new Map<string, number>();
  for (let trial = 0; trial < 300; trial++) {
    const seed = 0xad317 + trial;
    const r = rng(seed);
    const totals = await seedOrg(r, trial);
    const items = itemsFor(r, trial, totals);
    const seq = await rolledBack(async (t) => {
      const answers = [];
      for (const it of items) answers.push(answer((await sequential(t, it))[0]));
      return { answers, rows: await leftBehind(t) };
    });
    const { text, params } = setwise(items);
    const set = await rolledBack(async (t) => {
      const out = await t.unsafe(text, params);
      expect(out.map((x: any) => Number(x.ord))).toEqual(items.map((_, i) => i));
      return { answers: out.map(answer), rows: await leftBehind(t) };
    });
    expect({ seed, ...set }).toEqual({ seed, ...seq });
    for (const a of seq.answers) kinds.set(a.resource ?? 'admitted', (kinds.get(a.resource ?? 'admitted') ?? 0) + 1);
  }
  // The trials did reach every outcome, refused and admitted.
  for (const k of ['admitted', 'inflight', 'cpu', 'ram_mb', 'disk_gb']) expect([k, (kinds.get(k) ?? 0) > 20]).toEqual([k, true]);
}, 240_000);
