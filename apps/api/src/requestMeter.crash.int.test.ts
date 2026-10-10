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
  await rm(marker, { force: true });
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
    const b = new RequestBuffer(async () => { throw new Error('not settling'); });
    const p = { sandbox_id: 'sbx_crash', org_id: process.env.METER_ORG, user_id: null,
      ts: '2026-09-08T12:00:00.000Z', unit: 7, rows_enabled: true, accumulators: true, enforced: false };
    for (let i = 0; i < 3; i++) b.reserve(p).served();
    await journalRequestBuffer(b);
    // Served inside the journal interval that the kill cuts short.
    b.reserve(p).served(); b.reserve(p).served();
    await Bun.write(process.env.METER_MARKER, JSON.stringify({ served: b.counts().get('sbx_crash'), id: [...b.ids()][0] }));
    setInterval(() => {}, 1_000);
  `], { env: { ...process.env, METER_MARKER: marker, METER_ORG: org }, stdout: 'ignore', stderr: 'pipe' });
  await waitFor(marker);
  const { served, id } = JSON.parse(await readFile(marker, 'utf8'));
  expect(served).toBe(5);
  child.kill('SIGKILL');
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
