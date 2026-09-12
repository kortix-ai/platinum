// A cordoned host must be invisible to EVERY producer of work, not just the
// scheduler.
//
// THE PROD INCIDENT (2026-08-01, node-3):
//
//   14:55:47  slow_boot_cordon: 2 sandboxes stuck starting >90s — can't boot guests
//   15:01→15:04  warm_pool_fail → failed_start → cmd_failed, on repeat
//                12+ error events in 5 minutes, alert: "host melting down"
//
// The reconciler's cordon sets `metadata.cordoned = 'true'` and DELIBERATELY
// leaves `hosts.state = 'ready'` — the state column stays operator-owned. The
// scheduler knows that (see HOST_HEALTH_SQL, which tests the metadata) and
// correctly stopped placing sandboxes on the host.
//
// seedBaker did not. It selected hosts with a bare
//
//     SELECT id FROM hosts WHERE state = 'ready'
//
// so it kept baking stateful seeds onto a host the platform had already judged
// unable to boot a guest, re-failing every one. The errors only stopped when
// the host-agent was killed by hand.
//
// This is the shape that makes the bug easy to reintroduce: `state = 'ready'`
// LOOKS like the right filter and is wrong, and nothing fails when a new query
// uses it. So both the behaviour and the shape are pinned below.
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

/** A ready host, optionally cordoned exactly as the reconciler cordons it. */
async function host(cordoned: boolean, reason = 'slow_boot'): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts
               SET last_heartbeat = now(),
                   metadata = COALESCE(metadata, '{}'::jsonb) || ${
                     cordoned
                       ? pg!.json({ cordoned: 'true', cordonReason: reason, cordonedAt: new Date().toISOString() })
                       : pg!.json({})
                   }::jsonb
             WHERE id = ${id}`;
  return id;
}

/** The predicate seedBaker's bake loop uses, run against the real database. */
const bakeTargets = () => pg!`
  SELECT id FROM hosts
   WHERE state = 'ready'
     AND COALESCE(metadata->>'cordoned', '') <> 'true'
     AND extract(epoch from now() - last_heartbeat) < 60`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`UPDATE hosts SET state = 'lost' WHERE state NOT IN ('lost','gone')`;
});
afterAll(async () => {
  if (!pg) return;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg.end();
});

dbTest('THE PROD CASE: a slow-boot-cordoned host is not a bake target', async () => {
  const healthy = await host(false);
  const broken = await host(true, 'slow_boot');
  const ids = (await bakeTargets()).map((r: any) => r.id);
  expect(ids).toContain(healthy);
  expect(ids).not.toContain(broken);   // node-3: baked onto forever, re-failing
});

dbTest('a disk-pressure cordon is honoured too', async () => {
  const broken = await host(true, 'disk_pressure');
  expect((await bakeTargets()).map((r: any) => r.id)).not.toContain(broken);
});

dbTest('the cordon lives in METADATA — state stays ready, which is the trap', async () => {
  // If cordoning had flipped hosts.state, a `state = 'ready'` filter would have
  // been correct by accident. It does not, which is why the bare filter was
  // wrong and looked right.
  const broken = await host(true);
  const [row] = await pg!`SELECT state, metadata->>'cordoned' AS cordoned FROM hosts WHERE id = ${broken}`;
  expect(row.state).toBe('ready');
  expect(row.cordoned).toBe('true');
});

dbTest('an uncordoned host returns as a bake target', async () => {
  // The cordon self-heals; baking must resume, or a transient cordon would
  // silently stop seeding forever.
  const h = await host(true);
  expect((await bakeTargets()).map((r: any) => r.id)).not.toContain(h);
  await pg!`UPDATE hosts SET metadata = metadata - 'cordoned' - 'cordonReason' - 'cordonedAt' WHERE id = ${h}`;
  expect((await bakeTargets()).map((r: any) => r.id)).toContain(h);
});

dbTest('a silent host is still excluded — the heartbeat guard survives', async () => {
  const stale = await host(false);
  await pg!`UPDATE hosts SET last_heartbeat = now() - interval '5 minutes' WHERE id = ${stale}`;
  expect((await bakeTargets()).map((r: any) => r.id)).not.toContain(stale);
});

// Structural: nothing FAILS when a new host query forgets the cordon — it just
// quietly starts sending work to a host the platform has condemned. So the
// omission has to fail here.
dbTest('every host selection in seedBaker excludes cordoned hosts', async () => {
  const src = readFileSync(join(import.meta.dir, 'seedBaker.ts'), 'utf8');
  const missing: string[] = [];
  for (let i = 0; ; ) {
    const j = src.indexOf("state = 'ready'", i);
    if (j < 0) break;
    const before = src.slice(Math.max(0, j - 300), j);
    // HOST queries only. `templates.state = 'ready'` is the same string and has
    // nothing to do with cordoning — flagging it would train the next reader to
    // ignore this test, which is worse than not having it.
    const isHostQuery = /FROM\s+\$\{hosts\}|FROM\s+hosts\b/.test(before);
    if (isHostQuery && !src.slice(Math.max(0, j - 300), j + 300).includes("'cordoned'")) {
      missing.push(`offset ${j}: …${src.slice(j - 80, j + 60).replace(/\s+/g, ' ')}…`);
    }
    i = j + 1;
  }
  expect(missing).toEqual([]);
});

// REGION SCOPING — the other half of "don't send work to a host you don't own".
//
// seedBaker runs under regionLeader, i.e. ONE INSTANCE PER REGION. Its host queries were
// region-blind, so a US control plane would have selected EU hosts and baked stateful
// seeds onto them across the Atlantic — duplicating the EU baker's work and dialling
// hosts it has no business touching. Same shape as the cordon bug above: a bare
// `state = 'ready'` host query that looks right and is wrong.
//
// Byte-identical no-op in a single-region deploy: PT_REGION unset -> myDatacenters() is
// null -> regionScope() renders `true`.
dbTest('every host selection in seedBaker is REGION-scoped too', () => {
  const src = readFileSync(join(import.meta.dir, 'seedBaker.ts'), 'utf8');
  const missing: string[] = [];
  for (let i = 0; ; ) {
    const j = src.indexOf("state = 'ready'", i);
    if (j < 0) break;
    const before = src.slice(Math.max(0, j - 300), j);
    // HOST queries only — `templates.state = 'ready'` is the same string and has nothing
    // to do with regions.
    if (/FROM\s+\$\{hosts\}|FROM\s+hosts\b/.test(before)) {
      const window = src.slice(Math.max(0, j - 300), j + 400);
      if (!window.includes('regionScope')) {
        missing.push(`offset ${j}: …${src.slice(j - 60, j + 80).replace(/\s+/g, ' ')}…`);
      }
    }
    i = j + 1;
  }
  expect(missing).toEqual([]);
});

dbTest('regionScope is a no-op when PT_REGION is unset — single-region is unchanged', async () => {
  // The safety property that lets this ship dark: with no PT_REGION the predicate must
  // render `true`, so today's fleet behaves exactly as before.
  const { regionScope } = await import('./regionSql');
  const { sql } = await import('drizzle-orm');
  const frag: any = regionScope(sql`region`);
  const rendered = JSON.stringify(frag);
  expect(rendered).toContain('true');
});
