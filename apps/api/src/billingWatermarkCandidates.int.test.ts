// The watermark close-out's candidate scan walks two whole indexes: 8.8 s on prod
// 2026-11-07, and reconciler statements queued behind it. It reads on the billing
// loops' client, and still finds a deleted sandbox whose watermark is open.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { billingReadDb } from './billingReadDb';
import { dbControl } from './db/client';
import { closeDeletedWatermarks } from './reconciler';

const pg = intPg();
const dialect = new PgDialect();
const render = (q: any): string => { try { return dialect.sqlToQuery(q).sql; } catch { return ''; } };
const isScan = (call: any[]) => render(call[0]).includes('FROM sandbox_billing_watermark ow');
let orgId = '';
let templateId = '';
const made: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const id of made) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (templateId) await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('the candidate scan runs on the billing read client, not on the reconciler connection', async () => {
  const read = spyOn(billingReadDb(), 'execute');
  const control = spyOn(dbControl, 'execute');
  try {
    await closeDeletedWatermarks();
    expect(read.mock.calls.filter(isScan)).toHaveLength(1);
    expect(control.mock.calls.filter(isScan)).toHaveLength(0);
  } finally {
    read.mockRestore();
    control.mockRestore();
  }
});

dbTest('a pool box deleted with its watermark open is still closed by the sweep', async () => {
  templateId = await makeTemplate(pg);
  const id = await makeSandbox(pg, { orgId, templateId }, { state: 'running' });
  made.push(id);
  await pg`UPDATE sandboxes SET metadata = coalesce(metadata, '{}'::jsonb) || '{"pool":"true"}'::jsonb WHERE id = ${id}`;
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${id}`;

  await closeDeletedWatermarks();

  const [row] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  expect(row!.finalized_at).not.toBeNull();
});
