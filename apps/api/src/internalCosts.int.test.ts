// Absorbed work is counted per org, so a runaway is visible to operators.
//
// 2026-11-01: one sub_path derivation (volume.gateway.subimage) was re-enqueued
// every ~45 s for ~5 h. Nothing billed it, by design, and nothing counted it
// per org either. Now every finished host command rolls up into
// org_internal_costs (internal, never billed), and the admin route lists the
// heaviest rows.
//
// Run:
//   DATABASE_URL=... bun test src/internalCosts.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, cleanupOrg } from './test/factories';
import { rollupHostCommandCosts, catchUpHostCommandCosts, noteInternalCost, listInternalCosts } from './internalCosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', VOL = '';
const RUN = `${process.pid}_${Date.now().toString(36)}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  VOL = `vol_ic_${RUN}`.slice(0, 40);
  await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver) VALUES (${VOL}, ${ORG}, ${'ic-' + RUN}, 10, 'available', 'vol', 'vold')`;
  // A clean cursor for this run: the rollup starts from what host_commands holds.
  await pg`DELETE FROM region_state WHERE key = 'internal_costs.host_commands'`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM volumes WHERE id = ${VOL}`;
  await pg`DELETE FROM org_internal_costs WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
}, 60_000);

dbTest('a derivation re-enqueued every 45 s for 5 h shows up against its org, with its run time', async () => {
  const start = Date.now() - 6 * 3_600_000;
  // 400 derivations, each failing after 30 s, 45 s apart: the incident's shape.
  const rows = Array.from({ length: 400 }, (_, i) => {
    const created = new Date(start + i * 45_000);
    return { id: `cmd_ic_${RUN}_${i}`, host_id: HOST, op: 'volume.gateway.subimage', payload: { volumeId: VOL, subPath: '/app' },
             status: 'failed', created_at: created, picked_at: new Date(created.getTime() + 1_000),
             finished_at: new Date(created.getTime() + 31_000), attempts: 0 };
  });
  for (const r of rows) {
    await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, picked_at, finished_at, attempts, max_attempts)
              VALUES (${r.id}, ${r.host_id}, ${r.op}, ${pg!.json(r.payload)}, ${r.status}, ${r.created_at}, ${r.picked_at}, ${r.finished_at}, 0, 1)`;
  }
  // One merge that succeeded on its second attempt, and one still running (not counted yet).
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, picked_at, finished_at, attempts, max_attempts)
            VALUES (${`cmd_ic_${RUN}_m`}, ${HOST}, 'volume.gateway.merge', ${pg!.json({ volumeId: VOL })}, 'completed',
                    now() - interval '1 hour', now() - interval '50 minutes', now() - interval '40 minutes', 1, 3),
                   (${`cmd_ic_${RUN}_r`}, ${HOST}, 'volume.gateway.merge', ${pg!.json({ volumeId: VOL })}, 'in_progress',
                    now() - interval '5 minutes', now() - interval '4 minutes', NULL, 0, 3)`;

  // The backfill walks the 7 days host_commands keeps, an hour per step.
  const backfill = await catchUpHostCommandCosts({ maxSteps: 7 * 24 + 2, budgetMs: 60_000 });
  expect(backfill.behind).toBe(false);
  expect(backfill.steps).toBeGreaterThanOrEqual(7 * 24);
  const rolled = backfill.commands;
  expect(rolled).toBeGreaterThanOrEqual(401);
  // Rolling up again adds nothing: the cursor moved with the counters.
  const again = await rollupHostCommandCosts();
  expect(again.commands).toBe(0);

  const mine = await listInternalCosts({ sinceDay: new Date(start).toISOString().slice(0, 10), orgId: ORG, limit: 50 });
  const sub = mine.find((r) => r.op === 'volume.gateway.subimage' && r.outcome === 'failed')!;
  expect(sub.source).toBe('host_command');
  expect(sub.events).toBe(400);
  expect(sub.run_secs).toBe(400 * 30);
  const merge = mine.find((r) => r.op === 'volume.gateway.merge')!;
  expect(merge).toMatchObject({ outcome: 'completed', events: 1, retries: 1, run_secs: 600 });
  // The heaviest absorbed work comes first.
  expect(mine[0].op).toBe('volume.gateway.subimage');

  // The still-running merge lands once it finishes.
  await pg!`UPDATE host_commands SET status = 'completed', finished_at = now() WHERE id = ${`cmd_ic_${RUN}_r`}`;
  // Not before the lag has passed: a command finishing now could still be committing.
  expect((await rollupHostCommandCosts()).commands).toBe(0);
  await rollupHostCommandCosts({ now: new Date(Date.now() + 3 * 60_000) });
  const after = await listInternalCosts({ sinceDay: '2000-01-01', orgId: ORG, limit: 50 });
  expect(after.find((r) => r.op === 'volume.gateway.merge')!.events).toBe(2);
}, 120_000);

// PROD 2026-11-02 14:22 onward: a day-wide step was cancelled at the 30 s
// statement_timeout on every billing cycle and the cursor never moved again.
// A step is an hour; a region that fell behind catches up a bounded number of
// steps per cycle and says so.
dbTest('a step rolls at most an hour of finish time; catch-up is capped and reports it is behind', async () => {
  // Ahead of the cursor the first test left, so no window here is rolled twice:
  // five hours of finish time behind a `now` that far ahead.
  const [cur] = await pg!`SELECT value #>> '{}' AS at FROM region_state WHERE key = 'internal_costs.host_commands'` as any[];
  const from = Date.parse(cur.at);
  const at = (h: number) => new Date(from + h * 3_600_000);
  const now = new Date(from + 5 * 3_600_000 + 120_000);
  // One command, unattributed (no sandbox, no volume), finishing 2h20m into the backlog.
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, picked_at, finished_at, attempts, max_attempts)
            VALUES (${`cmd_ic_${RUN}_w`}, ${HOST}, 'host.probe', ${pg!.json({})}, 'completed',
                    ${at(2.25)}, ${at(2.25)}, ${new Date(from + 140 * 60_000)}, 0, 1)`;

  const one = await rollupHostCommandCosts({ now });
  expect(one).toMatchObject({ commands: 0, behind: true });
  expect(Date.parse(one.through!) - from).toBe(3_600_000);

  const capped = await catchUpHostCommandCosts({ now, maxSteps: 2 });
  expect(capped).toMatchObject({ steps: 2, behind: true, commands: 1 });
  expect(Date.parse(capped.through!) - from).toBe(3 * 3_600_000);

  const rest = await catchUpHostCommandCosts({ now });
  expect(rest).toMatchObject({ steps: 2, behind: false, commands: 0 });
  expect(Date.parse(rest.through!) - from).toBe(5 * 3_600_000);
  // Caught up: one step that moves nothing.
  expect(await catchUpHostCommandCosts({ now })).toMatchObject({ steps: 1, commands: 0, behind: false, through: null });
}, 60_000);

dbTest('work that is not a host command is counted directly, and a counter never throws', async () => {
  await noteInternalCost({ orgId: ORG, source: 'vol_gc', op: 'vol.gc.sweep', outcome: 'done', secs: 12.5, units: 3000 });
  await noteInternalCost({ orgId: ORG, source: 'vol_gc', op: 'vol.gc.sweep', outcome: 'done', secs: 7.5, units: 1000 });
  const [row] = (await listInternalCosts({ sinceDay: '2000-01-01', orgId: ORG, limit: 50 })).filter((r) => r.source === 'vol_gc');
  expect(row).toMatchObject({ op: 'vol.gc.sweep', events: 2, run_secs: 20, units: 4000 });
  // A value the table refuses (op too long for nothing, but a NaN is coerced) is logged, not thrown.
  await noteInternalCost({ orgId: ORG, source: 'vol_gc', op: 'vol.gc.sweep', outcome: 'done', secs: Number.NaN, units: Number.POSITIVE_INFINITY });
});

dbTest('GET /v1/admin/billing/internal-costs lists them for an admin and refuses everyone else', async () => {
  const { Hono } = await import('hono');
  const { adminRoute } = await import('./api/admin');
  const as = (role: string) => {
    const app = new Hono();
    app.use('*', async (c: any, next: any) => { c.set('auth', { role, orgId: ORG, userId: 'usr_ic' }); await next(); });
    app.route('/v1/admin', adminRoute);
    return app;
  };
  const ok = await as('admin').request(`/v1/admin/billing/internal-costs?days=7&org_id=${ORG}`);
  expect(ok.status).toBe(200);
  const body = await ok.json() as any;
  expect(body.billed).toBe(false);
  expect(body.rows.find((r: any) => r.op === 'volume.gateway.subimage').events).toBe(400);
  const no = await as('org').request('/v1/admin/billing/internal-costs');
  expect(no.status).toBe(403);
});
