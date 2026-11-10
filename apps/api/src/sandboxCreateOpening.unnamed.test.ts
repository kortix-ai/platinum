import { expect, test } from 'bun:test';
import { createCreateOpeningStore, CREATE_OPENING_REUSE_MS } from './sandboxCreateOpening';

const org = 'org_unnamed_opening', raw = { template: 'tpl_explicit' };
const request = (body: any = raw, keyed = false) => new Request('http://local/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(keyed ? { 'idempotency-key': 'unnamed-key' } : {}) },
  body: JSON.stringify(body),
});
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { resolve, promise }; };

test('unnamed explicit native id dispatches bounded template and credit opening before either answers', async () => {
  const held = deferred<any>(); const calls: string[] = [];
  const s = createCreateOpeningStore(async (key, auth) => {
    calls.push('template'); expect(key).toBe(raw.template); expect(auth).toMatchObject({ role: 'org', orgId: org }); return held.promise;
  }, async () => { calls.push('credit'); return held.promise; }, undefined, undefined, () => true);
  const r = request(); s.prefetch(r, org, ['sandboxes:write']); s.prefetch(r, org);
  expect(await r.json()).toEqual(raw);
  const hit = await s.consume(r, org, raw); expect(hit).toBeDefined();
  expect(calls).toEqual(['template', 'credit']);
  held.resolve(null); expect(await hit!.template()).toBeNull(); expect(await hit!.credit()).toBeNull();
  expect(await s.consume(r, org, raw)).toBeUndefined();
});

for (const [label, body, keyed] of [
  ['name lookup', { template: 'named-template' }, false],
  ['default', { template: 'pt-base' }, false],
  ['alias', { templateID: raw.template }, false],
  ['image', { ...raw, image: { dockerfile: 'FROM busybox' } }, false],
  ['keyed', raw, true],
  ['blank name', { ...raw, name: '' }, false],
  ['null name', { ...raw, name: null }, false],
  ['numeric name', { ...raw, name: 123 }, false],
  ['mount', { ...raw, volumes: { '/data': { volume: 'vol_test' } } }, false],
  ['root volume', { ...raw, root_volume: 'vol_test' }, false],
  ['legacy volumes', { ...raw, volume_ids: ['vol_test'] }, false],
] as const) test(`unnamed ${label} stays on ordinary handler path`, async () => {
  let calls = 0;
  const s = createCreateOpeningStore(async () => { calls++; return null; }, async () => { calls++; return null; }, undefined, undefined, () => true);
  const r = request(body, keyed); s.prefetch(r, org, ['*'], 'validated-key');
  expect(await s.consume(r, org, body as any, 'validated-key')).toBeUndefined(); expect(calls).toBe(0);
});

for (const scopes of [['sandboxes:read'], ['sandboxes:write', 'sandbox:sbx_confined']]) test(`unnamed scope ${scopes} never speculates`, async () => {
  let calls = 0;
  const s = createCreateOpeningStore(async () => { calls++; return null; }, async () => { calls++; return null; }, undefined, undefined, () => true);
  const r = request(); s.prefetch(r, org, scopes);
  expect(await s.consume(r, org, raw)).toBeUndefined(); expect(calls).toBe(0);
});

test('unnamed budget, org identity, shape identity and deadline remain authoritative', async () => {
  let clock = 0, calls = 0, allowed = false;
  const s = createCreateOpeningStore(async () => { calls++; return null; }, async () => null, () => clock, undefined, () => allowed);
  let r = request(); s.prefetch(r, org); expect(await s.consume(r, org, raw)).toBeUndefined(); expect(calls).toBe(0);
  allowed = true;
  r = request(); s.prefetch(r, org); expect(await s.consume(r, 'other-org', raw)).toBeUndefined(); expect(calls).toBe(1);
  r = request(); s.prefetch(r, org); expect(await s.consume(r, org, { ...raw, name: 'now-named' })).toBeUndefined(); expect(calls).toBe(2);
  r = request(); s.prefetch(r, org); await r.json(); await Bun.sleep(0); clock = CREATE_OPENING_REUSE_MS;
  expect(await s.consume(r, org, raw)).toBeUndefined(); expect(calls).toBe(3);
});

test('unnamed slow template answer expires and rereads at the original lookup gate', async () => {
  let clock = 0, calls = 0; const held = deferred<any>();
  const fresh = { id: 'tpl_fresh' };
  const s = createCreateOpeningStore(async () => ++calls === 1 ? held.promise : fresh, async () => null, () => clock, undefined, () => true);
  const r = request(); s.prefetch(r, org); const hit = await s.consume(r, org, raw); expect(hit).toBeDefined();
  const answer = hit!.template(); clock = CREATE_OPENING_REUSE_MS; held.resolve({ id: 'tpl_stale' });
  expect(await answer).toBe(fresh); expect(calls).toBe(2);
});
