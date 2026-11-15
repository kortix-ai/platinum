// A RUNNER TEMPLATE CAN BE RETIRED WHILE CELLS RUN ON IT. NOTHING ELSE CHANGES.
//
// DELETE /v1/templates/:id counted a cell on a template as a pin, the same as a
// microVM. But a cell's rootfs is a cache: every fresh boot it can get takes the
// CURRENT runner template (POST /:id/recreate, the host-loss recreate), and a
// running or stopped cell boots its own reflinked disk. Counting it made a runner
// impossible to replace. Prod 2026-11-14: the global pt-celld could not be
// deleted under its one cell, and the schema allows one live global row per name,
// so the fixed celld could not be built beside it either.
//
// The delete now ignores cells. A microVM still pins, and the retention sweep
// still counts cells: only a deliberate delete retires a runner that cells use.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { templatesRoute } from './templates';
import { reapSupersededTemplates } from '../reconciler';
import { setConfig, K } from '../config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';
const tplIds: string[] = [];
let retentionBefore: unknown = 0;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/templates', templatesRoute);
const del = (id: string) => app.request(`/v1/templates/${id}`, { method: 'DELETE' });

async function orgTemplate(daysOld = 0): Promise<string> {
  const id = await makeTemplate(pg!, { state: 'ready' });
  tplIds.push(id);
  await pg!`UPDATE templates SET org_id = ${ORG},
                 rootfs_path = ${`/var/platinum/data/templates/runner_int_${id}/rootfs.ext4`},
                 created_at = now() - (${daysOld} || ' days')::interval,
                 last_used_at = now() - (${daysOld} || ' days')::interval
             WHERE id = ${id}`;
  return id;
}

const box = async (tpl: string, runtime: string, state: string) => {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: tpl, hostId: HOST }, { state, runtime });
  await pg!`UPDATE sandboxes SET started_at = now(), worker = ${runtime === 'cell' ? 'shop' : null} WHERE id = ${id}`;
  return id;
};

const stateOf = async (id: string) => (await pg!`SELECT state FROM templates WHERE id = ${id}`)[0]!.state as string;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  const [row] = await pg`SELECT value FROM app_config WHERE key = ${K.TEMPLATE_RETENTION_DAYS}`;
  retentionBefore = row?.value ?? 0;
});

afterAll(async () => {
  if (!pg) return;
  await setConfig(K.TEMPLATE_RETENTION_DAYS, retentionBefore, 'templates.cell-runner-delete.int.test').catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  for (const id of tplIds) await pg`DELETE FROM templates WHERE id = ${id}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('a runner template that only cells use, running and stopped, can be deleted', async () => {
  const tpl = await orgTemplate();
  const running = await box(tpl, 'cell', 'running');
  await box(tpl, 'cell', 'stopped');
  const res = await del(tpl);
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(await stateOf(tpl)).toBe('deprecated');
  // The cells are untouched: they run their own disks, and a fresh boot takes
  // the current runner (cellRecreate.ts).
  const [cell] = await pg!`SELECT state, template_id FROM sandboxes WHERE id = ${running}`;
  expect(cell.state).toBe('running');
  expect(cell.template_id).toBe(tpl);
  const evicts = await pg!`SELECT count(*)::int AS n FROM host_commands
                            WHERE host_id = ${HOST} AND op = 'template.evict' AND payload->>'name' = ${`runner_int_${tpl}`}`;
  expect(evicts[0].n).toBe(1);
});

dbTest('a microVM on the same template still pins it, and the count names only the microVM', async () => {
  const tpl = await orgTemplate();
  await box(tpl, 'cell', 'running');
  await box(tpl, 'microvm', 'stopped');
  const res = await del(tpl);
  expect(res.status).toBe(409);
  const body = await res.json() as any;
  expect(body.code).toBe('template_in_use');
  expect(body.in_use).toBe(1);
  expect(await stateOf(tpl)).toBe('ready');
});

dbTest('the retention sweep still counts cells: it never retires a runner its cells run on', async () => {
  await setConfig(K.TEMPLATE_RETENTION_DAYS, 30, 'templates.cell-runner-delete.int.test');
  const held = await orgTemplate(90);
  await box(held, 'cell', 'running');
  const free = await orgTemplate(90);
  const { rows } = await reapSupersededTemplates({ dryRun: true });
  const ids = rows.map((r) => r.id);
  expect(ids, 'an aged template nothing uses is a candidate').toContain(free);
  expect(ids, 'an aged runner a cell runs on is not').not.toContain(held);
});
