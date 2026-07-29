// "stuck" must mean NOT PROGRESSING, not merely old.
//
// /internal/admin/stuck.json was a flat `older than 2 minutes` over every op.
// Template builds legitimately take 5-8 minutes (measured over the last 20 prod
// completions: p50 292 s, max 497 s), so EVERY build was flagged stuck for about
// two-thirds of its normal life and the badge never cleared. On 2026-07-27 three
// perfectly healthy builds were reported as an incident three separate times;
// each was writing output within the last second when checked.
//
// An alarm that is always on is not an alarm. Builds are now judged on SILENCE
// (templates.build_last_output_at — the same signal the #217 stall detector
// uses); every other op keeps the age rule, because an exec or a stop really
// should finish inside two minutes.
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeTemplate, makeHost, cleanupOrg, makeOrg } from '../test/factories';
import { adminRoute } from './admin';

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '', ORG = '';
const tplIds: string[] = [];
const cmdIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null });
  await next();
});
app.route('/a', adminRoute);

/** A build command `ageS` old whose template last emitted output `idleS` ago. */
async function buildCmd(ageS: number, idleS: number | null): Promise<string> {
  const tplId = await makeTemplate(pg!);
  tplIds.push(tplId);
  await pg!`UPDATE templates SET state = 'building',
              build_last_output_at = ${idleS === null ? null : pg!`now() - (${idleS} || ' seconds')::interval`}
            WHERE id = ${tplId}`;
  const id = 'cmd_stuck_' + Math.random().toString(36).slice(2, 10);
  cmdIds.push(id);
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, max_attempts)
            VALUES (${id}, ${HOST}, 'template.build_from_context',
                    ${pg!.json({ templateId: tplId })}, 'in_progress',
                    now() - (${ageS} || ' seconds')::interval, 3)`;
  return id;
}

/** A non-build command `ageS` old. */
async function plainCmd(ageS: number, op = 'sandbox.exec'): Promise<string> {
  const id = 'cmd_plain_' + Math.random().toString(36).slice(2, 10);
  cmdIds.push(id);
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, max_attempts)
            VALUES (${id}, ${HOST}, ${op}, '{}'::jsonb, 'in_progress',
                    now() - (${ageS} || ' seconds')::interval, 3)`;
  return id;
}

const stuckIds = async (): Promise<Set<string>> => {
  const res = await app.request('/a/stuck.json');
  expect(res.status).toBe(200);
  return new Set(((await res.json()) as any[]).map(r => r.id));
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  for (const id of cmdIds) await pg`DELETE FROM host_commands WHERE id = ${id}`;
  for (const id of tplIds) await pg`DELETE FROM templates WHERE id = ${id}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a 6-minute build still writing output is NOT stuck', async () => {
  // The exact false positive: well past the 2-minute age rule, output 1s ago.
  const id = await buildCmd(360, 1);
  expect(await stuckIds()).not.toContain(id);
});

dbTest('an 8-minute build that has gone SILENT is stuck', async () => {
  const id = await buildCmd(480, 300);
  expect(await stuckIds()).toContain(id);
});

dbTest('silence is what counts, not age — a young silent build is stuck', async () => {
  const id = await buildCmd(180, 170);
  expect(await stuckIds()).toContain(id);
});

dbTest('a build with NO template row stays visible (fail-closed)', async () => {
  // Liveness cannot be proven, so it must not vanish from the operator's list.
  const id = 'cmd_orphan_' + Math.random().toString(36).slice(2, 10);
  cmdIds.push(id);
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, max_attempts)
            VALUES (${id}, ${HOST}, 'template.build_from_context',
                    ${pg!.json({ templateId: 'tpl_does_not_exist' })},
                    'in_progress', now() - interval '10 minutes', 3)`;
  expect(await stuckIds()).toContain(id);
});

dbTest('non-build ops keep the plain age rule', async () => {
  const old = await plainCmd(300);
  const fresh = await plainCmd(30);
  const s = await stuckIds();
  expect(s).toContain(old);      // an exec running 5 min IS stuck
  expect(s).not.toContain(fresh);
});

dbTest('the response carries the progress fields an operator needs', async () => {
  const id = await buildCmd(600, 400);
  const res = await app.request('/a/stuck.json');
  const row = ((await res.json()) as any[]).find(r => r.id === id);
  expect(row).toBeTruthy();
  expect(row.progressIdleS).toBeGreaterThan(300);   // says WHY it is stuck
});
