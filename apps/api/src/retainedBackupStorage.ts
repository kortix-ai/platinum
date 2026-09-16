import { AwsClient } from 'aws4fetch';
import { s3Cfg, type S3Cfg } from './s3';

export const MAX_RETAINED_BACKUP_BYTES = 5 * 1024 ** 3;
export type RetainedObjectStat = { size: number; etag: string; retentionId?: string; sourceEtag?: string };
export interface RetainedBackupStorage {
  bucket: string;
  prefix: string;
  stat(bucket: string, key: string): Promise<RetainedObjectStat | null>;
  copy(bucket: string, source: string, destination: string, etag: string, retentionId: string): Promise<{ etag: string }>;
  delete(bucket: string, key: string): Promise<void>;
  read(bucket: string, key: string): Promise<Response>;
}
export function normalizedBackupEtag(value: string): string {
  return value.replace(/&quot;|&#34;/g, '"').trim().replace(/^"|"$/g, '');
}
/** Conditional server-side copy; credentials and object locations never come from the caller. */
export function openRetainedBackupStorage(): RetainedBackupStorage | null {
  const cfg = s3Cfg();
  if (!cfg) return null;
  return createRetainedBackupStorage(cfg);
}

export function createRetainedBackupStorage(cfg: S3Cfg, request?: (url: string, init: RequestInit) => Promise<Response>): RetainedBackupStorage {
  const client = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3', retries: 0 });
  const send = request ?? ((url: string, init: RequestInit) => client.fetch(url, init));
  const encoded = (value: string) => value.split('/').map(encodeURIComponent).join('/');
  const url = (bucket: string, key: string) => `${cfg.endpoint.replace(/\/$/, '')}/${encodeURIComponent(bucket)}/${encoded(key)}`;
  return {
    bucket: cfg.bucket, prefix: cfg.prefix,
    async stat(bucket, key) {
      const response = await send(url(bucket, key), { method: 'HEAD', signal: AbortSignal.timeout(20_000) });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('Backup object metadata unavailable');
      const length = response.headers.get('content-length');
      const size = length === null ? NaN : Number(length);
      const etag = normalizedBackupEtag(response.headers.get('etag') ?? '');
      if (!Number.isSafeInteger(size) || size < 0 || !etag) throw new Error('Backup object metadata invalid');
      return { size, etag, retentionId: response.headers.get('x-amz-meta-retention-id') ?? undefined, sourceEtag: response.headers.get('x-amz-meta-source-etag') ?? undefined };
    },
    async copy(bucket, source, destination, etag, retentionId) {
      const response = await send(url(bucket, destination), {
        method: 'PUT', signal: AbortSignal.timeout(45_000),
        headers: {
          'x-amz-copy-source': `/${encodeURIComponent(bucket)}/${encoded(source)}`,
          'x-amz-copy-source-if-match': `"${etag}"`,
          'x-amz-metadata-directive': 'REPLACE',
          'x-amz-meta-retention-id': retentionId,
          'x-amz-meta-source-etag': etag,
          'content-type': 'application/octet-stream',
        },
      });
      const body = await response.text();
      // S3 can return an error XML body under HTTP 200.
      if (!response.ok || /<(?:\w+:)?Error(?:\s|>)/.test(body) || !/<(?:\w+:)?CopyObjectResult(?:\s|>)/.test(body) || !/<(?:\w+:)?ETag(?:\s|>)/.test(body)) {
        throw new Error('Backup copy was not confirmed');
      }
      const etagResult = normalizedBackupEtag(body.match(/<(?:\w+:)?ETag[^>]*>([\s\S]*?)<\/(?:\w+:)?ETag>/)?.[1] ?? '');
      if (!etagResult) throw new Error('Backup copy was not confirmed');
      return { etag: etagResult };
    },
    async read(bucket, key) {
      return send(url(bucket, key), { method: 'GET', signal: AbortSignal.timeout(300_000) });
    },
    async delete(bucket, key) {
      const response = await send(url(bucket, key), { method: 'DELETE', signal: AbortSignal.timeout(20_000) });
      if (!response.ok && response.status !== 404) throw new Error('Backup deletion was not confirmed');
    },
  };
}

export function retainedObjectMatches(stat: RetainedObjectStat | null, record: { id: string; sizeBytes: number; sourceEtag: string }): boolean {
  return !!stat && stat.size === record.sizeBytes && stat.retentionId === record.id && stat.sourceEtag === record.sourceEtag;
}
