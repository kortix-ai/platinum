import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
// A namespace import, so this file still loads (and fails on its assertions)
// against a tree without the fallback.
import * as s3 from './s3';
import { getObject, getObjectRange, statObject, type VolS3 } from './vol/s3';
import { startMemS3Server } from './test/memS3Server';

// A bucket moving between providers (s3.ts, "read fallback"): `primary` is the
// store PT_S3_ENDPOINT names after the flip, `old` the one the bucket moved
// from. Same bucket name on both, as in the move.
const primary = startMemS3Server('pt-test');
const old = startMemS3Server('pt-test');

const ENV_KEYS = [
  'PT_S3_FALLBACK_ENDPOINT', 'PT_S3_FALLBACK_REGION', 'PT_S3_FALLBACK_ACCESS_KEY', 'PT_S3_FALLBACK_SECRET_KEY',
  'PT_S3_PEER_BUCKET', 'PT_S3_PEER_ENDPOINT', 'PT_S3_PEER_ACCESS_KEY', 'PT_S3_PEER_SECRET_KEY',
];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let restorePrimary = () => {};
const setFallback = () => Object.assign(process.env, {
  PT_S3_FALLBACK_ENDPOINT: old.endpoint, PT_S3_FALLBACK_ACCESS_KEY: 'old', PT_S3_FALLBACK_SECRET_KEY: 'old',
});
const unsetFallback = () => { for (const k of ENV_KEYS) delete process.env[k]; };

beforeEach(() => {
  unsetFallback();
  restorePrimary = primary.use();
  setFallback();
  for (const s of [primary, old]) { s.objects.clear(); s.requests.length = 0; s.fault = null; }
});
afterEach(() => {
  restorePrimary();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
afterAll(() => { primary.stop(); old.stop(); });

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: ArrayBuffer | Uint8Array) => new TextDecoder().decode(b);
const client = () => s3.makeClient(s3.s3Cfg()!);
const hits = () => s3.s3FallbackHits();
const s3Err = (status: number, code: string) =>
  () => new Response(`<Error><Code>${code}</Code><Message>${code}</Message></Error>`, { status, headers: { 'content-type': 'application/xml' } });

test('a backup written to the old store just before the flip is present, not purged', async () => {
  old.objects.set('prod/backups/sb1.tar.zst', enc('backup'));
  expect(await s3.proveBackupObject(null, 'prod/backups/sb1.tar.zst')).toBe('present');
  expect(await client().exists('prod/backups/sb1.tar.zst')).toBe(true);
});

test('every object read falls back when the configured store has no such key, and each hit is counted', async () => {
  const body = '{"from":"old"}';
  old.objects.set('k.json', enc(body));
  const before = hits();
  const c = client();
  const f = c.file('k.json');
  expect(await f.text()).toBe(body);
  expect(dec(await f.arrayBuffer())).toBe(body);
  expect(dec(await f.bytes())).toBe(body);
  expect(await f.json()).toEqual({ from: 'old' });
  expect(await f.exists()).toBe(true);
  expect((await f.stat()).size).toBe(body.length);
  expect(dec(await f.slice(2, 6).arrayBuffer())).toBe('from');
  expect(await new Response(f.stream()).text()).toBe(body);
  expect(await c.exists('k.json')).toBe(true);
  expect((await c.stat('k.json')).size).toBe(body.length);
  expect(await c.size('k.json')).toBe(body.length);
  expect(hits() - before).toBe(11);
  // The volume layer's helpers ride on the same client.
  const vol: VolS3 = { cfg: s3.s3Cfg()!, client: c };
  expect(dec((await getObject(vol, 'k.json'))!)).toBe(body);
  expect(dec((await getObjectRange(vol, 'k.json', 0, 2))!)).toBe('{"');
  expect((await statObject(vol, 'k.json'))!.size).toBe(body.length);
  expect(hits() - before).toBe(14);
});

test('a hit is logged as [s3] fallback hit <op> <bucket>/<key>, the first 50 and then every 1000th', () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const b = hits();
    for (let i = 0; i < 2100; i++) s3.noteS3FallbackHit('get', 'pt-test', 'x');
    let expected = 0;
    for (let n = b + 1; n <= b + 2100; n++) if (n <= 50 || n % 1000 === 0) expected++;
    expect(warn).toHaveBeenCalledTimes(expected);
    expect(String(warn.mock.calls[0]![0])).toMatch(/^\[s3\] fallback hit get pt-test\/x \(\d+ since boot\)$/);
    expect(hits()).toBe(b + 2100);
  } finally {
    warn.mockRestore();
  }
});

test('an object on both stores is read from the configured one and the old store is never asked', async () => {
  primary.objects.set('k', enc('new'));
  old.objects.set('k', enc('old'));
  const before = hits();
  const c = client();
  expect(await c.file('k').text()).toBe('new');
  expect(await c.exists('k')).toBe(true);
  expect((await c.file('k').stat()).size).toBe(3);
  expect(dec(await c.file('k').slice(0, 2).arrayBuffer())).toBe('ne');
  expect(await new Response(c.file('k').stream()).text()).toBe('new');
  expect(await s3.proveBackupObject(null, 'k')).toBe('present');
  expect(hits()).toBe(before);
  expect(old.requests).toEqual([]);
});

test('an object on neither store answers exactly as it does without a fallback', async () => {
  unsetFallback();
  const plain = s3.makeClient(s3.s3Cfg()!);
  const want: any = await plain.file('nope').text().catch((e: any) => e);
  setFallback();
  const before = hits();
  const c = client();
  const got: any = await c.file('nope').text().catch((e: any) => e);
  expect([got.code, got.name, got.message]).toEqual([want.code, want.name, want.message]);
  expect(got.code).toBe('NoSuchKey');
  expect((await c.stat('nope').catch((e: any) => e)).code).toBe('NoSuchKey');
  expect((await c.file('nope').slice(0, 1).arrayBuffer().catch((e: any) => e)).code).toBe('NoSuchKey');
  expect((await new Response(c.file('nope').stream()).text().catch((e: any) => e)).code).toBe('NoSuchKey');
  expect(await c.exists('nope')).toBe(false);
  expect(await c.file('nope').exists()).toBe(false);
  expect(await s3.proveBackupObject(null, 'nope')).toBe('missing');
  const vol: VolS3 = { cfg: s3.s3Cfg()!, client: c };
  expect(await getObject(vol, 'nope')).toBeNull();
  expect(await getObjectRange(vol, 'nope', 0, 1)).toBeNull();
  expect(await statObject(vol, 'nope')).toBeNull();
  expect(hits()).toBe(before);
  expect(old.requests.length).toBeGreaterThan(0); // it was asked, and said no
});

test('writes, deletes, listings and presigned URLs go to the configured store alone', async () => {
  old.objects.set('a/old-only', enc('x'));
  const c = client();
  await c.write('a/new', 'n');
  await c.file('a/new2').write('m');
  await c.delete('a/new');
  await c.file('a/old-only').delete();
  const page = await c.list({ prefix: 'a/' });
  expect((page.contents ?? []).map((o: any) => o.key)).toEqual(['a/new2']);
  expect(c.file('a/new2').presign({ expiresIn: 60 })).toStartWith(`${primary.endpoint}/`);
  expect(old.requests).toEqual([]);
  expect(old.objects.has('a/old-only')).toBe(true);
  expect(dec(primary.objects.get('a/new2')!)).toBe('m');
});

test('a configured-store failure other than not-found surfaces as before and the old store is not asked', async () => {
  old.objects.set('k', enc('old'));
  const c = client();
  primary.fault = s3Err(403, 'AccessDenied');
  expect((await c.file('k').text().catch((e: any) => e)).code).toBe('AccessDenied');
  expect(await c.exists('k').then(() => 'answered', () => 'threw')).toBe('threw');
  expect(await s3.proveBackupObject(null, 'k')).toBe('unverifiable');
  primary.fault = s3Err(503, 'ServiceUnavailable');
  expect((await c.file('k').stat().catch((e: any) => e)).code).not.toBe('NoSuchKey');
  expect((await c.file('k').arrayBuffer().catch((e: any) => e)).code).toBe('ServiceUnavailable');
  expect(old.requests).toEqual([]);
});

test('when the old store fails instead of answering, absence is not claimed', async () => {
  old.fault = s3Err(503, 'ServiceUnavailable');
  const c = client();
  expect(await s3.proveBackupObject(null, 'k')).toBe('unverifiable');
  expect((await c.file('k').text().catch((e: any) => e)).code).toBe('ReadFallbackFailed');
  expect(old.requests.length).toBeGreaterThan(0);
});

test('an old-store error page that says "404 not found" never reaches a caller that reads absence from the message', async () => {
  old.fault = () => new Response('<html>404 not found (gateway)</html>', { status: 403 });
  const vs = s3.s3Cfg()!;
  const vol: VolS3 = { cfg: vs, client: client() } as any;
  // vol/s3.ts getObject maps isNotFound (message match) to null = absent.
  const r = await getObject(vol, 'gone.bin').catch((e: any) => e);
  expect(r).not.toBeNull();
  expect(r?.code).toBe('ReadFallbackFailed');
  expect(String(r?.message)).not.toMatch(/404|not found|does not exist/i);
});

test('with no fallback configured nothing changes: a miss is a miss and the old store is never asked', async () => {
  unsetFallback();
  old.objects.set('k', enc('old'));
  expect(s3.fallbackS3Cfg()).toBeNull();
  const c = client();
  expect(await c.exists('k')).toBe(false);
  expect((await c.file('k').text().catch((e: any) => e)).code).toBe('NoSuchKey');
  expect(await s3.proveBackupObject(null, 'k')).toBe('missing');
  expect(s3.s3FallbackMetricsLines()).toEqual([]);
  expect(old.requests).toEqual([]);
  // Half a configuration is none, and so is a fallback naming the configured store.
  process.env.PT_S3_FALLBACK_ENDPOINT = old.endpoint;
  expect(s3.fallbackS3Cfg()).toBeNull();
  setFallback();
  process.env.PT_S3_FALLBACK_ENDPOINT = `${primary.endpoint}/`;
  expect(s3.fallbackS3Cfg()).toBeNull();
});

test('peer and other stores are never wrapped', async () => {
  const peer = startMemS3Server('pt-peer');
  try {
    Object.assign(process.env, { PT_S3_PEER_BUCKET: 'pt-peer', PT_S3_PEER_ENDPOINT: peer.endpoint, PT_S3_PEER_ACCESS_KEY: 'p', PT_S3_PEER_SECRET_KEY: 'p' });
    old.objects.set('k', enc('old'));
    const pc = s3.makeClient(s3.peerS3Cfg()!);
    expect(await pc.exists('k')).toBe(false);
    expect((await pc.file('k').text().catch((e: any) => e)).code).toBe('NoSuchKey');
    expect(old.requests).toEqual([]);
    expect(s3.readFallbackFor(s3.peerS3Cfg()!)).toBeNull();
    // The peer's bucket on the configured endpoint is still the peer's.
    expect(s3.readFallbackFor({ ...s3.s3Cfg()!, bucket: 'pt-peer' })).toBeNull();
    // Any other endpoint is not the store that moved.
    expect(s3.readFallbackFor({ ...s3.s3Cfg()!, endpoint: 'https://s3.elsewhere.example' })).toBeNull();
    // The configured store, however its endpoint is spelled, and another bucket on it (a row's regional bucket), are.
    expect(s3.readFallbackFor({ ...s3.s3Cfg()!, endpoint: `${primary.endpoint}//` })).not.toBeNull();
    expect(s3.readFallbackFor({ ...s3.s3Cfg()!, bucket: 'other' })).toMatchObject({ endpoint: old.endpoint, bucket: 'other', access: 'old' });
  } finally {
    peer.stop();
  }
});

test('a self-signed object GET/HEAD (worker storage) falls back the same way', async () => {
  old.objects.set('w/k', enc('old'));
  const cfg = s3.s3Cfg()!;
  const send = (key: string, method = 'GET') => (c: s3.S3Cfg) => fetch(`${c.endpoint}/${c.bucket}/${key}`, { method });
  const before = hits();
  let res = await s3.readFallbackResponse(cfg, 'GET', 'w/k', await send('w/k')(cfg), send('w/k'));
  expect([res.status, await res.text()]).toEqual([200, 'old']);
  res = await s3.readFallbackResponse(cfg, 'HEAD', 'w/k', await send('w/k', 'HEAD')(cfg), send('w/k', 'HEAD'));
  expect([res.status, res.headers.get('content-length')]).toEqual([200, '3']);
  expect(hits()).toBe(before + 2);
  // On neither store: the configured store's own 404.
  primary.fault = (_m, k) => (k === 'w/none' ? new Response('the-configured-404', { status: 404 }) : null);
  res = await s3.readFallbackResponse(cfg, 'GET', 'w/none', await send('w/none')(cfg), send('w/none'));
  expect([res.status, await res.text()]).toEqual([404, 'the-configured-404']);
  // Any other configured-store answer stands, and the old store is not asked.
  old.requests.length = 0;
  const busy = new Response('busy', { status: 503 });
  expect(await s3.readFallbackResponse(cfg, 'GET', 'w/k', busy, send('w/k'))).toBe(busy);
  expect(old.requests).toEqual([]);
  // No fallback configured: the 404 stands.
  unsetFallback();
  const miss = await send('w/k')(cfg);
  expect(await s3.readFallbackResponse(cfg, 'GET', 'w/k', miss, send('w/k'))).toBe(miss);
  expect(old.requests).toEqual([]);
  expect(hits()).toBe(before + 2);
});

test('/metrics carries the hit counter only while a fallback is configured', () => {
  const lines = s3.s3FallbackMetricsLines();
  expect(lines[0]).toStartWith('# HELP platinum_s3_fallback_hits_total ');
  expect(lines[1]).toBe('# TYPE platinum_s3_fallback_hits_total counter');
  expect(lines[2]).toBe(`platinum_s3_fallback_hits_total ${hits()}`);
  unsetFallback();
  expect(s3.s3FallbackMetricsLines()).toEqual([]);
});

test('a primary error page that mentions "404 not found" is not a missing object: no fallback', async () => {
  old.objects.set('err.json', enc('old copy'));
  primary.fault = () => new Response('<html>404 not found page</html>', { status: 403 });
  const before = hits();
  let err: any = null;
  try { await client().file('err.json').text(); } catch (e) { err = e; }
  expect(err).not.toBeNull();
  expect(hits()).toBe(before);
  expect(old.requests.length).toBe(0);
});

test('readFallbackResponse: a fallback that fails (403, 5xx, redirect) is a 502, never the old store\'s answer, never a hit', async () => {
  const cfg = s3.s3Cfg()!;
  for (const status of [403, 503, 301]) {
    const before = hits();
    const res = await s3.readFallbackResponse(cfg, 'GET', 'k', new Response('nope', { status: 404 }),
      async () => new Response('<Error><Code>AccessDenied</Code><Region>elsewhere</Region></Error>', { status, headers: { 'x-amz-bucket-region': 'elsewhere' } }));
    expect(res.status).toBe(502);
    expect(res.headers.get('x-amz-bucket-region')).toBeNull();
    expect(await res.text()).toContain('ReadFallbackFailed');
    expect(hits()).toBe(before);
  }
});

test('worker storage repeats only plain object reads on the old store', async () => {
  const { readFallbackEligible } = await import('./api/workerStorage');
  const q = (s: string) => new URLSearchParams(s);
  const yes: Array<[string, string, string]> = [
    ['GET', 'w/a.json', ''], ['HEAD', 'w/a.json', ''], ['GET', 'w/a.json', 'response-content-type=text/plain'], ['GET', 'w/a.json', 'partNumber=1'],
  ];
  const no: Array<[string, string, string]> = [
    ['PUT', 'w/a.json', ''], ['DELETE', 'w/a.json', ''], ['POST', 'w/a.json', 'uploads'],
    ['GET', 'w/a.json', 'uploadId=1'], ['GET', 'w/a.json', 'versionId=abc'], ['GET', '', 'list-type=2&prefix=w/'], ['GET', 'w/a.json', 'acl'],
  ];
  for (const [m, k, qs] of yes) expect(`${m} ${k}?${qs} ${readFallbackEligible(m, k, q(qs))}`).toBe(`${m} ${k}?${qs} true`);
  for (const [m, k, qs] of no) expect(`${m} ${k}?${qs} ${readFallbackEligible(m, k, q(qs))}`).toBe(`${m} ${k}?${qs} false`);
});
