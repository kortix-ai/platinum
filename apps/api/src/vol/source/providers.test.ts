import { describe, expect, test } from 'bun:test';
import { normalizePrefix, normalizeSourceInput } from './providers';
import { bucketError, parseListPage, transportError } from './bucket';
import { EgressRefused } from '../../net/publicEgress';

const keys = { access_key_id: 'AKIAEXAMPLE', secret_access_key: 'secretEXAMPLEsecret' };

describe('normalizeSourceInput', () => {
  test('presets fill the endpoint and region', () => {
    expect(normalizeSourceInput({ provider: 'aws', bucket: 'my-bucket', region: 'eu-west-1', ...keys })).toMatchObject({ endpoint: 'https://s3.eu-west-1.amazonaws.com', region: 'eu-west-1', prefix: '' });
    expect(normalizeSourceInput({ provider: 'aws', bucket: 'my-bucket', ...keys }).region).toBe('us-east-1');
    expect(normalizeSourceInput({ provider: 'gcs', bucket: 'my_bucket', ...keys })).toMatchObject({ endpoint: 'https://storage.googleapis.com', region: 'auto' });
    expect(normalizeSourceInput({ provider: 'tigris', bucket: 'tb1', ...keys }).endpoint).toBe('https://t3.storage.dev');
    expect(normalizeSourceInput({ provider: 'r2', bucket: 'r2b', endpoint: `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`, ...keys }).endpoint)
      .toBe(`https://${'a'.repeat(32)}.r2.cloudflarestorage.com`);
  });
  test('a preset endpoint cannot be replaced, and R2 must be an R2 account endpoint', () => {
    expect(() => normalizeSourceInput({ provider: 'aws', bucket: 'b12', endpoint: 'https://evil.example', ...keys })).toThrow(/preset/);
    expect(() => normalizeSourceInput({ provider: 'r2', bucket: 'b12', endpoint: 'https://evil.example', ...keys })).toThrow(/r2.cloudflarestorage.com/);
  });
  test('custom endpoints must be https origins without credentials', () => {
    expect(normalizeSourceInput({ provider: 'custom', bucket: 'b12', endpoint: 'https://S3.Example.com:8443/', ...keys }).endpoint).toBe('https://s3.example.com:8443');
    for (const e of ['http://s3.example.com', 'https://u:p@s3.example.com', 'https://s3.example.com/?x=1', 'https://s3.example.com/a#f', 'https://s3.example.com/a//b', 'https://s3.example.com/a/%2e%2e/b', 'https://s3.example.com/a\\..\\b', 'https://s3.example.com\\..', 'ftp://x', 'not a url', '']) {
      expect(() => normalizeSourceInput({ provider: 'custom', bucket: 'b12', endpoint: e, ...keys })).toThrow();
    }
    try { normalizeSourceInput({ provider: 'custom', bucket: 'b12', endpoint: 'http://s3.example.com', ...keys }); } catch (e: any) { expect(e.code).toBe('source_endpoint_not_allowed'); }
  });
  test('a custom endpoint may carry the path its S3 API is served under; presets and R2 may not', () => {
    expect(normalizeSourceInput({ provider: 'custom', bucket: 'b12', endpoint: 'https://Ref.Example.co/storage/v1/s3/', ...keys }).endpoint).toBe('https://ref.example.co/storage/v1/s3');
    for (const e of ['https://h.example/a/./b', 'https://h.example/a/%2E%2e/b', 'https://h.example/a%2fb']) {
      expect(() => normalizeSourceInput({ provider: 'custom', bucket: 'b12', endpoint: e, ...keys })).toThrow(/segments/);
    }
    expect(() => normalizeSourceInput({ provider: 'r2', bucket: 'r2b', endpoint: `https://${'a'.repeat(32)}.r2.cloudflarestorage.com/x`, ...keys })).toThrow(/origin only/);
    expect(() => normalizeSourceInput({ provider: 'custom', bucket: 'b12', endpoint: `https://h.example/${'p'.repeat(300)}`, ...keys })).toThrow(/longer/);
  });
  test('a session token is optional and kept with the keys; long secrets are accepted', () => {
    const ok = { provider: 'custom', endpoint: 'https://s3.example.com', bucket: 'b12', ...keys };
    expect(normalizeSourceInput(ok).keys).toEqual({ accessKeyId: keys.access_key_id, secretAccessKey: keys.secret_access_key });
    expect(normalizeSourceInput({ ...ok, session_token: 'tok.en/+=' }).keys.sessionToken).toBe('tok.en/+=');
    expect(normalizeSourceInput({ ...ok, secret_access_key: 's'.repeat(900) }).keys.secretAccessKey).toHaveLength(900);
  });
  test('bucket, region, keys and provider are checked', () => {
    const ok = { provider: 'custom', endpoint: 'https://s3.example.com', bucket: 'b12', ...keys };
    for (const bad of [{ bucket: 'B' }, { bucket: 'a..b' }, { bucket: '-ab' }, { region: 'EU WEST' }, { provider: 'azure' },
      { access_key_id: '' }, { secret_access_key: 'has space' }, { access_key_id: 'x'.repeat(1025) }, { session_token: 'has space' }, { session_token: 'x'.repeat(8193) }]) {
      expect(() => normalizeSourceInput({ ...ok, ...bad })).toThrow();
    }
    expect(() => normalizeSourceInput(null)).toThrow();
  });
  test('prefixes end in / and refuse unsafe segments', () => {
    expect(normalizePrefix('data')).toBe('data/');
    expect(normalizePrefix('a/b/')).toBe('a/b/');
    expect(normalizePrefix('')).toBe('');
    for (const p of ['/abs', 'a/../b', 'a//b', './a', 'a\u0000', 'x'.repeat(600)]) expect(() => normalizePrefix(p)).toThrow();
  });
});

describe('bucket answers', () => {
  test('a list page: url-encoded keys, quoted ETags, the continuation token', () => {
    const xml = `<?xml version="1.0"?><ListBucketResult><EncodingType>url</EncodingType><IsTruncated>true</IsTruncated>
      <Contents><Key>data/a%20b%2Bc.txt</Key><LastModified>2026-01-02T03:04:05.000Z</LastModified><ETag>&quot;abc&quot;</ETag><Size>12</Size></Contents>
      <Contents><Key>data/%E6%96%87.txt</Key><ETag>"def-2"</ETag><Size>3</Size></Contents>
      <NextContinuationToken>tok&amp;1</NextContinuationToken></ListBucketResult>`;
    const p = parseListPage(xml);
    expect(p.objects).toEqual([
      { key: 'data/a b+c.txt', etag: 'abc', size: 12, lastModified: new Date('2026-01-02T03:04:05.000Z') },
      { key: 'data/文.txt', etag: 'def-2', size: 3, lastModified: null },
    ]);
    expect(p.next).toBe('tok&1');
  });
  test('errors name the cause and never carry the response body', () => {
    expect(bucketError(403, 'InvalidAccessKeyId').code).toBe('source_access_denied');
    expect(bucketError(403, 'SignatureDoesNotMatch').code).toBe('source_access_denied');
    expect(bucketError(404, 'NoSuchBucket').code).toBe('source_bucket_not_found');
    expect(bucketError(404, 'NoSuchKey').code).toBe('source_object_gone');
    expect(bucketError(301, null).code).toBe('source_unreachable');
    expect(bucketError(400, 'AuthorizationHeaderMalformed').message).toMatch(/region/);
    expect(bucketError(500, 'InternalError').code).toBe('source_unreachable');
    expect(transportError(new EgressRefused('blocked_address', '10.0.0.1 internal')).message).not.toContain('10.0.0.1');
    expect(transportError(new EgressRefused('blocked_address', 'x')).code).toBe('source_endpoint_not_allowed');
    expect(transportError(Object.assign(new Error('connect ECONNREFUSED 203.0.113.9:443'), { code: 'ECONNREFUSED' })).message).not.toContain('203.0.113.9');
  });
});
