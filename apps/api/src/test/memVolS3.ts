// An in-memory volume bucket with the slice of Bun's S3Client that vol/s3.ts
// getObject, statObject and putObject use (file().arrayBuffer / stat, write).
// A test drops or corrupts objects to play a store that lost acknowledged
// writes, and reads `puts` / `gets` to see what the code under test did.
import type { VolS3 } from '../vol/s3';

const notFound = () => Object.assign(new Error('NoSuchKey: The specified key does not exist (404)'), { code: 'NoSuchKey' });

export class MemVolS3 implements VolS3 {
  readonly objects = new Map<string, { body: Uint8Array; at: number }>();
  readonly puts: string[] = [];
  readonly gets: string[] = [];
  readonly heads: string[] = [];
  /** Keys whose reads throw a 503 (not a 404): the store does not answer. */
  readonly failing = new Set<string>();
  /** Runs before a whole-object read of the key answers: something else moving meanwhile. */
  readonly onGet = new Map<string, () => Promise<void>>();
  readonly cfg = { bucket: 'mem', endpoint: 'http://mem.invalid', access: 'a', secret: 's', region: 'us-east-1', prefix: 'prod' };

  readonly client = {
    file: (key: string) => ({
      arrayBuffer: async () => {
        this.gets.push(key);
        const hook = this.onGet.get(key);
        if (hook) { this.onGet.delete(key); await hook(); }
        if (this.failing.has(key)) throw Object.assign(new Error('503 ServiceUnavailable'), { code: 'ServiceUnavailable' });
        const o = this.objects.get(key);
        if (!o) throw notFound();
        return o.body.slice().buffer;
      },
      stat: async () => {
        this.heads.push(key);
        if (this.failing.has(key)) throw Object.assign(new Error('503 ServiceUnavailable'), { code: 'ServiceUnavailable' });
        const o = this.objects.get(key);
        if (!o) throw notFound();
        return { size: o.body.length, lastModified: new Date(o.at) };
      },
    }),
    write: async (key: string, body: string | Uint8Array) => {
      this.puts.push(key);
      this.objects.set(key, { body: typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body), at: Date.now() });
    },
  };

  put(key: string, body: Uint8Array): this { this.objects.set(key, { body: new Uint8Array(body), at: Date.now() }); return this; }
}
