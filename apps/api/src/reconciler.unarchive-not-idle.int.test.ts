// A box that was just unarchived must not be auto-archived straight back.
//
// Prod 2026-09-25: a Kortix session's sandbox (auto_archive_days=1, stopped
// the day before) was unarchived five times between 10:31 and 11:46 because
// its user kept opening the session, and each time enforceAutoArchive archived
// it again 1 to 7 minutes later, before the client's retried /start landed. The
// session never started. A completed unarchive now restarts the idle window.
//
// Real Postgres, own fixtures, cleaned after.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeHostCommand, cleanupOrg } from './test/factories';
import { enforceAutoArchive } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

/** Stopped two days ago with auto_archive_days=1: past its window. */
async function staleStopped(hostId: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  await pg!`UPDATE sandboxes SET state = 'stopped', auto_archive_days = 1,
                                 stopped_at = now() - interval '2 days', deleted_at = NULL
             WHERE id = ${id}`;
  sbxIds.push(id);
  return id;
}

async function unarchivedMinutesAgo(hostId: string, sandboxId: string, minutes: number) {
  const at = new Date(Date.now() - minutes * 60_000);
  await makeHostCommand(pg!, { hostId, sandboxId }, { op: 'sandbox.unarchive', status: 'done', createdAt: at, finishedAt: at });
}

const stateOf = async (id: string) =>
  (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state as string;

async function hostUnderPressure(): Promise<string> {
  const h = await makeHost(pg!, { state: 'ready' }); hostIds.push(h);
  await pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb)
              || jsonb_build_object('diskUsage', jsonb_build_object('fsTotalBytes', 1000, 'fsAvailBytes', 50))
             WHERE id = ${h}`;
  return h;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const h of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a box unarchived five minutes ago is not archived again', async () => {
  const h = await makeHost(pg!, { state: 'ready' }); hostIds.push(h);
  const id = await staleStopped(h);
  await unarchivedMinutesAgo(h, id, 5);
  await enforceAutoArchive();
  expect(await stateOf(id)).toBe('stopped');
});

dbTest('the same box with no unarchive is archived as before', async () => {
  const h = await makeHost(pg!, { state: 'ready' }); hostIds.push(h);
  const id = await staleStopped(h);
  await enforceAutoArchive();
  expect(await stateOf(id)).toBe('archiving');
});

dbTest('an unarchive older than the retention window no longer protects it', async () => {
  const h = await makeHost(pg!, { state: 'ready' }); hostIds.push(h);
  const id = await staleStopped(h);
  await unarchivedMinutesAgo(h, id, 2 * 24 * 60);
  await enforceAutoArchive();
  expect(await stateOf(id)).toBe('archiving');
});

dbTest('under disk pressure a fresh unarchive still gets an hour, and no more', async () => {
  const h = await hostUnderPressure();
  const fresh = await staleStopped(h);
  await unarchivedMinutesAgo(h, fresh, 10);
  const older = await staleStopped(h);
  await unarchivedMinutesAgo(h, older, 90);
  await enforceAutoArchive();
  expect(await stateOf(fresh)).toBe('stopped');
  expect(await stateOf(older)).toBe('archiving');
});
