import { describe, expect, test } from 'bun:test';
import { createRetainedBackupStorage, retainedObjectMatches } from './retainedBackupStorage';
const cfg = { bucket: 'test', endpoint: 'http://127.0.0.1:9000', access: 'test', secret: 'test', region: 'local', prefix: 'test' };

describe('retained backup object proof', () => {
  test('conditional copy binds source ETag and destination recovery identity', async () => {
    const storage = createRetainedBackupStorage(cfg, async (url, init) => {
      expect(url).toBe('http://127.0.0.1:9000/test/retained/new');
      const headers = new Headers(init.headers);
      expect(headers.get('x-amz-copy-source')).toBe('/test/backups/a%20b');
      expect(headers.get('x-amz-copy-source-if-match')).toBe('"original-etag"');
      expect(headers.get('x-amz-meta-retention-id')).toBe('retention-id');
      expect(headers.get('x-amz-meta-source-etag')).toBe('original-etag');
      return new Response('<CopyObjectResult><ETag>"copy-etag"</ETag></CopyObjectResult>');
    });
    await storage.copy('test', 'backups/a b', 'retained/new', 'original-etag', 'retention-id');
  });
  test('HTTP 200 error and malformed success bodies never confirm a copy', async () => {
    for (const body of ['<Error><Code>SlowDown</Code></Error>', '<CopyObjectResult></CopyObjectResult>', '']) {
      const storage = createRetainedBackupStorage(cfg, async () => new Response(body));
      await expect(storage.copy('test', 'a', 'b', 'etag', 'id')).rejects.toThrow('not confirmed');
    }
  });
  test('HEAD needs authoritative length and ETag; 403 is not absence', async () => {
    for (const response of [new Response(null, { status: 403 }), new Response(null, { headers: { etag: '"x"' } }), new Response(null, { headers: { 'content-length': '-1', etag: '"x"' } })]) {
      const storage = createRetainedBackupStorage(cfg, async () => response);
      await expect(storage.stat('test', 'a')).rejects.toThrow();
    }
    expect(await createRetainedBackupStorage(cfg, async () => new Response(null, { status: 404 })).stat('test', 'a')).toBeNull();
  });
  test('recovery requires size AND retention identity, permits multipart ETag change', () => {
    const row = { id: 'r', sizeBytes: 123, sourceEtag: 'multipart-2' };
    const proof = { size: 123, etag: 'different-copy-etag', retentionId: 'r', sourceEtag: 'multipart-2' };
    expect(retainedObjectMatches(proof, row)).toBe(true);
    expect(retainedObjectMatches({ ...proof, size: 124 }, row)).toBe(false);
    expect(retainedObjectMatches({ ...proof, retentionId: 'other' }, row)).toBe(false);
    expect(retainedObjectMatches({ ...proof, sourceEtag: 'other' }, row)).toBe(false);
  });
});
