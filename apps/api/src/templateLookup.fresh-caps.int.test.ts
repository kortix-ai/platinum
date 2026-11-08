import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { lookupTemplate, lookupFreshTemplate, hasFreshTemplateObservation, TEMPLATE_OBSERVATION_REUSE_MS } from './templateLookup';
import { templates } from './db/schema';
import { db } from './db/client';
import * as lookup from './templateLookup';
import * as idem from './idempotency';
import { K, setConfig } from './config';
import * as mounts from './vol/mounts';
import { sandboxesRoute } from './api/sandboxes';

const pg = intPg();
let org = '', other = '';
const ids: string[] = [];
const boxes: string[] = [];
const auth = () => ({ role: 'org' as const, orgId: org, apiKeyId: null });
let seq = 0;
const name = () => `fresh-caps-${process.pid}-${++seq}`;
const flags = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED];
let saved: any[] = [];
let oldRate: string | undefined;
async function template(n = name(), owner = org) {
  const id = await makeTemplate(pg); ids.push(id);
  await pg`UPDATE templates SET org_id=${owner}, name=${n}, default_cpu=2, guest_caps=${pg.json([mounts.GUEST_VOL_CAP])}, guest_caps_at=now() WHERE id=${id}`;
  return { id, name: n };
}
async function negative(id: string) {
  await pg`UPDATE templates SET guest_caps=${pg.json(['exec'])}, guest_caps_at=now() WHERE id=${id}`;
}
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = (t: string, extra: any = {}) => app.request('/v1/sandboxes', { method: 'POST',
  headers: { 'content-type': 'application/json', 'idempotency-key': name() },
  body: JSON.stringify({ template: t, name: name(), cpu: 2, ram_mb: 512, disk_gb: 2, wait: false,
    volumes: { '/data': { volume: 'missing-fresh-caps' } }, ...extra }) });
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); other = await makeOrg(pg);
  oldRate = process.env.PT_SPAWN_RATE_PER_S; process.env.PT_SPAWN_RATE_PER_S = '0';
  saved = await pg`SELECT key,value FROM app_config WHERE key=ANY(${flags})`;
  for (const k of flags) await setConfig(k, true, 'fresh-caps');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  if (oldRate === undefined) delete process.env.PT_SPAWN_RATE_PER_S; else process.env.PT_SPAWN_RATE_PER_S = oldRate;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id=${org}`;
  await pg`DELETE FROM sandboxes WHERE id=ANY(${boxes})`;
  await pg`DELETE FROM templates WHERE id=ANY(${ids})`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  for (const k of flags) {
    const r = saved.find(r => r.key === k);
    if (r) await setConfig(k, r.value, 'fresh-caps-restore'); else await pg`DELETE FROM app_config WHERE key=${k}`;
  }
  await pg.end();
});

dbTest('fresh request bypasses warmed cache and never marks cached row as fresh', async () => {
  const t = await template();
  const cached = await lookupTemplate(t.name, auth());
  await negative(t.id);
  const fresh = await lookupFreshTemplate(t.name, auth());
  expect(fresh.guestCaps).toEqual(['exec']);
  expect(hasFreshTemplateObservation(fresh)).toBe(true);
  expect(hasFreshTemplateObservation(cached)).toBe(false);
  expect(await lookupTemplate(t.name, auth())).toBe(cached);
  expect(hasFreshTemplateObservation({ ...fresh })).toBe(false);
});
dbTest('observations expire and are never valid for arbitrary objects', async () => {
  const t = await template();
  const fresh = await lookupFreshTemplate(t.name, auth());
  expect(hasFreshTemplateObservation(fresh)).toBe(true);
  await Bun.sleep(TEMPLATE_OBSERVATION_REUSE_MS + 10);
  expect(hasFreshTemplateObservation(fresh)).toBe(false);
  expect(hasFreshTemplateObservation(null)).toBe(false);
});
dbTest('fresh lookup retains own-org precedence and prevents foreign-org lookup', async () => {
  const n = name(), own = await template(n), foreign = await template(n, other);
  expect((await lookupFreshTemplate(n, auth())).id).toBe(own.id);
  expect(await lookupFreshTemplate(foreign.id, auth())).toBeUndefined();
});
dbTest('deprecated redirect binds evidence to the actual resolved sibling', async () => {
  const t = await template();
  await pg`UPDATE templates SET state='deprecated' WHERE id=${t.id}`;
  const sibling = await template(t.name);
  await negative(sibling.id);
  const fresh = await lookupFreshTemplate(t.id, auth());
  expect(fresh.id).toBe(sibling.id);
  expect(fresh.guestCaps).toEqual(['exec']);
  expect(hasFreshTemplateObservation(fresh)).toBe(true);
});
dbTest('mounted keyed name refuses fresh negative caps despite positive cached template', async () => {
  const t = await template(); await lookupTemplate(t.name, auth()); await negative(t.id);
  const caps = spyOn(mounts, 'templateVolumeSupport');
  try {
    const r = await create(t.name);
    expect(r.status).toBe(409); expect((await r.json() as any).code).toBe('template_lacks_volume_support');
    expect(caps).not.toHaveBeenCalled();
  } finally { caps.mockRestore(); }
});
dbTest('fresh positive ignores negative cached caps and reaches original mount refusal', async () => {
  const t = await template(); await negative(t.id); await lookupTemplate(t.name, auth());
  await pg`UPDATE templates SET guest_caps=${pg.json([mounts.GUEST_VOL_CAP])}, guest_caps_at=now() WHERE id=${t.id}`;
  const caps = spyOn(mounts, 'templateVolumeSupport');
  try {
    const r = await create(t.name), body = await r.json() as any;
    expect(r.status).toBe(404); expect(body.code).not.toBe('template_lacks_volume_support');
    expect(caps).not.toHaveBeenCalled();
  } finally { caps.mockRestore(); }
});
dbTest('slow lookup reply requires ordinary fresh caps query', async () => {
  const t = await template();
  // Freshness is measured from dispatch, not when the reply is received.
  const select = db.select.bind(db);
  const held = spyOn(db, 'select').mockImplementation(((...args: any[]) => {
    const b = (select as any)(...args), from = b.from.bind(b);
    b.from = (table: any) => {
      const q = from(table);
      if (table === templates && !args[0]?.caps) {
        const limit = q.limit.bind(q);
        q.limit = (...ns: any[]) => {
          const limited = limit(...ns), then = limited.then.bind(limited);
          limited.then = (ok: any, bad: any) => then(async (rows: any) => { await Bun.sleep(TEMPLATE_OBSERVATION_REUSE_MS + 25); return rows; }).then(ok, bad);
          return limited;
        };
      }
      return q;
    };
    return b;
  }) as any);
  const caps = spyOn(mounts, 'templateVolumeSupport').mockResolvedValue(false);
  try {
    const r = await create(t.name); expect(r.status).toBe(409);
    expect(caps).toHaveBeenCalledWith(t.id);
  } finally { held.mockRestore(); caps.mockRestore(); }
});
dbTest('earlier spec refusal still wins over negative caps', async () => {
  const t = await template(); await negative(t.id);
  const r = await create(t.name, { cpu: 1 });
  expect(r.status).toBe(400); expect((await r.json() as any).code).not.toBe('template_lacks_volume_support');
});

for (const replay of [true, false]) {
  dbTest(`unused fresh lookup drains rejection without changing ${replay ? 'replay' : 'key mismatch'}`, async () => {
    const t = await template(), key = name(), box = await makeSandbox(pg, { orgId: org, templateId: t.id }); boxes.push(box);
    const body = { template: t.name, name: name(), cpu: 2, ram_mb: 512, disk_gb: 2, wait: false,
      volumes: { '/data': { volume: 'missing-fresh-caps' } } };
    const request = () => app.request('/v1/sandboxes', { method: 'POST', headers: {
      'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body) });
    await pg`INSERT INTO sandbox_idempotency_keys (org_id,actor_key,key,sandbox_id,request_hash)
      VALUES (${org},'org',${key},${box},'mismatch')`;
    if (replay) {
      let hash = ''; const digest = idem.sha256hex;
      const capture = spyOn(idem, 'sha256hex').mockImplementation(s => { hash = digest(s); return hash; });
      try { expect((await request()).status).toBe(422); } finally { capture.mockRestore(); }
      await pg`UPDATE sandbox_idempotency_keys SET request_hash=${hash} WHERE org_id=${org} AND key=${key}`;
    }
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(r => { release = r; }), started = new Promise<void>(r => { entered = r; });
    const held = spyOn(lookup, 'lookupFreshTemplate').mockImplementation(async () => { entered(); await gate; throw new Error('unused lookup'); });
    let done = false;
    const pending = Promise.resolve(request()).then(r => { done = true; return r; });
    try {
      await started; await Bun.sleep(20); expect(done).toBe(false);
      release(); const r = await pending; expect(r.status).toBe(replay ? 200 : 422);
      if (replay) expect((await r.json() as any).replayed).toBe(true);
      else expect((await r.json() as any).code).toBe('idempotency_key_reused');
    } finally { release(); await pending; held.mockRestore(); }
  });
}
dbTest('name rebuild uses new resolved caps rather than warmed old row', async () => {
  const old = await template(); await lookupTemplate(old.name, auth());
  await pg`UPDATE templates SET state='deprecated' WHERE id=${old.id}`;
  const current = await template(old.name); await negative(current.id);
  const caps = spyOn(mounts, 'templateVolumeSupport');
  try {
    const r = await create(old.name); expect(r.status).toBe(409);
    expect((await r.json() as any).template_id).toBe(current.id);
    expect(caps).not.toHaveBeenCalled();
  } finally { caps.mockRestore(); }
});
dbTest('unkeyed names, unmounted names and explicit IDs do not use fresh-name path', async () => {
  const t = await template();
  const fresh = spyOn(lookup, 'lookupFreshTemplate');
  const caps = spyOn(mounts, 'templateVolumeSupport').mockResolvedValue(false);
  try {
    expect((await app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ template: t.name, volumes: { '/data': { volume: 'missing-fresh-caps' } } }) })).status).toBe(409);
    expect((await create(t.name, { volumes: undefined, cpu: 1 })).status).toBe(400);
    expect((await create(t.id)).status).toBe(409);
    expect(fresh).not.toHaveBeenCalled();
    expect(caps).toHaveBeenCalledWith(t.id);
  } finally { fresh.mockRestore(); caps.mockRestore(); }
});
