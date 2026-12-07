// Where recording chunks live: this region's bucket (PT_S3_BUCKET), as sealed objects
// (recordingSeal.ts). A recording is regional like its browser, so its bytes stay in the region
// that recorded them and are read only by that region's control planes.
//
// Keys: <prefix>/browser-recordings/<org>/<browser>/<recording>/<seq>-<random>.ptrc. A chunk's row
// keeps its full key and its recording keeps the bucket, so a later prefix change strands nothing;
// the random part means a chunk stored twice by a lost race is two objects, never one object under
// two sealed headers (the loser deletes its own).

import { randomBytes } from 'node:crypto';
import { makeClient, s3Cfg, type S3Cfg } from '../s3';

export interface RecordingStore {
  readonly bucket: string;
  keyFor(orgId: string, browserId: string, recordingId: string, seq: number): string;
  put(key: string, body: Uint8Array): Promise<void>;
  /** Object bytes [start, end). */
  getRange(key: string, start: number, end: number): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
}

function s3Store(cfg: S3Cfg): RecordingStore {
  const client = makeClient(cfg);
  return {
    bucket: cfg.bucket,
    keyFor: (o, b, r, seq) => `${cfg.prefix ? `${cfg.prefix}/` : ''}browser-recordings/${o}/${b}/${r}/${String(seq).padStart(6, '0')}-${randomBytes(4).toString('hex')}.ptrc`,
    async put(key, body) { await client.write(key, body, { type: 'application/octet-stream' }); },
    async getRange(key, start, end) { return new Uint8Array(await client.file(key).slice(start, end).arrayBuffer()); },
    async delete(key) { await client.delete(key); },
  };
}

let override: RecordingStore | null | undefined;
/** Tests: the store to use instead of the bucket (null: none); undefined restores it. */
export function setRecordingStoreForTests(s: RecordingStore | null | undefined): void { override = s; }

/** This region's store, or null when this control plane has no bucket. `bucket`: only when it is that one. */
export function recordingStore(bucket?: string): RecordingStore | null {
  const store = override !== undefined ? override : (() => { const cfg = s3Cfg(); return cfg ? s3Store(cfg) : null; })();
  if (!store || (bucket !== undefined && store.bucket !== bucket)) return null;
  return store;
}

/** A store in memory, for tests. */
export function memoryRecordingStore(bucket = 'mem-bucket'): RecordingStore & { objects: Map<string, Uint8Array>; deleted: string[]; failPuts: number; failDeletes: number } {
  const objects = new Map<string, Uint8Array>();
  const deleted: string[] = [];
  const store = {
    bucket, objects, deleted, failPuts: 0, failDeletes: 0,
    keyFor: (o: string, b: string, r: string, seq: number) => `test/browser-recordings/${o}/${b}/${r}/${seq}-${randomBytes(4).toString('hex')}.ptrc`,
    async put(key: string, body: Uint8Array) {
      if (store.failPuts > 0) { store.failPuts--; throw new Error('put refused (test)'); }
      objects.set(key, new Uint8Array(body));
    },
    async getRange(key: string, start: number, end: number) {
      const b = objects.get(key);
      if (!b) throw new Error(`no such object: ${key}`);
      return b.subarray(start, Math.min(end, b.length));
    },
    async delete(key: string) {
      if (store.failDeletes > 0) { store.failDeletes--; throw new Error('delete refused (test)'); }
      deleted.push(key); objects.delete(key);
    },
  };
  return store;
}
