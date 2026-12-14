// Where full profile archives live: one object per version, sealed before it is written
// (profileArchive.ts), in the HOME region's bucket.
//
// Profiles are global: a browser in any region may start from one, and the row that names an
// archive is in the global database, written through dbGlobal from every region. The archive
// follows the row: the home region's bucket is the one store every control plane already reaches.
// The home region's own control plane writes it as PT_S3_BUCKET; a regional one reaches it as its
// peer store, PT_S3_PEER_* (the store it copies templates from, regions.ts bucketForRegion). One
// copy, read where it is needed, means no replication lag between a save and a load elsewhere and
// nothing to reconcile; a load in another region pays one cross-region read of the archive (MBs to
// tens of MBs). A control plane that reaches neither has no full profiles: 503
// profile_storage_unavailable, and state profiles work as before.
//
// Keys: <prefix>/browser-profiles/<org>/<profile>/v<version>.ptpa. The row keeps the bucket and
// the full key, so an archive stays readable and deletable if the prefix is later changed.

import { isHomeRegion } from '../cpRegion';
import { makeClient, peerS3Cfg, s3Cfg, type S3Cfg } from '../s3';

export interface ProfileArchiveStore {
  readonly bucket: string;
  /** The full object key for a logical one (the configured prefix applied). */
  keyFor(logical: string): string;
  put(key: string, body: ReadableStream<Uint8Array>): Promise<void>;
  get(key: string): Promise<ReadableStream<Uint8Array>>;
  delete(key: string): Promise<void>;
}

/** The home region's bucket, as this control plane reaches it, or null when it cannot. */
export function profileStoreCfg(): S3Cfg | null {
  return isHomeRegion() ? s3Cfg() : peerS3Cfg();
}

function s3Store(cfg: S3Cfg): ProfileArchiveStore {
  const client = makeClient(cfg);
  return {
    bucket: cfg.bucket,
    keyFor: (logical) => (cfg.prefix ? `${cfg.prefix}/${logical}` : logical),
    // A streamed body is a multipart upload; a body that errors aborts it.
    async put(key, body) { await client.write(key, new Response(body), { type: 'application/octet-stream' }); },
    async get(key) { return client.file(key).stream(); },
    async delete(key) { await client.delete(key); },
  };
}

let override: ProfileArchiveStore | null | undefined;
/** Tests: the store to use instead of the configured bucket (null: none); undefined restores it. */
export function setProfileArchiveStoreForTests(s: ProfileArchiveStore | null | undefined): void { override = s; }

/** The store for a version recorded in `bucket`, or the current one when none is named.
 *  Null when this control plane has no store, or not that bucket. */
export function profileArchiveStore(bucket?: string): ProfileArchiveStore | null {
  const store = override !== undefined ? override : (() => { const cfg = profileStoreCfg(); return cfg ? s3Store(cfg) : null; })();
  if (!store || (bucket !== undefined && store.bucket !== bucket)) return null;
  return store;
}

export const archiveObjectKey = (orgId: string, profileId: string, version: number) =>
  `browser-profiles/${orgId}/${profileId}/v${version}.ptpa`;

/** A store in memory, for tests: what was written, read back; deletes recorded. */
export function memoryArchiveStore(bucket = 'mem-bucket'): ProfileArchiveStore & { objects: Map<string, Uint8Array>; deleted: string[]; failNextPut?: Error } {
  const objects = new Map<string, Uint8Array>();
  const deleted: string[] = [];
  const store = {
    bucket, objects, deleted, failNextPut: undefined as Error | undefined,
    keyFor: (logical: string) => `test/${logical}`,
    async put(key: string, body: ReadableStream<Uint8Array>) {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      if (store.failNextPut) { const e = store.failNextPut; store.failNextPut = undefined; throw e; }
      objects.set(key, bytes);
    },
    async get(key: string) {
      const b = objects.get(key);
      if (!b) throw new Error(`no such object: ${key}`);
      return new Response(b).body!;
    },
    async delete(key: string) { deleted.push(key); objects.delete(key); },
  };
  return store;
}
