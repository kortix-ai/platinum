// Terminal DELETE must not trade a database flight for checkout starvation.
// Exercise a real 20-request burst on the smallest pools, with both protocols.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { db, url } from '../db/client';
import { sandboxesRoute } from './sandboxes';
import { dbTest, DB_READY, intPg, isDisposableTestDatabaseUrl } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { flushAudit } from '../audit';
import { K, loadConfig } from '../config';
import { withPreparedStatements } from '../db/prepare';

let pg: ReturnType<typeof intPg>, org = '', tpl = '';
let saved: any[] = [];
const ids: string[] = [];
const keys = [K.BILLING_ENFORCED, K.BILLING_WRITE_MODE, K.COMPACT_READ_FROM, K.BILLING_RESUME_AT];
const app = new Hono();
app.use('*', async (c: any, next) => {
  c.set('auth', { role: 'org', orgId: org, scopes: ['*'] });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('terminal burst requires disposable PostgreSQL');
  pg = intPg(); org = await makeOrg(pg); tpl = await makeTemplate(pg);
  saved = await pg`SELECT * FROM app_config WHERE key=ANY(${keys})`;
  for (const [key, value] of [[K.BILLING_ENFORCED, false], [K.BILLING_WRITE_MODE, 'accumulators'],
    [K.COMPACT_READ_FROM, new Date(0).toISOString()], [K.BILLING_RESUME_AT, '']] as const) {
    await pg`INSERT INTO app_config(key,value,updated_by) VALUES(${key},${pg.json(value)},'terminal-burst')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  }
  await loadConfig();
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM app_config WHERE key=ANY(${keys})`;
  for (const r of saved) await pg`INSERT INTO app_config(key,value,updated_by,updated_at)
    VALUES(${r.key},${pg.json(r.value)},${r.updated_by},${r.updated_at})`;
  await loadConfig();
  for (const table of ['billing_settlement_outbox', 'billing_usage_segments', 'billing_events',
    'host_commands', 'sandbox_billing_watermark', 'sandboxes']) {
    await pg.unsafe(`DELETE FROM ${table} WHERE ${table === 'sandboxes' ? 'id' : 'sandbox_id'}=ANY($1)`, [ids]);
  }
  await pg`DELETE FROM templates WHERE id=${tpl}`;
  await cleanupOrg(pg, org); await pg.end();
});
for (const max of [1, 2]) for (const prepare of [false, true]) {
  dbTest(`twenty terminal DELETEs settle and drain pool=${max}, prepare=${prepare}`, async () => {
    const batch: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = await makeSandbox(pg, { orgId: org, templateId: tpl }, { state: 'running' });
      ids.push(id); batch.push(id);
      await pg`UPDATE sandbox_billing_watermark SET billed_through=now()-interval '60 seconds',
        storage_billed_through=now()-interval '60 seconds' WHERE sandbox_id=${id}`;
    }
    const peer = postgres(url, { max }), conn = drizzle(withPreparedStatements(peer, prepare));
    let owners = 0;
    const spy = spyOn(db, 'transaction').mockImplementation(((fn: any) => {
      owners++; return conn.transaction(fn);
    }) as any);
    // Make starvation fail in bounded time and close blocked driver work rather
    // than leave a hanging test process/connection behind after the assertion.
    const timer = setTimeout(() => { void peer.end({ timeout: 0 }); }, 10_000);
    try {
      const responses = await Promise.all(batch.map(id => app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' })));
      for (const response of responses) expect(response.status, await response.clone().text()).toBe(200);
      const rows = await pg`SELECT s.id,s.deleted_at,s.state,w.finalized_at,w.life_cpu_secs,
        (SELECT count(*)::int FROM audit_events a WHERE a.resource_id=s.id AND a.action='sandbox.delete') AS audits
        FROM sandboxes s JOIN sandbox_billing_watermark w ON w.sandbox_id=s.id WHERE s.id=ANY(${batch})`;
      expect(rows).toHaveLength(20);
      for (const row of rows) {
        expect(row.deleted_at).not.toBeNull(); expect(row.state).toBe('deleted');
        expect(row.finalized_at).not.toBeNull(); expect(Number(row.life_cpu_secs)).toBeGreaterThanOrEqual(60);
        expect(row.audits).toBe(1);
      }
      // Each request has one owner, including its independent financial tail.
      expect(owners).toBe(20);
      await peer.begin(async tx => { expect((await tx`SELECT 42 AS n`)[0].n).toBe(42); });
    } finally {
      clearTimeout(timer); spy.mockRestore(); await peer.end({ timeout: 1 });
    }
  }, 15_000);
}
