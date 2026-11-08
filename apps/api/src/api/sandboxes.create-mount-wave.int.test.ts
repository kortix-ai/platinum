// The first mounted-create wave must contain BOTH volume routing and fresh
// template caps; one alone leaves the other's reply as a serial barrier.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { __resetBucketsForTest } from '../rateLimit';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { db } from '../db/client';
import { newVolumeId } from '../vol/paths';
import { templates } from '../db/schema';
import { K, setConfig } from '../config';
import * as service from '../vol/service';
import * as directory from '../vol/directory';
import * as mounts from '../vol/mounts';
import * as phaseClock from '../createPhaseClock';
import { sandboxesRoute } from './sandboxes';

const pg = intPg();
let org = '', tpl = '';
const tplIds: string[] = [];
const flags = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED];
let beforeFlags: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = (body: any, key?: string) => app.request('/v1/sandboxes', { method: 'POST',
  headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: JSON.stringify(body) });
const mounted = (template = tpl) => ({ template, cpu: 2, ram_mb: 512, disk_gb: 2,
  volumes: { '/a': { volume: 'wave-missing' }, '/b': { volume: 'wave-missing' } } });
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
const bounded = (p: Promise<unknown>) => Promise.race([p, Bun.sleep(2000).then(() => { throw new Error('read not reached'); })]);
async function template(name?: string) {
  const id = await makeTemplate(pg);
  tplIds.push(id);
  await pg`UPDATE templates SET org_id = ${org}, default_cpu = 2, name = ${name ?? id} WHERE id = ${id}`;
  return id;
}
let prevIpRate: string | undefined;
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); tpl = await template();
  // These creates are one burst, so the spawn rate limiter must not decide a test.
  prevIpRate = process.env.PT_SPAWN_RATE_PER_S;
  process.env.PT_SPAWN_RATE_PER_S = '0';
  beforeFlags = await pg`SELECT key, value FROM app_config WHERE key = ANY(${flags})`;
  for (const k of flags) await setConfig(k, true, 'mount-wave.int');
});
afterAll(async () => {
  if (prevIpRate === undefined) delete process.env.PT_SPAWN_RATE_PER_S; else process.env.PT_SPAWN_RATE_PER_S = prevIpRate;
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  for (const id of tplIds) await pg`DELETE FROM templates WHERE id = ${id}`;
  await cleanupOrg(pg, org);
  for (const k of flags) {
    const row = beforeFlags.find((r) => r.key === k);
    if (row) await setConfig(k, row.value, 'mount-wave.int.restore');
    else await pg`DELETE FROM app_config WHERE key = ${k}`;
  }
  await pg.end();
});

dbTest('[create-timing] says which of the two early reads went out', async () => {
  const real = phaseClock.createPhaseClock;
  const seen: string[] = [];
  const clock = spyOn(phaseClock, 'createPhaseClock').mockImplementation((...a: any[]) => {
    const c = (real as any)(...a), charge = c.charge.bind(c);
    return { ...c, charge: (name: string, ms: number) => { seen.push(name); charge(name, ms); } };
  });
  const caps = spyOn(mounts, 'templateVolumeSupport').mockResolvedValue(true);
  const resolve = spyOn(service, 'resolveVolume').mockResolvedValue(null);
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
  const marks = async (template: string) => {
    seen.length = 0;
    await create(mounted(template));
    return seen.filter((n) => n === 'mount_wave' || n === 'route_wave' || n === 'opening_wave');
  };
  try {
    expect(await marks(tpl)).toEqual(['mount_wave', 'route_wave']);
    regional.mockReturnValue(false);
    expect(await marks(tpl)).toEqual(['mount_wave']);
    regional.mockReturnValue(true);
    expect(await marks(await template('wave-by-name'))).toEqual(['mount_wave', 'route_wave']);
    expect(await marks('wave-by-name')).toEqual([]);
    seen.length = 0;
    await create({ ...mounted(tpl), volumes: { '/a': { volume: newVolumeId() } } });
    expect(seen.filter((n) => n.endsWith('_wave'))).toEqual(['mount_wave', 'route_wave', 'opening_wave']);
  } finally { clock.mockRestore(); caps.mockRestore(); resolve.mockRestore(); regional.mockRestore(); }
});

dbTest('caps and deduplicated org-scoped routing both start before the template reply', async () => {
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
  const gate = deferred(), entered = deferred();
  const select = db.select.bind(db);
  const held = spyOn(db, 'select').mockImplementation(((...args: any[]) => {
    const builder = (select as any)(...args), from = builder.from.bind(builder);
    builder.from = (table: any) => {
      const q = from(table);
      if (table === templates) {
        const then = q.then.bind(q);
        q.then = (yes: any, no: any) => then(async (rows: any) => {
          entered.resolve(); await gate.promise; return rows;
        }).then(yes, no);
      }
      return q;
    };
    return builder;
  }) as typeof db.select);
  const caps = spyOn(mounts, 'templateVolumeSupport').mockResolvedValue(true);
  const resolve = spyOn(service, 'resolveVolume').mockResolvedValue(null);
  const id = `tpl_missing_wave_${Date.now()}`;
  const pending = create(mounted(id));
  try {
    await bounded(entered.promise);
    expect(resolve.mock.calls).toEqual([[org, 'wave-missing']]);
    expect(caps.mock.calls).toEqual([[id]]);
  } finally { gate.resolve(); }
  try { expect((await pending).status).toBe(404); }
  finally { held.mockRestore(); caps.mockRestore(); resolve.mockRestore(); regional.mockRestore(); }
});

for (const which of ['caps', 'routing'] as const) {
  dbTest(`spec refusal drains an unused ${which} failure without changing error priority`, async () => {
    const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
    const gate = deferred(), entered = deferred();
    const block = async () => { entered.resolve(); await gate.promise; throw new Error('unused speculative failure'); };
    const caps = spyOn(mounts, 'templateVolumeSupport').mockImplementation(which === 'caps' ? block : async () => true);
    const resolve = spyOn(service, 'resolveVolume').mockImplementation(which === 'routing' ? block : async () => null);
    let done = false;
    const pending = Promise.resolve(create({ ...mounted(), cpu: 1 })).then((r) => { done = true; return r; });
    try {
      await bounded(entered.promise); await Bun.sleep(30); expect(done).toBe(false);
      gate.resolve(); const r = await pending;
      expect(r.status).toBe(400); expect(await r.text()).toContain('template minimum');
    } finally { gate.resolve(); await pending; caps.mockRestore(); resolve.mockRestore(); regional.mockRestore(); }
  });
}

dbTest('key mismatch drains both unused reads and keeps its original response', async () => {
  const key = `wave-conflict-${Date.now()}`;
  const sbx = await makeSandbox(pg, { orgId: org, templateId: tpl });
  await pg`INSERT INTO sandbox_idempotency_keys (org_id, actor_key, key, sandbox_id, request_hash)
    VALUES (${org}, 'org', ${key}, ${sbx}, 'other-hash')`;
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
  const gate = deferred(), capsEntered = deferred(), routingEntered = deferred();
  const caps = spyOn(mounts, 'templateVolumeSupport').mockImplementation(async () => { capsEntered.resolve(); await gate.promise; throw new Error('unused caps'); });
  const resolve = spyOn(service, 'resolveVolume').mockImplementation(async () => { routingEntered.resolve(); await gate.promise; throw new Error('unused routing'); });
  let done = false;
  const pending = Promise.resolve(create(mounted(), key)).then((r) => { done = true; return r; });
  try {
    await bounded(Promise.all([capsEntered.promise, routingEntered.promise])); await Bun.sleep(30); expect(done).toBe(false);
    gate.resolve(); const r = await pending;
    expect(r.status).toBe(422); expect(await r.text()).toContain('idempotency_key_reused');
  } finally { gate.resolve(); await pending; caps.mockRestore(); resolve.mockRestore(); regional.mockRestore(); }
});

// Real fresh caps reads, including when lookupTemplate itself is cache-hot.
dbTest('caps are fresh on every ID request, not the template lookup cache value', async () => {
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(false);
  const prep = spyOn(mounts, 'prepareMountSet').mockRejectedValue(new Error('preparation reached'));
  try {
    await pg`UPDATE templates SET guest_caps = ${pg.json([])}, guest_caps_at = now() WHERE id = ${tpl}`;
    let r = await create(mounted());
    expect(r.status).toBe(409); expect(await r.text()).toContain('template_lacks_volume_support');
    expect(prep).not.toHaveBeenCalled();
    await pg`UPDATE templates SET guest_caps = ${pg.json([mounts.GUEST_VOL_CAP])}, guest_caps_at = now() WHERE id = ${tpl}`;
    r = await create(mounted()); expect(r.status).toBe(500); expect(await r.text()).toContain('preparation reached');
    expect(prep).toHaveBeenCalledTimes(1);
  } finally { prep.mockRestore(); regional.mockRestore(); }
});

dbTest('deprecated ID redirect judges the sibling caps, not its early ID read', async () => {
  const name = `wave-redirect-${Date.now()}`;
  const old = await template(name);
  await pg`UPDATE templates SET state = 'deprecated' WHERE id = ${old}`;
  const newer = await template(name);
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(false);
  const caps = spyOn(mounts, 'templateVolumeSupport').mockImplementation(async (id) => id === old ? false : true);
  const prep = spyOn(mounts, 'prepareMountSet').mockRejectedValue(new Error('sibling preparation'));
  try {
    const r = await create(mounted(old)); expect(r.status).toBe(500); expect(await r.text()).toContain('sibling preparation');
    expect(caps.mock.calls).toEqual([[old], [newer]]);
  } finally { prep.mockRestore(); caps.mockRestore(); regional.mockRestore(); }
});

dbTest('by-name resolution retains the later caps read for the resolved ID', async () => {
  const name = `wave-name-${Date.now()}`, id = await template(name);
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(false);
  const caps = spyOn(mounts, 'templateVolumeSupport').mockResolvedValue(false);
  try {
    const r = await create(mounted(name)); expect(r.status).toBe(409); expect(await r.text()).toContain('template_lacks_volume_support');
    expect(caps.mock.calls).toEqual([[id]]);
  } finally { caps.mockRestore(); regional.mockRestore(); }
});

dbTest('a used caps error remains an error at the mount capability decision', async () => {
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(false);
  const caps = spyOn(mounts, 'templateVolumeSupport').mockRejectedValue(new Error('fresh caps unavailable'));
  const prep = spyOn(mounts, 'prepareMountSet');
  try {
    const r = await create(mounted()); expect(r.status).toBe(500); expect(await r.text()).toContain('fresh caps unavailable');
    expect(prep).not.toHaveBeenCalled();
  } finally { prep.mockRestore(); caps.mockRestore(); regional.mockRestore(); }
});

for (const body of [() => ({ ...mounted(), image: { base_image: 'alpine:latest' } }), () => ({ ...mounted('pt-base'), runtime: 'unknown-wave-runtime' }), () => ({ template: tpl, cpu: 1 })]) {
  dbTest('build-capable or unmounted request does not start the new wave', async () => {
    const caps = spyOn(mounts, 'templateVolumeSupport');
    const resolve = spyOn(service, 'resolveVolume');
    try { expect((await create(body())).status).toBe(400); expect(caps).not.toHaveBeenCalled(); expect(resolve).not.toHaveBeenCalled(); }
    finally { caps.mockRestore(); resolve.mockRestore(); }
  });
}

dbTest('private template refusal wins over both speculative failures and drains them', async () => {
  const foreign = await makeOrg(pg), id = await template();
  await pg`UPDATE templates SET org_id = ${foreign} WHERE id = ${id}`;
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
  const gate = deferred(), a = deferred(), b = deferred();
  const caps = spyOn(mounts, 'templateVolumeSupport').mockImplementation(async () => { a.resolve(); await gate.promise; throw new Error('private caps'); });
  const resolve = spyOn(service, 'resolveVolume').mockImplementation(async () => { b.resolve(); await gate.promise; throw new Error('private routing'); });
  const prep = spyOn(mounts, 'prepareMountSet');
  let done = false;
  const pending = Promise.resolve(create(mounted(id))).then((r) => { done = true; return r; });
  try {
    await bounded(Promise.all([a.promise, b.promise])); await Bun.sleep(30); expect(done).toBe(false);
    gate.resolve(); const r = await pending;
    expect(r.status).toBe(404); expect(await r.text()).not.toContain('private caps'); expect(prep).not.toHaveBeenCalled();
  } finally {
    gate.resolve(); await pending; caps.mockRestore(); resolve.mockRestore(); prep.mockRestore(); regional.mockRestore();
    await pg`UPDATE templates SET org_id = ${org} WHERE id = ${id}`; await cleanupOrg(pg, foreign);
  }
});

dbTest('used routing rejection retains its original error before preparation', async () => {
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
  const caps = spyOn(mounts, 'templateVolumeSupport').mockResolvedValue(true);
  const resolve = spyOn(service, 'resolveVolume').mockRejectedValue(new Error('routing original failure'));
  const prep = spyOn(mounts, 'prepareMountSet');
  try {
    const r = await create(mounted()); expect(r.status).toBe(500); expect(await r.text()).toContain('routing original failure');
    expect(prep).not.toHaveBeenCalled(); expect(resolve.mock.calls).toEqual([[org, 'wave-missing']]);
  } finally { prep.mockRestore(); caps.mockRestore(); resolve.mockRestore(); regional.mockRestore(); }
});

dbTest('mixed mounts start only the required routing read before spec refusal', async () => {
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
  const caps = spyOn(mounts, 'templateVolumeSupport').mockResolvedValue(true);
  const resolve = spyOn(service, 'resolveVolume').mockResolvedValue(null);
  try {
    const r = await create({ ...mounted(), cpu: 1, volumes: {
      '/a': { volume: 'required-wave' }, '/b': { volume: 'optional-wave', required: false },
    } });
    expect(r.status).toBe(400); expect(resolve.mock.calls).toEqual([[org, 'required-wave']]);
  } finally { caps.mockRestore(); resolve.mockRestore(); regional.mockRestore(); }
});

dbTest('a root volume create keeps the ordinary routing reads', async () => {
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
  const wave = spyOn(mounts, 'resolveMountVolumes');
  const caps = spyOn(mounts, 'templateVolumeSupport').mockResolvedValue(true);
  const resolve = spyOn(service, 'resolveVolume').mockResolvedValue(null);
  const vol = newVolumeId();
  try {
    expect((await create({ ...mounted(), cpu: 1, root_volume: true, volumes: { '/a': { volume: vol } } })).status).toBe(400);
    expect(resolve.mock.calls[0]).toEqual([org, vol]);
    expect(wave).not.toHaveBeenCalled();
  } finally { wave.mockRestore(); caps.mockRestore(); resolve.mockRestore(); regional.mockRestore(); }
});

dbTest('valid replay survives held failing caps and routing siblings', async () => {
  const { sha256hex } = await import('../idempotency');
  const idem = await import('../idempotency');
  let hash = '';
  const digest = spyOn(idem, 'sha256hex').mockImplementation((s) => { hash = sha256hex(s); return hash; });
  const key = `wave-replay-${Date.now()}`, sbx = await makeSandbox(pg, { orgId: org, templateId: tpl });
  await pg`INSERT INTO sandbox_idempotency_keys (org_id, actor_key, key, sandbox_id, request_hash)
    VALUES (${org}, 'org', ${key}, ${sbx}, 'other-hash')`;
  const regional = spyOn(directory, 'directoryMatters').mockReturnValue(false);
  const caps = spyOn(mounts, 'templateVolumeSupport').mockResolvedValue(true);
  try {
    expect((await create(mounted(), key)).status).toBe(422);
    await pg`UPDATE sandbox_idempotency_keys SET request_hash = ${hash}, response = ${pg.json({ marker: 'stored-replay' })}
      WHERE org_id = ${org} AND key = ${key}`;
    const gate = deferred(), a = deferred(), b = deferred();
    caps.mockImplementation(async () => { a.resolve(); await gate.promise; throw new Error('unused caps'); });
    regional.mockReturnValue(true);
    const resolve = spyOn(service, 'resolveVolume').mockImplementation(async () => { b.resolve(); await gate.promise; throw new Error('unused routing'); });
    let done = false;
    const pending = Promise.resolve(create(mounted(), key)).then((r) => { done = true; return r; });
    try {
      await bounded(Promise.all([a.promise, b.promise])); await Bun.sleep(30); expect(done).toBe(false);
      gate.resolve(); const r = await pending; expect(r.status).toBe(200);
      const body = await r.json() as any; expect(body.id).toBe(sbx); expect(body.replayed).toBe(true); expect(body.marker).toBe('stored-replay');
    } finally { gate.resolve(); await pending; resolve.mockRestore(); }
  } finally { digest.mockRestore(); caps.mockRestore(); regional.mockRestore(); }
});


for (const outcome of ['refusal', 'key-mismatch'] as const) {
  dbTest(`complete ID opening wave drains snapshot/affinity failure on ${outcome}`, async () => {
    __resetBucketsForTest(); // earlier wave cases intentionally exhaust the shared unknown-IP burst
    const id = newVolumeId(), key = `opening-${outcome}-${Date.now()}`;
    if (outcome === 'key-mismatch') {
      const sbx = await makeSandbox(pg, { orgId: org, templateId: tpl });
      await pg`INSERT INTO sandbox_idempotency_keys (org_id, actor_key, key, sandbox_id, request_hash)
        VALUES (${org}, 'org', ${key}, ${sbx}, 'other-hash')`;
    }
    const regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
    const gate = deferred(), entered = deferred();
    const real = db.select.bind(db);
    const hook = spyOn(db, 'select').mockImplementation(((fields: any) => {
      if (!fields?.departingMounts$) return real(fields);
      expect(fields.affinity$).toBeDefined();
      const block: any = new Proxy({}, { get(_t, k) {
        if (k === 'then') return (yes: any, no: any) => (async () => {
          entered.resolve(); await gate.promise; throw new Error('unused complete opening failure');
        })().then(yes, no);
        return () => block;
      }});
      return block;
    }) as any);
    const caps = spyOn(mounts, 'templateVolumeSupport').mockResolvedValue(true);
    let done = false;
    const body = { ...mounted(), cpu: outcome === 'refusal' ? 1 : 2, volumes: { '/data': { volume: id } } };
    const pending = Promise.resolve(create(body, outcome === 'key-mismatch' ? key : undefined)).then((r) => { done = true; return r; });
    try {
      await bounded(Promise.race([entered.promise, pending.then(async (r) => { throw new Error('early response: ' + r.status + ' ' + await r.clone().text()); })])); await Bun.sleep(20); expect(done).toBe(false);
      gate.resolve(); const r = await pending;
      expect(r.status).toBe(outcome === 'refusal' ? 400 : 422);
      expect(await r.text()).toContain(outcome === 'refusal' ? 'template minimum' : 'idempotency_key_reused');
    } finally { gate.resolve(); await pending; hook.mockRestore(); caps.mockRestore(); regional.mockRestore(); }
  });
}
