import { expect, test, spyOn } from 'bun:test';
import * as config from './config';
import { __resetBucketsForTest } from './rateLimit';
import { createCreateOpeningStore, CREATE_OPENING_BODY_MAX, CREATE_OPENING_REUSE_MS } from './sandboxCreateOpening';
const org = 'org_open', raw = { template: 'named-template', name: 'named-box' };
const row = { id: 'tpl_open', orgId: org };
const req = (body: any = raw, path = '/v1/sandboxes', headers: Record<string, string> = {}, method = 'POST') =>
  new Request('http://local' + path, { method, headers: { 'content-type': 'application/json', ...headers },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
const deferred = <T>() => { let resolve!: (x: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const store = (read: any = async () => row, credit: any = async () => null, now?: () => number, wall?: () => number) => createCreateOpeningStore(read, credit, now, wall, () => true);
test('bounded clone leaves original body untouched; one wave and one consumption per request', async () => {
  let rows = 0, credits = 0;
  const s = store(async (key: any, auth: any) => { rows++; expect(key).toBe(raw.template); expect(auth).toMatchObject({ orgId: org, role: 'org' }); return row; }, async () => { credits++; return null; });
  const r = req(); s.prefetch(r, org); s.prefetch(r, org);
  expect(await r.json()).toEqual(raw);
  const hit = await s.consume(r, org, raw);
  expect(await hit?.template()).toBe(row); expect(await hit?.credit()).toBeNull();
  expect([rows, credits]).toEqual([1, 1]); expect(await s.consume(r, org, raw)).toBeUndefined();
  expect(await s.consume(req(), org, raw)).toBeUndefined();
});
for (const [label, body] of Object.entries({ absent: {}, default: { ...raw, template: 'pt-base' }, image: { ...raw, image: {} }, unnamed: { template: raw.template }, alias: { templateID: raw.template, name: raw.name }, array: [], malformed: '{', numeric: { ...raw, template: 2 }, oversized: JSON.stringify({ ...raw, metadata: 'x'.repeat(CREATE_OPENING_BODY_MAX) }) })) {
  test(`${label} body never dispatches an opening`, async () => {
    let calls = 0; const s = store(async () => { calls++; return row; }); const r = req(body);
    s.prefetch(r, org); expect(await s.consume(r, org, raw)).toBeUndefined(); expect(calls).toBe(0);
  });
}
for (const [label, r] of [
  ['keyed', () => req(raw, undefined, { 'idempotency-key': 'existing-key' })],
  ['get', () => req(raw, undefined, {}, 'GET')], ['suffix', () => req(raw, '/v1/sandboxes/')],
  ['compat', () => req(raw, '/compat/sandboxes')], ['nested', () => req(raw, '/v1/sandboxes/sbx_x/start')],
  ['content-type', () => req(raw, undefined, { 'content-type': 'text/plain' })],
  ['declared-large', () => req(raw, undefined, { 'content-length': String(CREATE_OPENING_BODY_MAX + 1) })],
  ['bad-length', () => req(raw, undefined, { 'content-length': 'bad' })],
] as const) test(`${label} request never dispatches`, async () => {
  let calls = 0; const s = store(async () => { calls++; return row; }); const request = r();
  s.prefetch(request, org); expect(await s.consume(request, org, raw)).toBeUndefined(); expect(calls).toBe(0);
});
for (const mismatch of ['org', 'template'] as const) test(`${mismatch} mismatch discards rather than shares`, async () => {
  const s = store(); const r = req(); s.prefetch(r, org);
  expect(await s.consume(r, mismatch === 'org' ? 'other' : org, mismatch === 'template' ? { ...raw, template: 'other' } : raw)).toBeUndefined();
  expect(await s.consume(r, org, raw)).toBeUndefined();
});
test('template and credit dispatch together; consume credit only on demand', async () => {
  const template = deferred<any>(), credit = deferred<any>(), reached = deferred<void>(); let creditSent = false;
  const s = store(() => { reached.resolve(); return template.promise; }, () => { creditSent = true; return credit.promise; });
  const r = req(); s.prefetch(r, org); await reached.promise; expect(creditSent).toBe(true);
  const hit = await s.consume(r, org, raw); expect(hit).toBeDefined();
  template.resolve(row); expect(await hit?.template()).toBe(row);
  credit.resolve('insufficient_credits'); expect(await hit?.credit()).toBe('insufficient_credits');
});
test('expiry before consumption discards; expiry while template reply pending reloads', async () => {
  let clock = 0, reads = 0; const held = deferred<any>(), reached = deferred<void>();
  const s = store(() => { reads++; reached.resolve(); return reads === 1 ? held.promise : Promise.resolve(row); }, undefined, () => clock);
  const r = req(); s.prefetch(r, org); await reached.promise; clock = CREATE_OPENING_REUSE_MS;
  expect(await s.consume(r, org, raw)).toBeUndefined(); held.resolve(row);
  clock = 0; const reply = deferred<any>(), started = deferred<void>(); let n = 0;
  const s2 = store(() => { n++; started.resolve(); return n === 1 ? reply.promise : Promise.resolve(row); }, undefined, () => clock);
  const r2 = req(); s2.prefetch(r2, org); await started.promise;
  const hit = await s2.consume(r2, org, raw); const p = hit!.template();
  clock = CREATE_OPENING_REUSE_MS; reply.resolve({ id: 'stale' }); expect(await p).toBe(row); expect(n).toBe(2);
});
for (const sync of [false, true]) test(`unused ${sync ? 'sync' : 'async'} failures are captured; judged only on demand`, async () => {
  const err = new Error('template failed'), creditErr = new Error('credit failed');
  const s = store(() => { if (sync) throw err; return Promise.reject(err); }, () => { if (sync) throw creditErr; return Promise.reject(creditErr); });
  const r = req(); s.prefetch(r, org); const hit = await s.consume(r, org, raw); await Bun.sleep(0);
  await expect(hit!.template()).rejects.toBe(err); await expect(hit!.credit()).rejects.toBe(creditErr);
});
test('slow stream times out without consuming/cancelling original body', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>; let reads = 0;
  const r = new Request('http://local/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: new ReadableStream({ start(c) { controller = c; } }), duplex: 'half' } as any);
  const s = store(async () => { reads++; return row; }); s.prefetch(r, org);
  expect(await s.consume(r, org, raw)).toBeUndefined(); expect(reads).toBe(0);
  controller.enqueue(new TextEncoder().encode(JSON.stringify(raw))); controller.close(); expect(await r.json()).toEqual(raw);
});
for (const scopes of [['sandboxes:read'], ['templates:write'], ['sandbox:sbx_confined']]) test(`unauthorized or confined ${scopes} never dispatches`, async () => {
  let calls = 0; const s = store(async () => { calls++; return row; }); const r = req();
  s.prefetch(r, org, scopes); expect(await s.consume(r, org, raw)).toBeUndefined(); expect(calls).toBe(0);
});
test('read budget miss falls back without SQL or changing the create body', async () => {
  let calls = 0;
  const s = createCreateOpeningStore(async () => { calls++; return row; }, async () => { calls++; return null; }, undefined, undefined, () => false);
  const r = req(); s.prefetch(r, org); expect(await s.consume(r, org, raw)).toBeUndefined(); expect(calls).toBe(0); expect(await r.json()).toEqual(raw);
});
test('oversize chunked clone is bounded while original full body remains readable', async () => {
  const big = { ...raw, envVars: { DATA: 'x'.repeat(CREATE_OPENING_BODY_MAX * 2) } };
  const bytes = new TextEncoder().encode(JSON.stringify(big)); let calls = 0;
  const r = new Request('http://local/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 4096) c.enqueue(bytes.slice(i, i + 4096)); c.close(); } }), duplex: 'half' } as any);
  const s = store(async () => { calls++; return row; }); s.prefetch(r, org);
  expect(await s.consume(r, org, raw)).toBeUndefined(); expect(calls).toBe(0); expect(await r.json()).toEqual(big);
});
test('concurrent request identities retain separate template and credit answers', async () => {
  const s = store(async (key: string) => ({ id: key })); const a = req(), b = req({ ...raw, template: 'second' });
  s.prefetch(a, org); s.prefetch(b, org);
  expect(await (await s.consume(b, org, { ...raw, template: 'second' }))?.template()).toEqual({ id: 'second' });
  expect(await (await s.consume(a, org, raw))?.template()).toEqual({ id: raw.template });
});

test('production speculation budget caps per-org SQL; kill switch disables speculation', async () => {
  __resetBucketsForTest(); let calls = 0;
  const enabled = spyOn(config, 'cfgBool').mockReturnValue(true);
  const limits = spyOn(config, 'cfgNumber').mockReturnValue(20);
  const s = createCreateOpeningStore(async () => { calls++; return row; }, async () => null);
  try {
    for (let i = 0; i < 5; i++) { const r = req(); s.prefetch(r, org); await s.consume(r, org, raw); }
    expect(calls).toBe(2);
    enabled.mockReturnValue(false);
    const r = req(); s.prefetch(r, 'fresh-org'); expect(await s.consume(r, 'fresh-org', raw)).toBeUndefined(); expect(calls).toBe(2);
  } finally { enabled.mockRestore(); limits.mockRestore(); __resetBucketsForTest(); }
});

test('authorized secret opening starts beside replay and template, judged only on demand', async () => {
  const replay = deferred<any>(), secret = deferred<any>(), reached = deferred<void>();
  let secretCalls = 0;
  const principal: any = { role: 'org', orgId: org, apiKeyId: 'key_open', scopes: ['*'], orgRole: 'owner' };
  const body = { ...raw, secrets: ['stripe'] };
  const resolved = { specs: [{ ref: 'stripe', alias: null, header: null }], rows: [] };
  const s = createCreateOpeningStore(async () => row, async () => null, undefined, undefined, () => true,
    () => replay.promise, undefined, undefined, async (got, auth) => {
      expect(got.secrets).toEqual(body.secrets); expect(auth).toBe(principal);
      secretCalls++; reached.resolve(); return secret.promise;
    });
  const r = req(body, undefined, { 'idempotency-key': 'keyed-secret' });
  s.prefetch(r, org, ['*'], 'key_open', principal);
  await reached.promise;
  const hit = await s.consume(r, org, body, 'key_open');
  expect(secretCalls).toBe(1);
  replay.resolve({ sandboxId: 'sbx_replay' });
  expect(await hit!.replay!()).toMatchObject({ sandboxId: 'sbx_replay' });
  secret.resolve(resolved);
  expect(await hit!.secrets!(body.secrets)).toBe(resolved);
  expect(await hit!.drainSecrets()).toBeUndefined();
});

test('secret opening mismatch and expiry use original read, unused failure drains safely', async () => {
  let clock = 0;
  const failure = new Error('secret read failed');
  const s = createCreateOpeningStore(async () => row, async () => null, () => clock, undefined, () => true,
    undefined, undefined, undefined, async () => { throw failure; });
  const body = { ...raw, secrets: ['stripe'] };
  const principal: any = { role: 'org', orgId: org };
  const r = req(body); s.prefetch(r, org, ['*'], undefined, principal);
  const hit = (await s.consume(r, org, body))!;
  expect(await hit.secrets!(['other'])).toBeUndefined();
  await expect(hit.secrets!(body.secrets)).rejects.toBe(failure);
  await hit.drainSecrets(); // a replay/refusal need not observe that failure
  clock = CREATE_OPENING_REUSE_MS;
  expect(await hit.secrets!(body.secrets)).toBeUndefined();
});

test('no authenticated principal means no speculative secret resolution', async () => {
  let calls = 0;
  const s = createCreateOpeningStore(async () => row, async () => null, undefined, undefined, () => true,
    undefined, undefined, undefined, async () => { calls++; return undefined; });
  const body = { ...raw, secrets: ['stripe'] }, r = req(body);
  s.prefetch(r, org);
  const hit = await s.consume(r, org, body);
  expect(hit!.secrets).toBeUndefined(); expect(calls).toBe(0);
});
