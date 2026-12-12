// Which guests a share attach is sent to (vol/sharedfs.ts guestCanShare): the
// sandbox's own last finished share attach decides, then its template's caps;
// unknown is yes. prod 2026-11-29: a guest agent from before shared volumes
// answered 323 share attaches in a day 'unknown op', each one a page.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { guestCanShare, SHARE_ATTACH_OP } = await import('./sharedfs');

const pg = intPg();
let orgId = '', hostId = '';
const tpls: string[] = [];
const sbxs: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg);
}, 60_000);

afterAll(async () => {
  if (!DB_READY) return pg.end();
  if (sbxs.length) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${sbxs})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${sbxs})`;
    await pg`DELETE FROM sandboxes WHERE id = ANY(${sbxs})`;
  }
  if (tpls.length) await pg`DELETE FROM templates WHERE id = ANY(${tpls})`;
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) await cleanupOrg(pg, orgId);
  await pg.end();
}, 60_000);

async function sandboxOn(caps: string[] | null): Promise<{ sbx: string; tpl: string }> {
  const tpl = await makeTemplate(pg);
  tpls.push(tpl);
  if (caps) await pg`UPDATE templates SET guest_caps = ${pg.json(caps)}, guest_caps_at = now() WHERE id = ${tpl}`;
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId });
  sbxs.push(sbx);
  return { sbx, tpl };
}

const attach = (sbx: string, status: string, errorMessage: string | null, at: Date) =>
  makeHostCommand(pg, { hostId, sandboxId: sbx }, { op: SHARE_ATTACH_OP, status, errorMessage, createdAt: at, finishedAt: at });

dbTest('template caps decide until the sandbox has a share attach of its own', async () => {
  const old = await sandboxOn(['proc', 'vol1', 'vol1.sync']);
  expect(await guestCanShare(old.sbx, old.tpl)).toBe(false);
  const fresh = await sandboxOn(['vol1', 'vol1.nodefs']);
  expect(await guestCanShare(fresh.sbx, fresh.tpl)).toBe(true);
  const unknown = await sandboxOn(null);
  expect(await guestCanShare(unknown.sbx, unknown.tpl)).toBe(true);
});

dbTest('one unknown-op failure answers every later attach; a later success clears it', async () => {
  const { sbx, tpl } = await sandboxOn(null);
  const t0 = Date.now() - 60_000;
  await attach(sbx, 'failed', 'guest vol_share_mount: mount_failed nope', new Date(t0));
  expect(await guestCanShare(sbx, tpl)).toBe(true); // any other failure is not about the guest's agent
  await attach(sbx, 'failed', 'guest vol_share_mount: unknown op: vol_share_mount ', new Date(t0 + 1000));
  expect(await guestCanShare(sbx, tpl)).toBe(false);
  await attach(sbx, 'done', null, new Date(t0 + 2000));
  expect(await guestCanShare(sbx, tpl)).toBe(true);
});

dbTest('a guest whose agent was upgraded past its template mounts shares', async () => {
  const { sbx, tpl } = await sandboxOn(['vol1']);
  await attach(sbx, 'done', null, new Date());
  expect(await guestCanShare(sbx, tpl)).toBe(true);
});
