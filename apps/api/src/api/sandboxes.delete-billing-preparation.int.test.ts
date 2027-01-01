// The owned billing checkout must never introduce a pool dependency cycle.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, url } from '../db/client';
import { sandboxesRoute } from './sandboxes';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { flushAudit } from '../audit';
import { K, loadConfig } from '../config';
import { withPreparedStatements } from '../db/prepare';
let pg: ReturnType<typeof intPg>, org = '', tpl = '';
let saved: any[] = [];
const ids: string[] = [], keys = [K.BILLING_ENFORCED, K.BILLING_WRITE_MODE, K.COMPACT_READ_FROM, K.BILLING_RESUME_AT];
const app = new Hono();
app.use('*', async (c: any, next) => { c.set('auth', { role: 'org', orgId: org, scopes: ['*'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); org = await makeOrg(pg); tpl = await makeTemplate(pg);
  saved = await pg`SELECT * FROM app_config WHERE key = ANY(${keys})`;
  for (const [key, value] of [[K.BILLING_ENFORCED, false], [K.BILLING_WRITE_MODE, 'accumulators'],
    [K.COMPACT_READ_FROM, new Date(0).toISOString()], [K.BILLING_RESUME_AT, '']] as const) {
    await pg`INSERT INTO app_config(key,value,updated_by) VALUES (${key},${pg.json(value)},'delete-owned-pool')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  }
  await loadConfig();
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM app_config WHERE key = ANY(${keys})`;
  for (const r of saved) await pg`INSERT INTO app_config(key,value,updated_by,updated_at)
    VALUES (${r.key},${pg.json(r.value)},${r.updated_by},${r.updated_at})`;
  await loadConfig();
  for (const t of ['billing_settlement_outbox', 'billing_usage_segments', 'billing_events', 'host_commands', 'sandbox_billing_watermark', 'sandboxes']) {
    await pg.unsafe(`DELETE FROM ${t} WHERE ${t === 'sandboxes' ? 'id' : 'sandbox_id'} = ANY($1)`, [ids]);
  }
  await pg`DELETE FROM templates WHERE id=${tpl}`; await cleanupOrg(pg, org); await pg.end();
});
for (const max of [1, 2]) for (const prepare of [false, true]) dbTest(`concurrent delete owners drain on pool=${max}, prepare=${prepare}`, async () => {
  const peer = postgres(url, { max });
  const conn = drizzle(withPreparedStatements(peer, prepare));
  const batch: string[] = [];
  for (let i = 0; i < 6; i++) {
    const id = await makeSandbox(pg, { orgId: org, templateId: tpl }, { state: 'running' }); ids.push(id); batch.push(id);
    await pg`UPDATE sandbox_billing_watermark SET billed_through=now()-interval '60 seconds', storage_billed_through=now()-interval '60 seconds' WHERE sandbox_id=${id}`;
  }
  // Only route/flush transactions use this constrained pool; audit has no
  // dependency on it and generation prerequisites were resolved beforehand.
  const spy = spyOn(db, 'transaction').mockImplementation(((fn: any) => conn.transaction(fn)) as any);
  try {
    const requests = Promise.all(batch.map(id => app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' })));
    const timer = setTimeout(() => peer.end({ timeout: 0 }), 5000);
    try {
      for (const r of await requests) expect(r.status, await r.clone().text()).toBe(200);
    } finally { clearTimeout(timer); }
    const rows = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${batch})`;
    expect(rows).toHaveLength(batch.length);
    expect(rows.every(r => r.finalized_at != null)).toBe(true);
    // A drained pool can immediately begin a new write transaction.
    await conn.transaction(tx => tx.execute(sql`SELECT 1`));
  } finally { spy.mockRestore(); await peer.end({ timeout: 1 }); }
}, 10_000);

dbTest('events fallback billing locked reads dispatch before DELETE terminal batch answers, with no speculative writes', async () => {
  await pg`UPDATE app_config SET value=${pg.json('events')} WHERE key=${K.BILLING_WRITE_MODE}`;
  await pg`DELETE FROM app_config WHERE key=${K.COMPACT_READ_FROM}`;
  await loadConfig();
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl }, { state: 'running' }); ids.push(id);
  const peer = postgres(url, { max: 2 }), conn = drizzle(peer);
  let reads!: () => void;
  const sent = new Promise<void>(r => { reads = r; });
  let overlap = false;
  const spy = spyOn(db, 'transaction').mockImplementation(((fn: any) => conn.transaction((tx: any) => {
    const execute = tx.execute.bind(tx);
    tx.execute = (q: any) => {
      const text = tx.dialect.sqlToQuery(q).sql;
      const result = execute(q);
      if (text.includes('FROM billing_usage_segments')) reads();
      return result;
    };
    return fn(new Proxy(tx, { get(target, prop) {
      if (prop === 'send') return async (queries: any[], opts: any) => {
        if (queries.some(q => tx.dialect.sqlToQuery(q).sql.includes('pt.delete_admitted'))) {
          overlap = await Promise.race([sent.then(() => true), Bun.sleep(1000).then(() => false)]);
          const [before] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
          expect(before.finalized_at).toBeNull();
        }
        return target.send(queries, opts);
      };
      const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v;
    } }));
  })) as any);
  try {
    const r = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
    expect(r.status, await r.clone().text()).toBe(200);
    expect(overlap, 'billing locked reads still wait for DELETE COMMIT: extra serial flight').toBe(true);
  } finally {
    spy.mockRestore(); await peer.end({ timeout: 1 });
    await pg`UPDATE app_config SET value=${pg.json('accumulators')} WHERE key=${K.BILLING_WRITE_MODE}`;
    await loadConfig();
  }
});
