// An in-memory S3 bucket with the slice of Bun's S3Client the storage-leak
// reapers use (list / exists / file().stat() / file().text() / delete / write)
// plus a DeleteObjects stand-in. Records every mutation so a test can assert
// that a dry run touched nothing.
import type { S3Env } from '../storageLeakReap';

export type FakeObject = { size: number; etag: string; lastModified: Date; body?: string };

export class FakeBucket {
  readonly objects = new Map<string, FakeObject>();
  readonly deleted: string[] = [];
  readonly written: string[] = [];
  /** Keys whose HEAD throws (not a 404): the "we do not know" answer. */
  readonly headFails = new Set<string>();
  /** Keys DeleteObjects reports as failed. */
  readonly batchFails = new Set<string>();
  lists = 0;

  constructor(readonly bucket = 'test-bucket', readonly prefix = 'prod') {}

  put(key: string, o: { size?: number; etag?: string; ageMs?: number; lastModified?: Date } = {}): this {
    this.objects.set(key, {
      size: o.size ?? 100, etag: o.etag ?? `"etag-${key.length}"`,
      lastModified: o.lastModified ?? new Date(Date.now() - (o.ageMs ?? 0)),
    });
    return this;
  }

  has(key: string): boolean { return this.objects.has(key); }

  /** Mutations other than reads. */
  mutations(): number { return this.deleted.length + this.written.length; }

  readonly client = {
    list: async (o: { prefix?: string; maxKeys?: number; startAfter?: string }) => {
      this.lists++;
      const keys = [...this.objects.keys()].filter((k) => k.startsWith(o.prefix ?? '') && (!o.startAfter || k > o.startAfter)).sort();
      const max = o.maxKeys ?? 1000;
      const page = keys.slice(0, max);
      return {
        contents: page.map((k) => ({ key: k, size: this.objects.get(k)!.size, lastModified: this.objects.get(k)!.lastModified })),
        isTruncated: keys.length > max,
      };
    },
    exists: async (key: string) => {
      if (this.headFails.has(key)) throw new Error('HEAD 503 SlowDown');
      return this.objects.has(key);
    },
    file: (key: string) => ({
      stat: async () => {
        if (this.headFails.has(key)) throw new Error('HEAD 503 SlowDown');
        const o = this.objects.get(key);
        if (!o) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' });
        return { size: o.size, etag: o.etag, lastModified: o.lastModified };
      },
      text: async () => {
        const o = this.objects.get(key);
        if (!o || o.body === undefined) throw new Error('NoSuchKey');
        return o.body;
      },
    }),
    delete: async (key: string) => { this.deleted.push(key); this.objects.delete(key); },
    write: async (key: string, body: string) => {
      this.written.push(key);
      this.objects.set(key, { size: body.length, etag: '"w"', lastModified: new Date(), body });
    },
  };

  env(): S3Env {
    return {
      cfg: { bucket: this.bucket, endpoint: 'http://fake', access: 'a', secret: 's', region: 'us-east-1', prefix: this.prefix },
      client: this.client,
      batchDelete: async (keys: string[]) => {
        const errors: string[] = [];
        for (const k of keys) {
          if (this.batchFails.has(k)) { errors.push(k); continue; }
          this.deleted.push(k);
          this.objects.delete(k);
        }
        return { errors };
      },
    };
  }
}
