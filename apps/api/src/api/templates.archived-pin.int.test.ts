// AN ARCHIVED SANDBOX MUST NOT PIN ITS TEMPLATE.
//
// DELETE /v1/templates/:id counted every non-deleted sandbox as a pin, so an
// archived box — whose restore reads archive/<id>.tar.zst and never opens the
// template — held a base-template quota slot forever. Measured on prod
// 2026-09-21: one org sat at 50/50 templates with every deploy refused 429
// org_template_quota_exceeded, and ZERO of its 41 app templates could be
// deleted; 33 were held by nothing but an archived box. Fleet-wide, 746 of 1085
// ready templates were pinned only by non-running sandboxes, locking 12 TB.
// Reproduced live on dev the same day: archive a box, DELETE its template, 409.
//
// The guards are the point of this file, so the states that MUST still pin are
// asserted from the negative side alongside the one that must not.
//
// Driven at the route against real Postgres — the 409 a customer actually gets.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { templatesRoute } from './templates';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';
const tplIds: string[] = [];
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/templates', templatesRoute);
const del = (id: string) => app.request(`/v1/templates/${id}`, { method: 'DELETE' });

/** A ready template owned by ORG, with one sandbox on it in `state`. */
async function tplWithBox(state: string, opts: { startedAt?: boolean } = {}): Promise<string> {
  const tplId = await makeTemplate(pg!, { state: 'ready' });
  tplIds.push(tplId);
  await pg!`UPDATE templates SET org_id = ${ORG},
                 rootfs_path = ${`/var/platinum/data/templates/pin_int_${tplId}/rootfs.ext4`}
             WHERE id = ${tplId}`;
  const sbxId = await makeSandbox(pg!, { orgId: ORG, templateId: tplId, hostId: HOST }, { state });
  sbxIds.push(sbxId);
  await pg!`UPDATE sandboxes SET started_at = ${opts.startedAt ? pg!`now()` : null} WHERE id = ${sbxId}`;
  return tplId;
}

const stateOf = async (id: string): Promise<string> =>
  (await pg!`SELECT state FROM templates WHERE id = ${id}`)[0]!.state as string;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE id = ${id}`.catch(() => {});
  }
  for (const id of tplIds) await pg`DELETE FROM templates WHERE id = ${id}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

// ── THE FIX ─────────────────────────────────────────────────────────────────

dbTest('an archived sandbox does not pin its template — the delete succeeds', async () => {
  const tplId = await tplWithBox('archived', { startedAt: true });
  const res = await del(tplId);
  expect(res.status).toBe(200);
  expect(await stateOf(tplId)).toBe('deprecated');
});

dbTest('the archived box survives the delete and still resolves its template row', async () => {
  const tplId = await tplWithBox('archived', { startedAt: true });
  expect((await del(tplId)).status).toBe(200);
  // The row is soft-deleted, never removed: billing, audit and the reconciler's
  // phantom-restore all look the template up by id with no state filter.
  const rows = await pg!`SELECT s.state AS sbx_state, t.id AS tpl_id
                           FROM sandboxes s JOIN templates t ON t.id = s.template_id
                          WHERE s.template_id = ${tplId}`;
  expect(rows.length).toBe(1);
  expect(rows[0]!.sbx_state).toBe('archived');
  expect(rows[0]!.tpl_id).toBe(tplId);
});

dbTest('the freed name lets the same template be rebuilt', async () => {
  const tplId = await tplWithBox('archived', { startedAt: true });
  const before = (await pg!`SELECT name FROM templates WHERE id = ${tplId}`)[0]!.name as string;
  expect((await del(tplId)).status).toBe(200);
  const after = (await pg!`SELECT name FROM templates WHERE id = ${tplId}`)[0]!.name as string;
  expect(after).not.toBe(before);
  expect(after.startsWith(before)).toBe(true);
});

// ── WHAT MUST STILL PIN ─────────────────────────────────────────────────────

dbTest('a running sandbox still pins its template', async () => {
  const tplId = await tplWithBox('running', { startedAt: true });
  const res = await del(tplId);
  expect(res.status).toBe(409);
  expect((await res.json() as any).code).toBe('template_in_use');
  expect(await stateOf(tplId)).toBe('ready');
});

dbTest('a stopped sandbox still pins its template — no proof it is independent', async () => {
  const tplId = await tplWithBox('stopped', { startedAt: true });
  expect((await del(tplId)).status).toBe(409);
  expect(await stateOf(tplId)).toBe('ready');
});

dbTest('a failed-start corpse that never ran still does not pin (unchanged)', async () => {
  const tplId = await tplWithBox('failed-start', { startedAt: false });
  expect((await del(tplId)).status).toBe(200);
});

dbTest('a failed-start row that DID run still pins (unchanged)', async () => {
  const tplId = await tplWithBox('failed-start', { startedAt: true });
  expect((await del(tplId)).status).toBe(409);
});

dbTest('one archived box does not unblock a template a running box also holds', async () => {
  const tplId = await tplWithBox('running', { startedAt: true });
  const extra = await makeSandbox(pg!, { orgId: ORG, templateId: tplId, hostId: HOST }, { state: 'archived' });
  sbxIds.push(extra);
  const res = await del(tplId);
  expect(res.status).toBe(409);
  // The refusal counts only the pinning row, so the message names 1, not 2.
  expect((await res.json() as any).in_use).toBe(1);
});
