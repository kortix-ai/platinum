import { afterAll, beforeAll, expect } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type postgres from 'postgres';
import { recoverRequestJournal } from './requestMeter';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let org = '';
const marker = join(tmpdir(), `platinum-request-meter-crash-${process.pid}-${Date.now()}.json`);
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg);
});
afterAll(async () => {
  await Promise.all([rm(marker, { force: true }), rm(marker + '.tmp', { force: true })]);
  if (!pg) return;
  await cleanupOrg(pg, org);
  await pg.end();
});

async function waitFor(file: string, timeout = 10_000) {
  const until = Date.now() + timeout;
  while (!existsSync(file) && Date.now() < until) await Bun.sleep(10);
  if (!existsSync(file)) throw new Error('meter child did not capture its in-memory count');
}

dbTest('SIGKILL loses only what was served after the last journal write; recovery settles the rest', async () => {
  const mod = (p: string) => JSON.stringify(new URL(p, import.meta.url).href);
  // The child never settles: everything it served lives in memory and the journal only.
  const child = Bun.spawn([process.execPath, '--eval', `
    import { RequestBuffer } from ${mod('./requestBuffer.ts')};
    import { journalRequestBuffer } from ${mod('./requestMeter.ts')};
    import { rename } from 'node:fs/promises';
    const b = new RequestBuffer(async () => { throw new Error('not settling'); });
    const p = { sandbox_id: 'sbx_crash', org_id: process.env.METER_ORG, user_id: null,
      ts: '2026-09-08T12:00:00.000Z', unit: 7, rows_enabled: true, accumulators: true, enforced: false };
    for (let i = 0; i < 3; i++) b.reserve(p).served();
    await journalRequestBuffer(b);
    // Served inside the journal interval that the kill cuts short.
    b.reserve(p).served(); b.reserve(p).served();
    await Bun.write(process.env.METER_MARKER + '.tmp', JSON.stringify({ served: b.counts().get('sbx_crash'), id: [...b.ids()][0] }));
    await rename(process.env.METER_MARKER + '.tmp', process.env.METER_MARKER);
    setInterval(() => {}, 1_000);
  `], { env: { ...process.env, METER_MARKER: marker, METER_ORG: org }, stdout: 'ignore', stderr: 'pipe' });
  let captured: { served: number; id: string };
  try {
    await waitFor(marker);
    captured = JSON.parse(await readFile(marker, 'utf8'));
  } finally {
    child.kill('SIGKILL');
    await child.exited;
  }
  const { served, id } = captured;
  expect(served).toBe(5);
  expect(await child.exited).not.toBe(0);

  // Another control plane, once the dead writer's rows are stale.
  expect(await recoverRequestJournal(0, new Set())).toBeGreaterThanOrEqual(3);
  const [receipt] = await pg!`SELECT quantity::int FROM billing_request_watermarks WHERE id = ${id}`;
  const [events] = await pg!`SELECT COALESCE(sum(quantity), 0)::int AS n FROM billing_events
                              WHERE org_id = ${org} AND event_type = 'sandbox.requests'`;
  expect({ receipt: receipt?.quantity, events: events.n }).toEqual({ receipt: 3, events: 3 });
  // The loss is exactly the two requests served after the last journal write.
  expect(served - receipt.quantity).toBe(2);
  // A second pass, by any control plane, is a no-op and forgets the caught-up row.
  expect(await recoverRequestJournal(0, new Set())).toBe(0);
  expect((await pg!`SELECT 1 FROM billing_request_journal WHERE id = ${id}`).length).toBe(0);
}, 30_000);

dbTest('a stalled journal recovery does not stop this process journaling its own requests', async () => {
  const { K, setConfig, loadConfig } = await import('./config');
  const { RequestSettlementDatabase } = await import('./requestSettlementDb');
  const { startRequestMeter, bumpRequests } = await import('./requestMeter');
  const keys = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED];
  const saved = await pg!`SELECT key, value, updated_by, updated_at::text AS updated_at
                            FROM app_config WHERE key IN ${pg!(keys as string[])}` as any[];
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'requestMeter.crash.int');
  await setConfig(K.BILLING_ENFORCED, false, 'requestMeter.crash.int');
  await loadConfig();

  // The first transaction anyone opens is recovery's, and it hangs.
  const orig = RequestSettlementDatabase.prototype.transaction;
  let release!: () => void, stalled = false;
  const latch = new Promise<void>((r) => { release = r; });
  RequestSettlementDatabase.prototype.transaction = async function (this: any, fn: any) {
    if (!stalled) { stalled = true; await latch; }
    return orig.call(this, fn);
  } as any;
  // Drive the meter's tick by hand, with recovery already due.
  let tick!: () => void;
  const realInterval = globalThis.setInterval, realNow = Date.now;
  try {
    globalThis.setInterval = ((fn: any) => { tick = fn; return { unref() {} }; }) as any;
    Date.now = () => realNow() - 61_000;
    startRequestMeter();
  } finally { Date.now = realNow; globalThis.setInterval = realInterval; }
  try {
    tick();
    await Bun.sleep(20);
    expect(stalled, 'recovery is in flight and stuck').toBe(true);
    bumpRequests('sbx_journal_stall', org);
    // Past the next checkpoint deadline, ticking as the interval would.
    let n = 0;
    for (let i = 0; i < 40 && !n; i++) {
      await Bun.sleep(100);
      tick();
      await Bun.sleep(20);
      [{ n }] = await pg!`SELECT count(*)::int AS n FROM billing_request_journal WHERE org_id = ${org}`;
    }
    expect(n, 'the fresh request was journaled while recovery was stuck').toBe(1);
  } finally {
    release();
    RequestSettlementDatabase.prototype.transaction = orig;
    await Bun.sleep(50);
    await pg!`DELETE FROM billing_request_journal WHERE org_id = ${org}`;
    await pg!`DELETE FROM app_config WHERE key IN ${pg!(keys as string[])}`;
    for (const row of saved) {
      await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
               VALUES (${row.key}, ${pg!.json(row.value)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
    }
    await loadConfig();
  }
}, 30_000);
