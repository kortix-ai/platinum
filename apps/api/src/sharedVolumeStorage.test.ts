import { describe, expect, test } from 'bun:test';
import {
  SharedVolumeDirectoryTooLargeError,
  SharedVolumePathError,
  SharedVolumeSnapshotTooLargeError,
  SHARED_VOLUME_SNAPSHOT_MAX_OBJECTS,
  SharedVolumeStorage,
  sharedVolumeDataPrefix,
  sharedVolumeObjectKey,
  sharedVolumeS3Cfg,
  validSharedVolumeBucketName,
  validateRelativePath,
} from './sharedVolumeStorage';

const cfg = {
  bucket: 'shared-volumes', endpoint: 'http://127.0.0.1:9000', region: 'us-east-1',
  access: 'a', secret: 'b', prefix: 'dev/shared',
};

describe('Shared Volume S3 namespace', () => {
  test('uses the stable volume id rather than its editable name', () => {
    expect(sharedVolumeDataPrefix(cfg, 'org_alice', 'vol_01ABC')).toBe('dev/shared/orgs/org_alice/volumes/vol_01ABC/data');
    expect(sharedVolumeObjectKey(cfg, 'org_alice', 'vol_01ABC', 'users/alice/readme.md'))
      .toBe('dev/shared/orgs/org_alice/volumes/vol_01ABC/data/users/alice/readme.md');
  });

  test('configuration is dedicated to PT_VOLUME_S3 and leaves CAS settings irrelevant', () => {
    const fromEnv = sharedVolumeS3Cfg({
      PT_S3_BUCKET: 'cas-must-not-be-read',
      PT_S3_ENDPOINT: 'cas.example',
      PT_VOLUME_S3_BUCKET: 'volume-bucket',
      PT_VOLUME_S3_ENDPOINT: 'http://minio.local:9000',
      PT_VOLUME_S3_REGION: 'us-east-1',
      PT_VOLUME_S3_ACCESS_KEY: 'a',
      PT_VOLUME_S3_SECRET_KEY: 'b',
      PT_VOLUME_S3_PREFIX: '/isolated/prefix/',
    });
    expect(fromEnv).toMatchObject({ bucket: 'volume-bucket', endpoint: 'http://minio.local:9000', prefix: 'isolated/prefix' });
  });

  test('requires a nonempty namespace and refuses overlap with CAS in a shared bucket', () => {
    const base = {
      PT_VOLUME_S3_BUCKET: 'one-bucket',
      PT_VOLUME_S3_ENDPOINT: 'http://minio.local:9000',
      PT_VOLUME_S3_REGION: 'us-east-1',
      PT_VOLUME_S3_ACCESS_KEY: 'a',
      PT_VOLUME_S3_SECRET_KEY: 'b',
      PT_S3_BUCKET: 'one-bucket',
      PT_S3_PREFIX: 'local',
    };
    expect(sharedVolumeS3Cfg(base)).toBeNull();
    expect(sharedVolumeS3Cfg({ ...base, PT_VOLUME_S3_PREFIX: 'local/volumes' })).toBeNull();
    expect(sharedVolumeS3Cfg({ ...base, PT_VOLUME_S3_PREFIX: '///' })).toBeNull();
    expect(sharedVolumeS3Cfg({ ...base, PT_S3_PREFIX: '', PT_VOLUME_S3_PREFIX: 'shared-volumes' })).toBeNull();
    expect(sharedVolumeS3Cfg({ ...base, PT_VOLUME_S3_PREFIX: 'shared-volumes' }))
      .toMatchObject({ prefix: 'shared-volumes' });
  });

  test('requires an explicit signing region so direct APIs match the host mount plane', () => {
    expect(sharedVolumeS3Cfg({
      PT_VOLUME_S3_BUCKET: 'volume-bucket',
      PT_VOLUME_S3_ENDPOINT: 'http://minio.local:9000',
      PT_VOLUME_S3_ACCESS_KEY: 'a',
      PT_VOLUME_S3_SECRET_KEY: 'b',
      PT_VOLUME_S3_PREFIX: 'isolated',
    })).toBeNull();
  });

  test('uses the canonical DNS-compatible bucket contract', () => {
    for (const value of ['platinum-shared-volumes', 'test.bucket-01', 'abc']) {
      expect(validSharedVolumeBucketName(value)).toBe(true);
    }
    for (const value of ['bad/name', 'BadBucket', '_hidden', 'ab', 'a..b', '127.0.0.1', '999.999.999.999', 'a'.repeat(64)]) {
      expect(validSharedVolumeBucketName(value)).toBe(false);
    }
    const base = {
      PT_VOLUME_S3_ENDPOINT: 'https://s3.example.test', PT_VOLUME_S3_REGION: 'test-1',
      PT_VOLUME_S3_ACCESS_KEY: 'a', PT_VOLUME_S3_SECRET_KEY: 'b', PT_VOLUME_S3_PREFIX: 'isolated',
    };
    expect(sharedVolumeS3Cfg({ ...base, PT_VOLUME_S3_BUCKET: 'bad/name' })).toBeNull();
  });
});

describe('Shared Volume path confinement', () => {
  for (const value of [
    '', '/etc/passwd', '../escape', 'a/../escape', './escape', 'a//b', 'a/',
    'a\\b', 'a%2fb', '%2e%2e/escape', 'a\0b', 'a/.platinum-dir', 'bad\uFFFDname',
    'bad\uD800name', 'bad\uDC00name',
  ]) {
    test(`rejects ${JSON.stringify(value)}`, () => {
      expect(() => validateRelativePath(value)).toThrow(SharedVolumePathError);
    });
  }

  test('allows root only when the operation explicitly permits it', () => {
    expect(validateRelativePath('', { allowEmpty: true })).toBe('');
  });

  test('allows normalized Unicode without silently changing it', () => {
    expect(validateRelativePath('datasets/東京/µ.txt')).toBe('datasets/東京/µ.txt');
    expect(() => validateRelativePath('cafe\u0301.txt')).toThrow('non-normalized Unicode');
  });
});

describe('Shared Volume copy and move', () => {
  test('same-path copy and move are non-destructive no-ops', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    let deleted = false;
    let signed = false;
    (storage as any).client = { file: () => ({
      exists: async () => true,
      delete: async () => { deleted = true; },
    }) };
    (storage as any).signer = { fetch: async () => {
      signed = true;
      return new Response(null, { status: 200 });
    } };

    await expect(storage.copy('dataset.bin', 'dataset.bin')).resolves.toBeUndefined();
    await expect(storage.move('dataset.bin', 'dataset.bin')).resolves.toBeUndefined();
    expect(signed).toBe(false);
    expect(deleted).toBe(false);
  });

  test('embedded S3 error in HTTP 200 never deletes a move source', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    let deleted = false;
    (storage as any).client = { file: () => ({
      exists: async () => true,
      delete: async () => { deleted = true; },
    }) };
    (storage as any).signer = { fetch: async () => new Response(
      '<Error><Code>SlowDown</Code><Message>retry later</Message></Error>',
      { status: 200 },
    ) };

    await expect(storage.copy('source.bin', 'copy.bin')).rejects.toThrow('SlowDown');
    await expect(storage.move('source.bin', 'moved.bin')).rejects.toThrow('SlowDown');
    expect(deleted).toBe(false);
  });

  test('staged upload is retained when a 200 CopyObject body is malformed', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    let stagingDeleted = false;
    (storage as any).client = { file: () => ({
      delete: async () => { stagingDeleted = true; },
    }) };
    (storage as any).signer = { fetch: async () => new Response('', { status: 200 }) };

    await expect(storage.commitStaged('vup_01ABC', 'destination.bin')).rejects.toThrow('invalid S3 success response');
    expect(stagingDeleted).toBe(false);
  });

  test('accepts a complete CopyObjectResult before deleting the move source', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    let deleted = false;
    (storage as any).client = { file: () => ({
      exists: async () => true,
      delete: async () => { deleted = true; },
    }) };
    (storage as any).signer = { fetch: async (_url: string, init: RequestInit) => {
      if (init.method === 'DELETE') { deleted = true; return new Response(null, { status: 204 }); }
      return new Response(
        '<CopyObjectResult><ETag>&quot;abc123&quot;</ETag><LastModified>2026-08-24T00:00:00Z</LastModified></CopyObjectResult>',
        { status: 200 },
      );
    } };

    await expect(storage.move('source.bin', 'moved.bin')).resolves.toBeUndefined();
    expect(deleted).toBe(true);
  });

  test('lost write ownership stops a staged commit before live mutation', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    let signed = false;
    let stagingDeleted = false;
    (storage as any).client = { file: () => ({ delete: async () => { stagingDeleted = true; } }) };
    (storage as any).signer = { fetch: async () => {
      signed = true;
      return new Response('<CopyObjectResult><ETag>"etag"</ETag></CopyObjectResult>', { status: 200 });
    } };

    await expect(storage.commitStaged('vup_01ABC', 'destination.bin', async () => {
      throw new Error('write ownership expired');
    })).rejects.toThrow('ownership expired');
    expect(signed).toBe(false);
    expect(stagingDeleted).toBe(false);
  });

  test('lost ownership after move copy retains the source object', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    let deleted = false;
    let guards = 0;
    (storage as any).client = { file: () => ({
      exists: async () => true,
      delete: async () => { deleted = true; },
    }) };
    (storage as any).signer = { fetch: async () => new Response(
      '<CopyObjectResult><ETag>"etag"</ETag></CopyObjectResult>', { status: 200 },
    ) };

    await expect(storage.move('source.bin', 'moved.bin', async () => {
      guards += 1;
      if (guards === 2) throw new Error('write ownership expired');
    })).rejects.toThrow('ownership expired');
    expect(guards).toBe(2);
    expect(deleted).toBe(false);
  });
});

describe('Shared Volume destructive reaping', () => {
  test('rechecks the namespace and deletes only one bounded page', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const root = 'dev/shared/orgs/org_alice/volumes/vol_01ABC/data/';
    const removed: string[] = [];
    // Exercise the reaper boundary without an S3 server. The list response is
    // intentionally hostile: a non-conforming endpoint must never turn its
    // foreign key into a delete merely because it was returned for our prefix.
    (storage as any).listRecursive = async () => ({
      keys: [`${root}safe.txt`, 'dev/shared/orgs/org_bob/volumes/vol_other/data/nope.txt'],
      nextCursor: 'more',
    });
    (storage as any).deleteObjectKey = async (key: string) => { removed.push(key); };

    await expect(storage.removeDataPage(2)).resolves.toEqual({ deleted: 1, remaining: true });
    expect(removed).toEqual([`${root}safe.txt`]);
  });

  test('volume deletion includes snapshot generations but cannot cross into a sibling volume', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const prefix = 'dev/shared/orgs/org_alice/volumes/vol_01ABC/';
    const removed: string[] = [];
    (storage as any).listRecursive = async () => ({
      keys: [`${prefix}data/a`, `${prefix}snapshots/vsnap_01ABCDEF/manifest.json`, 'dev/shared/orgs/org_alice/volumes/vol_other/data/nope'],
      nextCursor: undefined,
    });
    (storage as any).deleteObjectKey = async (key: string) => { removed.push(key); };

    await expect(storage.removeVolumePage(10)).resolves.toEqual({ deleted: 2, remaining: false });
    expect(removed.sort()).toEqual([`${prefix}data/a`, `${prefix}snapshots/vsnap_01ABCDEF/manifest.json`]);
  });

  test('directory deletion stays prefix-confined and deletes each page concurrently', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const prefix = 'dev/shared/orgs/org_alice/volumes/vol_01ABC/data/datasets/';
    const removed: string[] = [];
    (storage as any).listRecursive = async () => ({
      keys: [`${prefix}a`, 'dev/shared/orgs/org_bob/volumes/vol_other/data/nope', `${prefix}b`],
      nextCursor: undefined,
    });
    (storage as any).deleteObjectKey = async (key: string) => { removed.push(key); };

    await expect(storage.removeDirectory('datasets')).resolves.toBe(2);
    expect(removed.sort()).toEqual([`${prefix}a`, `${prefix}b`]);
  });

  test('directory deletion paginates read-only before its first mutation', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const prefix = 'dev/shared/orgs/org_alice/volumes/vol_01ABC/data/datasets/';
    const cursors: Array<string | undefined> = [];
    let page = 0;
    (storage as any).listRecursive = async (_prefix: string, cursor?: string) => {
      cursors.push(cursor);
      page += 1;
      return { keys: [`${prefix}${page}`], nextCursor: page === 1 ? 'invalid-after-delete' : undefined };
    };
    (storage as any).deleteObjectKey = async () => {};

    await expect(storage.removeDirectory('datasets')).resolves.toBe(2);
    expect(cursors).toEqual([undefined, 'invalid-after-delete']);
  });

  test('oversized directory deletion fails before deleting any object', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const prefix = 'dev/shared/orgs/org_alice/volumes/vol_01ABC/data/datasets/';
    const removed: string[] = [];
    (storage as any).listRecursive = async () => ({
      keys: [`${prefix}a`, `${prefix}b`],
      nextCursor: undefined,
    });
    (storage as any).deleteObjectKey = async (key: string) => { removed.push(key); };

    await expect(storage.removeDirectory('datasets', 1)).rejects.toBeInstanceOf(SharedVolumeDirectoryTooLargeError);
    expect(removed).toEqual([]);
  });

  test('failed bounded deletion settles every started worker before returning', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const prefix = 'dev/shared/orgs/org_alice/volumes/vol_01ABC/data/datasets/';
    const keys = Array.from({ length: 32 }, (_, index) => `${prefix}${index}`);
    let settled = 0;
    (storage as any).listRecursive = async () => ({ keys, nextCursor: undefined });
    (storage as any).deleteObjectKey = async (key: string) => {
      if (key === keys[0]) throw new Error('injected delete failure');
      await Bun.sleep(20);
      settled += 1;
    };

    await expect(storage.removeDirectory('datasets')).rejects.toThrow('injected delete failure');
    const settledAtReturn = settled;
    await Bun.sleep(40);
    expect(settled).toBe(settledAtReturn);
  });

  test('list hides the internal marker when listing inside an empty directory', () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const prefix = 'dev/shared/orgs/org_alice/volumes/vol_01ABC/data/empty/';
    const xml = `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${prefix}.platinum-dir</Key><Size>0</Size></Contents></ListBucketResult>`;
    expect((storage as any).parseList(xml, prefix)).toEqual({ entries: [], nextCursor: undefined });
  });

  test('stat resolves an empty-directory marker without exposing its object key', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const markerKey = 'dev/shared/orgs/org_alice/volumes/vol_01ABC/data/empty/.platinum-dir';
    (storage as any).client = { file: (key: string) => ({
      exists: async () => key === markerKey,
      stat: async () => ({ size: 0, type: 'application/x-platinum-directory', etag: 'marker', lastModified: new Date('2026-08-24T00:00:00Z') }),
    }) };
    await expect(storage.stat('empty')).resolves.toMatchObject({ size: 0, type: 'directory' });
  });
});

describe('Shared Volume streaming upload accounting', () => {
  test('reports authoritative object size when Bun returns zero for a streamed Response', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    let writes = 0;
    (storage as any).client = { file: () => ({
      write: async () => { writes += 1; return 0; },
      stat: async () => ({ size: 17 }),
    }) };

    await expect(storage.put('hello.txt', new Response('shared-volume-e2e'))).resolves.toBe(17);
    expect(writes).toBe(1);
  });

  test('staged uploads use an isolated global namespace and stale cleanup stays confined', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const prefix = 'dev/shared/uploads/';
    const removed: string[] = [];
    let page = 0;
    (storage as any).listRecursive = async (_prefix: string, cursor?: string) => {
      page += 1;
      expect(_prefix).toBe(prefix);
      expect(cursor).toBeUndefined();
      return {
        entries: page === 1 ? [
          { key: `${prefix}vup_OLD/orgs/org_alice/volumes/vol_01ABC`, size: 5, lastModified: '2020-01-01T00:00:00Z' },
          { key: 'dev/shared/orgs/org_alice/volumes/vol_01ABC/data/never-delete', size: 5, lastModified: '2020-01-01T00:00:00Z' },
        ] : [],
        keys: [],
        nextCursor: page === 1 ? 'invalid-after-delete' : undefined,
      };
    };
    (storage as any).deleteObjectKey = async (key: string) => { removed.push(key); };
    await storage.reapStaleUploads(new Date('2021-01-01T00:00:00Z'), 2, 100);
    expect(removed).toEqual([`${prefix}vup_OLD/orgs/org_alice/volumes/vol_01ABC`]);
  });
});

describe('Shared Volume immutable snapshot namespace', () => {
  test('keeps generations beside data under the stable volume id, never under a mutable name', () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    expect(storage.snapshotPrefix('vsnap_01ABCDEF')).toBe('dev/shared/orgs/org_alice/volumes/vol_01ABC/snapshots/vsnap_01ABCDEF');
    expect(storage.snapshotManifestKey('vsnap_01ABCDEF')).toBe('dev/shared/orgs/org_alice/volumes/vol_01ABC/snapshots/vsnap_01ABCDEF/manifest.json');
    expect(() => storage.snapshotPrefix('../bad')).toThrow(SharedVolumePathError);
  });

  test('snapshot manifests preserve mounted non-NFC names but reject root marker collisions', () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    expect((storage as any).validSnapshotObjects([{ path: 'cafe\u0301.txt', size: 1 }])).toBe(true);
    expect((storage as any).validSnapshotObjects([{ path: 'empty/.platinum-dir', size: 0 }])).toBe(true);
    expect((storage as any).validSnapshotObjects([{ path: '.platinum-dir', size: 0 }])).toBe(false);
    expect((storage as any).validSnapshotObjects([{ path: 'bad/.platinum-dir/file', size: 1 }])).toBe(false);
  });

  test('snapshot creation fails explicitly before copying an over-limit page', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const sourcePrefix = 'dev/shared/orgs/org_alice/volumes/vol_01ABC/data/';
    let copied = false;
    (storage as any).listRecursive = async () => ({
      entries: Array.from({ length: SHARED_VOLUME_SNAPSHOT_MAX_OBJECTS + 1 }, (_, index) => ({ key: `${sourcePrefix}${index}`, size: 0 })),
      keys: [], nextCursor: undefined,
    });
    (storage as any).copyObjectKey = async () => { copied = true; };

    await expect(storage.createSnapshotGeneration('vsnap_01ABCDEF')).rejects.toBeInstanceOf(SharedVolumeSnapshotTooLargeError);
    expect(copied).toBe(false);
  });

  test('malformed truncated list cannot certify a snapshot or complete a reap', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    let manifestWritten = false;
    let deleted = false;
    (storage as any).signer = { fetch: async () => new Response(
      '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>', { status: 200 },
    ) };
    (storage as any).client = { file: () => ({ write: async () => { manifestWritten = true; } }) };
    (storage as any).deleteObjectKey = async () => { deleted = true; };

    await expect(storage.createSnapshotGeneration('vsnap_01ABCDEF')).rejects.toThrow('continuation state');
    await expect(storage.removeVolumePage(100)).rejects.toThrow('continuation state');
    expect(manifestWritten).toBe(false);
    expect(deleted).toBe(false);
  });

  test('repeated continuation tokens fail instead of looping or duplicating memory', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    let calls = 0;
    (storage as any).listRecursive = async () => {
      calls += 1;
      return { entries: [], keys: [], nextCursor: 'same-token' };
    };
    await expect(storage.usage()).rejects.toThrow('repeated continuation token');
    expect(calls).toBe(2);
  });

  test('refuses an incomplete generation before deleting live data', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const snapshotId = 'vsnap_01ABCDEF';
    const sourcePrefix = `${storage.snapshotPrefix(snapshotId)}/data/`;
    let deleted = false;
    (storage as any).client = { file: (key: string) => ({
      exists: async () => key.endsWith('/manifest.json'),
      stat: async () => ({ size: 1024 }),
      json: async () => ({
        version: 2, snapshot_id: snapshotId, created_at: new Date().toISOString(),
        source_prefix: 'ignored', object_count: 2, size_bytes: 9,
        objects: [
          { path: 'a.txt', size: 4, etag: 'one' },
          { path: 'missing.txt', size: 5, etag: 'two' },
        ],
      }),
    }) };
    (storage as any).listAllRecursive = async (prefix: string) => prefix === sourcePrefix
      ? [{ key: `${sourcePrefix}a.txt`, size: 4, etag: 'one' }]
      : [];
    (storage as any).removeDataPage = async () => { deleted = true; return { deleted: 0, remaining: false }; };

    await expect(storage.restoreSnapshotGeneration(snapshotId)).rejects.toThrow('incomplete or has changed');
    expect(deleted).toBe(false);
  });

  test('lost operation ownership stops restore before destructive replacement', async () => {
    const storage = new SharedVolumeStorage(cfg, 'org_alice', 'vol_01ABC');
    const snapshotId = 'vsnap_01ABCDEF';
    const sourcePrefix = `${storage.snapshotPrefix(snapshotId)}/data/`;
    let removed = false;
    (storage as any).client = { file: () => ({
      exists: async () => true,
      stat: async () => ({ size: 1024 }),
      json: async () => ({
        version: 2, snapshot_id: snapshotId, created_at: new Date().toISOString(),
        source_prefix: 'ignored', object_count: 1, size_bytes: 4,
        objects: [{ path: 'a.txt', size: 4, etag: 'one' }],
      }),
    }) };
    (storage as any).listAllRecursive = async (prefix: string) => prefix === sourcePrefix
      ? [{ key: `${sourcePrefix}a.txt`, size: 4, etag: 'one' }]
      : [];
    (storage as any).removeDataPageGuarded = async () => { removed = true; return { deleted: 0, remaining: false }; };

    await expect(storage.restoreSnapshotGeneration(snapshotId, async () => {
      throw new Error('snapshot operation ownership changed');
    })).rejects.toThrow('ownership changed');
    expect(removed).toBe(false);
  });
});
