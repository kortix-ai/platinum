import { expect, test } from 'bun:test';
import { S3Transient, isTransientS3Error, listObjects, objectBytesLost, withS3Retry, volStorageFingerprint, type VolS3 } from './s3';

test('storage identity agrees with host-agent and distinguishes every placement dimension', () => {
  const cfg = { endpoint: 's3.fr-par.scw.cloud', region: 'fr-par', bucket: 'daytonah', prefix: 'prod', access: 'test', secret: 'test' };
  // Observed from both Development hosts, computed by the Go implementation.
  expect(volStorageFingerprint(cfg)).toBe('59340de63105565d3741bebd5d044d5af7cdee5dc7e122d85738cc32d1697ad8');
  expect(volStorageFingerprint({ ...cfg, endpoint: 'https://S3.FR-PAR.SCW.CLOUD/', prefix: '/prod/' })).toBe(volStorageFingerprint(cfg));
  for (const field of ['endpoint', 'region', 'bucket', 'prefix'] as const) {
    expect(volStorageFingerprint({ ...cfg, [field]: 'other' })).not.toBe(volStorageFingerprint(cfg));
  }
  expect(volStorageFingerprint({ ...cfg, access: 'rotated', secret: 'rotated' })).toBe(volStorageFingerprint(cfg));
});

// One throttled copy among the tens of thousands a sweep makes must not
// abort the pass; a real refusal (403, 404) must not be retried.
test('withS3Retry retries throttling and network failures, not refusals', async () => {
  let n = 0;
  expect(await withS3Retry(async () => { if (++n < 3) throw new S3Transient('HTTP 503 SlowDown'); return 'ok'; }, { baseMs: 1 })).toBe('ok');
  expect(n).toBe(3);
  n = 0;
  await expect(withS3Retry(async () => { n++; throw new Error('CopyObject a -> b: HTTP 403: AccessDenied'); }, { baseMs: 1 })).rejects.toThrow('403');
  expect(n).toBe(1);
  n = 0;
  await expect(withS3Retry(async () => { n++; throw Object.assign(new Error('socket connection was closed'), { code: 'ECONNRESET' }); }, { baseMs: 1, attempts: 3 })).rejects.toThrow('socket');
  expect(n).toBe(3);
  // The provider's rate-limit answer (its text, no code) is throttling, and
  // throttling is retried longer than a blip before the sweep gives up.
  n = 0;
  await expect(withS3Retry(async () => { n++; throw new Error("You're being rate limited! Please try again later."); }, { baseMs: 1 })).rejects.toThrow('rate limited');
  expect(n).toBe(8);
  // An error answer without an XML body, as the client reports it.
  n = 0;
  const bare = () => Object.assign(new Error('an unexpected error has occurred'), { name: 'S3Error', code: 'UnknownError' });
  expect(await withS3Retry(async () => { if (++n < 3) throw bare(); return 'ok'; }, { baseMs: 1 })).toBe('ok');
  expect(n).toBe(3);
  // Another write of the same key under way: the store's 409, as the client reports it.
  n = 0;
  const conflict = () => Object.assign(new Error('A conflicting conditional operation is currently in progress against this resource. Please try again.'), { name: 'S3Error', code: 'OperationAborted' });
  expect(await withS3Retry(async () => { if (++n < 2) throw conflict(); return 'ok'; }, { baseMs: 1 })).toBe('ok');
  expect(n).toBe(2);
  n = 0;
  await expect(withS3Retry(async () => { n++; throw Object.assign(new Error('Access Denied'), { code: 'AccessDenied' }); }, { baseMs: 1 })).rejects.toThrow('Access Denied');
  expect(n).toBe(1);
});

test('a listing passes each object\'s etag through, unquoted, and none when the store lists none', async () => {
  const contents = [
    { key: 'a', size: 3, lastModified: '2026-10-31T00:00:00Z', eTag: '"0cc175b9c0f1b6a831c399e269772661"' },
    { key: 'b', size: 4, lastModified: '2026-10-31T00:00:00Z', eTag: '"d41d8cd98f00b204e9800998ecf8427e-2"' },
    { key: 'c', size: 5, lastModified: '2026-10-31T00:00:00Z' },
  ];
  const s3 = { cfg: {} as any, client: { list: async () => ({ contents, isTruncated: false }) } } as VolS3;
  const got = [];
  for await (const o of listObjects(s3, '')) got.push(o);
  expect(got.map((o) => o.etag)).toEqual(['0cc175b9c0f1b6a831c399e269772661', 'd41d8cd98f00b204e9800998ecf8427e-2', undefined]);
  expect('etag' in got[2]!).toBe(false);
});

test('a listing truncated without a continuation token throws rather than ending early', async () => {
  const s3 = { cfg: {} as any, client: { list: async () => ({ contents: [{ key: 'a', size: 1 }], isTruncated: true }) } } as VolS3;
  const got: string[] = [];
  await expect((async () => { for await (const o of listObjects(s3, 'o/recipes/ab')) got.push(o.key); })()).rejects.toThrow('no continuation token');
});


test('objectBytesLost: listed with a size but no bytes come back; absent, empty or readable is not lost', async () => {
  // Bun's client on Kortix's idx/d62a460b… (2026-11-13): stat {size: 25412}, every read S3Error ConnectionClosed.
  const s3 = (o: { stat: () => Promise<any>; read: () => Promise<ArrayBuffer> }) => ({
    cfg: {} as any,
    client: { file: () => ({ stat: o.stat, slice: () => ({ arrayBuffer: o.read }) }) },
  }) as unknown as VolS3;
  const stat = async () => ({ size: 25412, lastModified: '2026-11-09T00:00:52Z' });
  const broken = async (): Promise<ArrayBuffer> => { throw Object.assign(new Error('an unexpected error has occurred'), { code: 'ConnectionClosed' }); };
  expect(await objectBytesLost(s3({ stat, read: broken }), 'k')).toBe(true);
  expect(await objectBytesLost(s3({ stat, read: async () => new ArrayBuffer(1) }), 'k')).toBe(false);
  expect(await objectBytesLost(s3({ stat: async () => ({ size: 0, lastModified: 0 }), read: broken }), 'k')).toBe(false);
  const absent = async () => { throw Object.assign(new Error('not found'), { code: 'NoSuchKey' }); };
  expect(await objectBytesLost(s3({ stat: absent, read: broken }), 'k')).toBe(false);
}, 30_000);

test('isTransientS3Error: a timeout, a 5xx, throttling and the network are "not now"; a refusal is "no"', () => {
  // 9SXKPT 2026-11-15: Scaleway's 408 on a recipe CopyObject.
  expect(isTransientS3Error(new Error('CopyObject a -> b: HTTP 408: <Error><Code>RequestTimeout</Code></Error>'))).toBe(true);
  expect(isTransientS3Error(new S3Transient('CopyObject a -> b: HTTP 408: '))).toBe(true);
  expect(isTransientS3Error(new Error('CopyObject a -> b: HTTP 503: <Error><Code>ServiceUnavailable</Code></Error>'))).toBe(true);
  expect(isTransientS3Error(Object.assign(new Error('an unexpected error has occurred'), { code: 'UnknownError' }))).toBe(true);
  expect(isTransientS3Error(new Error('SlowDown: please reduce your request rate'))).toBe(true);
  expect(isTransientS3Error(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true);
  expect(isTransientS3Error(new Error('CopyObject a -> b: HTTP 403: <Error><Code>AccessDenied</Code></Error>'))).toBe(false);
  expect(isTransientS3Error(Object.assign(new Error('The specified key does not exist.'), { code: 'NoSuchKey' }))).toBe(false);
});
