// Named keyed templates may carry volume routing reads, not speculative writes.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { db } from '../db/client';
import { templates } from '../db/schema';
import { K, setConfig } from '../config';
import { __resetBucketsForTest } from '../rateLimit';
import { newVolumeId } from '../vol/paths';
import * as service from '../vol/service';
import * as directory from '../vol/directory';
import * as mounts from '../vol/mounts';
import * as idem from '../idempotency';
import { sandboxesRoute } from './sandboxes';
const pg = intPg();
let org = '', tpl = '', name = '', seq = 0;
let oldFlags: any[] = [];
const flags = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const body = (volume = 'named-opening-missing') => ({ template: name, cpu: 1, ram_mb: 512, disk_gb: 2, volumes: { '/data': { volume } } });
const create = (b: any, key: string | null = `named-opening-${process.pid}-${++seq}`) => {
  __resetBucketsForTest();
  return app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: JSON.stringify(b) });
};
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
const bounded = (p: Promise<unknown>) => Promise.race([p, Bun.sleep(2000).then(() => { throw new Error('opening read not reached'); })]);
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); tpl = await makeTemplate(pg); name = `named-opening-${process.pid}-${Date.now()}`;
  await pg`UPDATE templates SET org_id = ${org}, name = ${name}, default_cpu = 2 WHERE id = ${tpl}`;
  oldFlags = await pg`SELECT key, value FROM app_config WHERE key = ANY(${flags})`;
  for (const k of flags) await setConfig(k, true, 'named-opening.test');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, org);
  for (const k of flags) { const row = oldFlags.find((r) => r.key === k); if (row) await setConfig(k, row.value, 'named-opening.restore'); else await pg`DELETE FROM app_config WHERE key = ${k}`; }
  await pg.end();
});

dbTest('named keyed routing starts before template reply, uses org scope and deduplicates', async () => {
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
  const gate = deferred(), entered = deferred();
  const real = db.select.bind(db);
  const held = spyOn(db, 'select').mockImplementation(((...args: any[]) => {
    const builder = (real as any)(...args), from = builder.from.bind(builder);
    builder.from = (table: any) => { const q = from(table); if (table === templates) { const then = q.then.bind(q); q.then = (yes: any, no: any) => then(async (rows: any) => { entered.resolve(); await gate.promise; return rows; }).then(yes, no); } return q; };
    return builder;
  }) as typeof db.select);
  const resolve = spyOn(service, 'resolveVolume').mockResolvedValue(null);
  const caps = spyOn(mounts, 'templateVolumeSupport');
  const b = body(); b.template = `missing-named-opening-${Date.now()}`;
  const pending = create({ ...b, volumes: { ...b.volumes, '/other': { volume: 'named-opening-missing' } } });
  try { await bounded(entered.promise); expect(resolve.mock.calls).toEqual([[org, 'named-opening-missing']]); expect(caps).not.toHaveBeenCalled(); }
  finally { gate.resolve(); await pending; held.mockRestore(); resolve.mockRestore(); caps.mockRestore(); regional.mockRestore(); }
});

for (const mode of ['refusal', 'mismatch', 'private', 'replay'] as const) {
  dbTest(`named keyed ${mode} keeps response precedence and drains unused routing failure`, async () => {
    const b = body(), key = `named-${mode}-${Date.now()}`;
    const sbx = mode === 'mismatch' || mode === 'replay' ? await makeSandbox(pg, { orgId: org, templateId: tpl }) : null;
    if (sbx) {
      // Capture the route's canonical fingerprint without duplicating its defaults.
      const digest = idem.sha256hex; let hash = '';
      const hook = spyOn(idem, 'sha256hex').mockImplementation((s) => { hash = digest(s); return hash; });
      await pg`INSERT INTO sandbox_idempotency_keys (org_id, actor_key, key, sandbox_id, request_hash) VALUES (${org}, 'org', ${key}, ${sbx}, 'mismatch')`;
      try { expect((await create(b, key)).status).toBe(422); } finally { hook.mockRestore(); }
      if (mode === 'replay') await pg`UPDATE sandbox_idempotency_keys SET request_hash = ${hash}, response = ${pg.json({ marker: 'stored' })} WHERE org_id = ${org} AND key = ${key}`;
    }
    const foreign = mode === 'private' ? await makeOrg(pg) : null;
    const privateTpl = foreign ? await makeTemplate(pg) : null;
    if (privateTpl) {
      b.template = `private-named-opening-${Date.now()}`;
      await pg`UPDATE templates SET org_id = ${foreign}, name = ${b.template} WHERE id = ${privateTpl}`;
    }
    const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
    const gate = deferred(), entered = deferred();
    const resolve = spyOn(service, 'resolveVolume').mockImplementation(async () => { entered.resolve(); await gate.promise; throw new Error('unused named routing'); });
    const prep = spyOn(mounts, 'prepareMountSet');
    let done = false;
    const pending = Promise.resolve(create(b, key)).then((r) => { done = true; return r; });
    try {
      await bounded(entered.promise); await Bun.sleep(20); expect(done).toBe(false);
      gate.resolve(); const r = await pending;
      expect(r.status).toBe(mode === 'refusal' ? 400 : mode === 'mismatch' ? 422 : mode === 'private' ? 404 : 200);
      const text = await r.text(); expect(text).not.toContain('unused named routing');
      if (mode === 'replay') { expect(JSON.parse(text).replayed).toBe(true); expect(JSON.parse(text).marker).toBe('stored'); }
      expect(prep).not.toHaveBeenCalled();
    } finally {
      gate.resolve(); await pending; resolve.mockRestore(); prep.mockRestore(); regional.mockRestore();
      if (foreign) { await pg`DELETE FROM templates WHERE id = ${privateTpl}`; await cleanupOrg(pg, foreign); }
    }
  });
}

dbTest('named keyed explicit IDs start complete affinity snapshot and drain it on refusal', async () => {
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
  const real = db.select.bind(db), gate = deferred(), entered = deferred();
  const held = spyOn(db, 'select').mockImplementation(((fields: any) => {
    if (!fields?.departingMounts$) return real(fields);
    expect(fields.affinity$).toBeDefined();
    const q: any = new Proxy({}, { get(_t, k) { if (k === 'then') return (yes: any, no: any) => (async () => { entered.resolve(); await gate.promise; throw new Error('unused named snapshot'); })().then(yes, no); return () => q; } });
    return q;
  }) as any);
  let done = false;
  const pending = Promise.resolve(create(body(newVolumeId()))).then((r) => { done = true; return r; });
  try { await bounded(entered.promise); await Bun.sleep(20); expect(done).toBe(false); gate.resolve(); expect((await pending).status).toBe(400); }
  finally { gate.resolve(); await pending; held.mockRestore(); regional.mockRestore(); }
});

dbTest('mixed named mounts speculate only required routing inputs', async () => {
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
  const resolve = spyOn(service, 'resolveVolume').mockResolvedValue(null);
  try { expect((await create({ ...body(), volumes: { '/a': { volume: 'required-named' }, '/b': { volume: 'optional-named', required: false } } })).status).toBe(400); expect(resolve.mock.calls).toEqual([[org, 'required-named']]); }
  finally { resolve.mockRestore(); regional.mockRestore(); }
});

for (const which of ['unkeyed', 'image', 'default', 'single-region'] as const) {
  dbTest(`${which} request retains ordinary named routing path`, async () => {
    const regional = spyOn(directory, 'directoryMatters').mockReturnValue(which !== 'single-region');
    const resolve = spyOn(service, 'resolveVolume').mockResolvedValue(null);
    const b: any = body(); if (which === 'image') b.image = { base_image: 'alpine:latest' }; if (which === 'default') { b.template = 'pt-base'; b.runtime = 'unknown-named-opening'; }
    try { await create(b, which === 'unkeyed' ? null : undefined); expect(resolve).not.toHaveBeenCalled(); }
    finally { resolve.mockRestore(); regional.mockRestore(); }
  });
}
