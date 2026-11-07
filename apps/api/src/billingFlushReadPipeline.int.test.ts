// Raw post-lock reads must execute after the lock, not wait for its reply.
import { beforeAll, afterAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { db, url } from './db/client';
import { withPreparedStatements } from './db/prepare';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { finalizeInterval } from './billingFinalize';
import { BILLING_CONFIG_LOCK, K, loadConfig } from './config';

let pg: ReturnType<typeof postgres>, org = '', tpl = '';
const ids: string[] = [];
const keys = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM, K.BILLING_ENFORCED];
let saved: any[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  saved = await pg`SELECT * FROM app_config WHERE key = ANY(${keys})`;
  await pg`DELETE FROM app_config WHERE key = ANY(${keys})`;
  await pg`INSERT INTO app_config(key, value, updated_by) VALUES (${K.BILLING_WRITE_MODE}, '"dual"', 'flush-pipeline')`;
  await loadConfig();
  org = await makeOrg(pg); tpl = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of ids) {
    await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await cleanupOrg(pg, org); await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM app_config WHERE key = ANY(${keys})`;
  for (const r of saved) await pg`INSERT INTO app_config(key,value,updated_by,updated_at)
    VALUES (${r.key},${pg.json(r.value)},${r.updated_by},${r.updated_at})`;
  await loadConfig(); await pg.end();
});
async function seed() {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl }, { state: 'running' }); ids.push(id);
  const at = new Date(Date.now() - 60_000);
  await pg`UPDATE sandbox_billing_watermark SET billed_through=${at}, storage_billed_through=${at} WHERE sandbox_id=${id}`;
  return id;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
function kind(text: string) {
  if (text.includes('FOR UPDATE')) return 'watermark';
  if (text.includes('SELECT 1 AS ok, billable_since')) return 'alive';
  if (text.includes('FROM billing_usage_segments')) return 'segments';
  // The first boundary read belongs to lockBillingConfig; only the second is post-watermark.
  if (text.includes('AS txt FROM app_config WHERE key =')) return 'boundary';
  return 'generation';
}
function observing(tx: any, hook: (k: string, q: any) => any) {
  return new Proxy(tx, { get(target, prop) {
    if (prop === 'execute') return (q: any) => hook(kind(tx.dialect.sqlToQuery(q).sql), q);
    const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v;
  } });
}
function flush(id: string, owner: any) {
  return finalizeInterval({ spec: { sandboxId: id, orgId: org, userId: null, cpu: 1, ramMb: 512, diskGb: 2 },
    endAt: new Date(), computeUntil: true, terminal: true, tx: owner, shipLater: true });
}
for (const prepare of [false, true]) {
  dbTest(`post-watermark reads leave before the lock reply and all replies drain (prepare=${prepare})`, async () => {
    const peer = postgres(url, { max: 1 });
    const conn = drizzle(withPreparedStatements(peer, prepare));
    try {
      // Reuse statement texts for a warm prepared execution as well as a cold one.
      for (let i = 0; i < 2; i++) {
        const id = await seed(), lockAnswer = deferred(), segmentAnswer = deferred(), sent = deferred();
        const order: string[] = []; let returned = false;
        const pending = flush(id, { transaction: (cb: any) => conn.transaction((tx) => cb(observing(tx, (k, q) => {
          order.push(k);
          const run = tx.execute(q);
          if (k === 'watermark') return run.then(async (v) => { await lockAnswer.promise; return v; });
          if (k === 'segments') { sent.resolve(); return run.then(async (v) => { await segmentAnswer.promise; return v; }); }
          return run;
        }))) }).then((r) => { returned = true; return r; });
        pending.catch(() => {});
        try {
          expect(await Promise.race([sent.promise.then(() => true), Bun.sleep(1000).then(() => false)])).toBe(true);
          expect(order.indexOf('boundary')).toBeGreaterThan(order.indexOf('watermark'));
          expect(order.indexOf('segments')).toBeGreaterThan(order.indexOf('boundary'));
          lockAnswer.resolve(); await Bun.sleep(10); expect(returned).toBe(false);
        } finally { lockAnswer.resolve(); segmentAnswer.resolve(); await pending; }
        expect((await pending).billed).toBe(true);
      }
    } finally { await peer.end({ timeout: 1 }); }
  });
}
for (const prepare of [false, true]) {
  dbTest(`post-lock snapshot sees a cutover committed while watermark lock waited (prepare=${prepare})`, async () => {
    const id = await seed(), taken = deferred(), release = deferred();
    const peer = postgres(url, { max: 1, connection: { application_name: 'flush-read-contention-test' } });
    const conn = drizzle(withPreparedStatements(peer, prepare));
    const boundary = '2026-01-01T00:00:00Z';
    const writer = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM sandbox_billing_watermark WHERE sandbox_id=${id} FOR UPDATE`);
      await tx.execute(sql`INSERT INTO app_config(key,value,updated_by)
        VALUES (${K.COMPACT_READ_FROM},to_jsonb(${boundary}::text),'flush-pipeline')
        ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`);
      taken.resolve(); await release.promise;
    });
    await taken.promise;
    let seen: any;
    const pending = flush(id, { transaction: (cb: any) => conn.transaction((tx) => cb(observing(tx, (k, q) =>
      tx.execute(q).then((v) => { if (k === 'boundary') seen = v[0]?.txt; return v; })))) });
    pending.catch(() => {});
    try {
      let waiting = false;
      for (let n = 0; n < 100 && !waiting; n++) {
        const rows = await pg`SELECT 1 FROM pg_stat_activity WHERE application_name='flush-read-contention-test'
          AND wait_event_type='Lock' AND query LIKE '%FOR UPDATE%'`;
        waiting = rows.length > 0;
        if (!waiting) await Bun.sleep(10);
      }
      expect(waiting).toBe(true); expect(seen).toBeUndefined();
    } finally {
      release.resolve();
      const settled = await Promise.allSettled([writer, pending]);
      await peer.end({ timeout: 1 });
      await pg`DELETE FROM app_config WHERE key=${K.COMPACT_READ_FROM}`;
      const bad = settled.find((r) => r.status === 'rejected');
      if (bad?.status === 'rejected') throw bad.reason;
    }
    expect(seen).toBe(boundary);
    expect((await pending).billed).toBe(true);
  });
}
for (const failAt of ['watermark', 'alive', 'boundary', 'segments']) {
  dbTest(`${failAt} SQL failure drains sibling reads before rollback and preserves SQLSTATE`, async () => {
    const id = await seed(), done: string[] = []; let caught: any;
    try {
      await flush(id, { transaction: (cb: any) => db.transaction((tx) => cb(observing(tx, (k, q) =>
        tx.execute(k === failAt ? sql`SELECT 1/0` : q).then(
          (v) => { done.push(k); return v; }, (e) => { done.push(k); throw e; },
        )))) });
    } catch (e) { caught = e; }
    expect(caught?.cause?.code ?? caught?.code).toBe('22012');
    for (const k of ['watermark', 'alive', 'boundary', 'segments']) expect(done).toContain(k);
    expect((await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id=${id}`)[0].finalized_at).toBeNull();
    expect((await db.execute(sql`SELECT 1 AS ok`))[0].ok).toBe(1);
    expect((await flush(id, { transaction: (cb: any) => db.transaction(cb) })).billed).toBe(true);
  });
}
dbTest('a failed read does not end the flush while a sibling reply is outstanding', async () => {
  const id = await seed(), held = deferred();
  let settled = false, failedSibling = '';
  const pending = flush(id, { transaction: (cb: any) => db.transaction((tx) => cb(observing(tx, (k, q) => {
    // .then sends now: drizzle is lazy, so a mix would reorder the wire.
    const run = tx.execute(k === 'watermark' ? sql`SELECT 1/0` : q);
    if (k !== 'segments') return run.then((v) => v);
    return run.then(
      async (v) => { await held.promise; return v; },
      async (e) => { failedSibling = e?.cause?.code ?? e?.code; await held.promise; throw e; },
    );
  }))) }).then(() => { settled = true; }, () => { settled = true; });
  await Bun.sleep(50);
  const whileHeld = settled;
  held.resolve();
  await pending;
  expect(whileHeld).toBe(false);
  expect(settled).toBe(true);
  expect(failedSibling).toBe('25P02');
});
dbTest('denied generation try-lock drains but does not decode speculative post-lock reads', async () => {
  const id = await seed(), taken = deferred(), release = deferred();
  const writer = db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${BILLING_CONFIG_LOCK}))`);
    taken.resolve(); await release.promise;
  });
  await taken.promise;
  let read = 0;
  try {
    const result = await flush(id, { transaction: (cb: any) => db.transaction((tx) => cb(observing(tx, (k, q) =>
      tx.execute(q).then((v) => {
        if (k !== 'boundary' && k !== 'segments') return v;
        read++;
        return new Proxy([], { get(_t, p) { if (p === 'then') return undefined; throw new Error('decoded unprotected read'); } });
      })))) });
    expect(result.deferred).toBe(true); expect(read).toBe(2);
  } finally { release.resolve(); await writer; }
});
