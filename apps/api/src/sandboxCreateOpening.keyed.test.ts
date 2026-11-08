import { expect, test, spyOn } from 'bun:test';
import { createCreateOpeningStore, CREATE_OPENING_REUSE_MS } from './sandboxCreateOpening';
import * as config from './config';
import { __resetBucketsForTest, __hasBucketForTest } from './rateLimit';
const raw = { template: 'named', name: 'box' }, org = 'org_open', actor = 'key_valid', key = 'opening-valid-key';
const req = (k = key) => new Request('http://local/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': k }, body: JSON.stringify(raw) });
const deferred = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { resolve, promise }; };
const make = (replay: any, now?: () => number, read: any = async () => ({ id: 'tpl_test' }), credit: any = async () => null) => createCreateOpeningStore(read, credit, now, undefined, () => true, replay);
test('keyed template, credit and actor/org-scoped replay leave together before any answer', async () => {
  const held = deferred<any>(), sent = deferred<void>(); const calls: string[] = [];
  const s = make(async (...args: any[]) => { expect(args).toEqual([org, actor, key]); calls.push('replay'); sent.resolve(); return held.promise; }, undefined,
    async () => { calls.push('template'); return held.promise; }, async () => { calls.push('credit'); return held.promise; });
  const r = req(); s.prefetch(r, org, ['*'], actor); await sent.promise;
  expect(calls).toEqual(['template', 'credit', 'replay']); expect(await r.json()).toEqual(raw);
  const hit = await s.consume(r, org, raw, actor); expect(hit).toBeDefined();
  const row: any = { sandboxId: 'sbx_winner' }; held.resolve(row);
  expect(await hit!.replay!()).toBe(row); expect(await s.consume(r, org, raw, actor)).toBeUndefined();
});
for (const mismatch of ['org', 'actor', 'template'] as const) test(`keyed ${mismatch} mismatch discards without reuse`, async () => {
  const s = make(async () => undefined), r = req(); s.prefetch(r, org, ['*'], actor);
  expect(await s.consume(r, mismatch === 'org' ? 'org_other' : org, mismatch === 'template' ? { ...raw, template: 'other' } : raw, mismatch === 'actor' ? 'key_other' : actor)).toBeUndefined();
  expect(await s.consume(r, org, raw, actor)).toBeUndefined();
});
for (const mode of ['missing-actor', 'invalid-key', 'confined', 'no-write'] as const) test(`${mode} dispatches no keyed speculation`, async () => {
  let n = 0; const s = make(async () => { n++; }); const r = req(mode === 'invalid-key' ? 'x' : key);
  s.prefetch(r, org, mode === 'confined' ? ['sandbox:sbx_x', 'sandboxes:write'] : mode === 'no-write' ? ['sandboxes:read'] : ['*'], mode === 'missing-actor' ? undefined : actor);
  expect(await s.consume(r, org, raw, actor)).toBeUndefined(); expect(n).toBe(0);
});
for (const initial of ['miss', 'hit', 'error'] as const) test(`expiry while replay pending refreshes ${initial} at original gate`, async () => {
  let clock = 0, n = 0; const held = deferred<any>(), sent = deferred<void>(); const fresh: any = { sandboxId: 'sbx_new' };
  const s = make(async () => { n++; if (n > 1) return fresh; sent.resolve(); const v = await held.promise; if (initial === 'error') throw new Error('old'); return v; }, () => clock);
  const r = req(); s.prefetch(r, org, ['*'], actor); await sent.promise;
  const hit = await s.consume(r, org, raw, actor); const p = hit!.replay!(); clock = CREATE_OPENING_REUSE_MS;
  held.resolve(initial === 'hit' ? { sandboxId: 'sbx_old' } : undefined); expect(await p).toBe(fresh); expect(n).toBe(2);
});
test('expiry before consumption drops entire keyed opening', async () => {
  let clock = 0; const sent = deferred<void>(); const s = make(async () => { sent.resolve(); }, () => clock);
  const r = req(); s.prefetch(r, org, ['*'], actor); await sent.promise; clock = CREATE_OPENING_REUSE_MS;
  expect(await s.consume(r, org, raw, actor)).toBeUndefined();
});
for (const sync of [true, false]) test(`unused ${sync ? 'sync' : 'async'} replay failure is captured, raised only on demand`, async () => {
  const error = new Error('replay failed'); const s = make(() => { if (sync) throw error; return Promise.reject(error); });
  const r = req(); s.prefetch(r, org, ['*'], actor); const hit = await s.consume(r, org, raw, actor); await Bun.sleep(0);
  await expect(hit!.replay!()).rejects.toBe(error);
});
test('two actors with identical key text never share a request-local answer', async () => {
  const s = make(async (_o: string, a: string) => ({ sandboxId: a })), a = req(), b = req();
  s.prefetch(a, org, ['*'], actor); s.prefetch(b, org, ['*'], 'key_second');
  expect(await (await s.consume(a, org, raw, actor))!.replay!()).toMatchObject({ sandboxId: actor });
  expect(await (await s.consume(b, org, raw, 'key_second'))!.replay!()).toMatchObject({ sandboxId: 'key_second' });
});

test('production admission bounds keyed held reads without consuming spawn buckets; kill switch falls back', async () => {
  __resetBucketsForTest(); const enabled = spyOn(config, 'cfgBool').mockReturnValue(true), limits = spyOn(config, 'cfgNumber').mockReturnValue(20);
  const held = deferred<any>(); let templates = 0, credits = 0, replays = 0;
  const s = createCreateOpeningStore(async () => { templates++; return held.promise; }, async () => { credits++; return held.promise; }, undefined, undefined, undefined,
    async () => { replays++; return held.promise; });
  try {
    for (let i = 0; i < 5; i++) { const r = req(); s.prefetch(r, org, ['*'], actor); const hit = await s.consume(r, org, raw, actor); expect(!!hit).toBe(i < 2); }
    expect([templates, credits, replays]).toEqual([2, 2, 2]); expect(__hasBucketForTest(`spawn-org:${org}`)).toBe(false);
    enabled.mockReturnValue(false); const r = req(); s.prefetch(r, 'org_fresh', ['*'], actor); expect(await s.consume(r, 'org_fresh', raw, actor)).toBeUndefined();
    expect([templates, credits, replays]).toEqual([2, 2, 2]);
  } finally { held.resolve(undefined); enabled.mockRestore(); limits.mockRestore(); __resetBucketsForTest(); }
});
