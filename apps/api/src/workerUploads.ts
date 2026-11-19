// UNFINISHED MULTIPART UPLOADS IN WORKER FOLDERS.
//
// Both storage gateways forward multipart (the CP's /v1/worker-storage and the
// host's cell gateway, cell_s3_forward.go): CreateMultipartUpload, UploadPart,
// Complete, Abort. The parts of an upload that is never completed or aborted
// are stored, and the object store bills Platinum for them, but they are not
// objects: an object LIST does not show them. Found by the 2026-11-16 abuse
// audit, two consequences:
//  - The meter (workerStorageMeter.ts) sums an object LIST, so a Worker could
//    keep parts (up to 10,000 x 5 GiB per upload) and never be measured.
//  - DELETE /v1/workers/:name deleted the folder's objects and left its
//    uploads, so a deleted Worker's parts stayed in the bucket for good.
//
// So the meter counts the parts of every upload under a Worker folder and
// aborts any upload started more than WORKER_UPLOAD_ABORT_MS ago, and Worker
// DELETE aborts every upload under the folder. Seven days is R2's default
// lifecycle rule for unfinished uploads, the store a Worker's R2 binding
// stands in for; celld and an S3 client finish an upload in minutes.
//
// Signed with aws4fetch, as casGC.ts does: Bun's S3Client has no multipart
// listing or abort. Path-style, at the bucket root, like the meter's listing.
import type { S3Cfg } from './s3';

/** An upload older than this is aborted by the meter. R2's default lifecycle rule. */
export const WORKER_UPLOAD_ABORT_MS = 7 * 86_400_000;

export type WorkerUpload = { key: string; uploadId: string; initiated: number };

/** The three S3 calls this needs; tests pass a fake. */
export type UploadsClient = {
  /** One page of ListMultipartUploads under `prefix`. */
  list(prefix: string, marker?: { key: string; uploadId: string }): Promise<{ uploads: WorkerUpload[]; next?: { key: string; uploadId: string } }>;
  /** The bytes an upload's parts hold (every page of ListParts). */
  partBytes(key: string, uploadId: string): Promise<number>;
  /** AbortMultipartUpload. An upload already gone is not an error. */
  abort(key: string, uploadId: string): Promise<void>;
};

export type UploadSweep = {
  /** Uploads seen under the prefix. */
  uploads: number;
  aborted: number;
  /** Uploads whose abort or part listing failed: left for the next pass. */
  failed: number;
  /** Part bytes of the uploads kept, by group. */
  bytes: Map<string, number>;
};

const unescapeXml = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) =>
  e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : e === 'apos' ? "'"
    : String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
const tag = (xml: string, name: string): string | undefined => {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? unescapeXml(m[1]!) : undefined;
};
const blocks = (xml: string, name: string): string[] => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g'))].map((m) => m[1]!);

/** ListMultipartUploads XML: the uploads and the next page's markers (none when the listing is complete). */
export function parseUploadList(xml: string): { uploads: WorkerUpload[]; next?: { key: string; uploadId: string } } {
  if (!xml.includes('<ListMultipartUploadsResult')) throw new Error(`not a ListMultipartUploadsResult: ${xml.slice(0, 200)}`);
  const uploads = blocks(xml, 'Upload').map((b) => ({
    key: tag(b, 'Key') ?? '', uploadId: tag(b, 'UploadId') ?? '', initiated: Date.parse(tag(b, 'Initiated') ?? ''),
  })).filter((u) => u.key && u.uploadId);
  // Only the elements outside <Upload> blocks describe the listing itself.
  const head = xml.replace(/<Upload>[\s\S]*?<\/Upload>/g, '');
  if (tag(head, 'IsTruncated') !== 'true') return { uploads };
  const key = tag(head, 'NextKeyMarker') ?? '';
  const uploadId = tag(head, 'NextUploadIdMarker') ?? '';
  if (!key) throw new Error('upload listing is truncated without a NextKeyMarker');
  return { uploads, next: { key, uploadId } };
}

/** ListParts XML: the bytes on this page and the next page's marker. */
export function parsePartList(xml: string): { bytes: number; next?: string } {
  if (!xml.includes('<ListPartsResult')) throw new Error(`not a ListPartsResult: ${xml.slice(0, 200)}`);
  const bytes = blocks(xml, 'Part').reduce((a, b) => a + (Math.max(0, Math.trunc(Number(tag(b, 'Size') ?? 0))) || 0), 0);
  const head = xml.replace(/<Part>[\s\S]*?<\/Part>/g, '');
  if (tag(head, 'IsTruncated') !== 'true') return { bytes };
  const next = tag(head, 'NextPartNumberMarker');
  if (!next) throw new Error('part listing is truncated without a NextPartNumberMarker');
  return { bytes, next };
}

export function workerUploadsClient(cfg: S3Cfg): UploadsClient {
  let aws: Promise<any> | null = null;
  const signer = () => aws ??= import('aws4fetch').then(({ AwsClient }) =>
    new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3' }));
  const base = `${cfg.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(cfg.bucket)}`;
  const objectUrl = (key: string) => `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const call = async (url: URL | string, method: string) => {
    const res: Response = await (await signer()).fetch(url.toString(), { method });
    return { status: res.status, body: await res.text() };
  };
  return {
    async list(prefix, marker) {
      const url = new URL(base);
      url.searchParams.set('uploads', '');
      url.searchParams.set('prefix', prefix);
      if (marker) { url.searchParams.set('key-marker', marker.key); url.searchParams.set('upload-id-marker', marker.uploadId); }
      const r = await call(url, 'GET');
      if (r.status !== 200) throw new Error(`ListMultipartUploads HTTP ${r.status}: ${r.body.slice(0, 200)}`);
      return parseUploadList(r.body);
    },
    async partBytes(key, uploadId) {
      let total = 0;
      let marker: string | undefined;
      do {
        const url = new URL(objectUrl(key));
        url.searchParams.set('uploadId', uploadId);
        if (marker) url.searchParams.set('part-number-marker', marker);
        const r = await call(url, 'GET');
        if (r.status !== 200) throw new Error(`ListParts HTTP ${r.status}: ${r.body.slice(0, 200)}`);
        const page = parsePartList(r.body);
        total += page.bytes;
        marker = page.next;
      } while (marker);
      return total;
    },
    async abort(key, uploadId) {
      const url = new URL(objectUrl(key));
      url.searchParams.set('uploadId', uploadId);
      const r = await call(url, 'DELETE');
      // 204 aborted; 404 NoSuchUpload: completed or aborted meanwhile.
      if (r.status !== 204 && r.status !== 200 && r.status !== 404) throw new Error(`AbortMultipartUpload HTTP ${r.status}: ${r.body.slice(0, 200)}`);
    },
  };
}

/**
 * Every upload under `prefix` that `group` names (null: not ours, never
 * touched): abort those started before `abortBefore` (ms since the epoch;
 * Infinity aborts all), and sum the part bytes of the rest by group. A failed
 * listing throws; a failed abort or part listing counts in `failed` and is
 * left for the next pass.
 */
export async function sweepUploads(client: UploadsClient, prefix: string, abortBefore: number, group: (key: string) => string | null): Promise<UploadSweep> {
  const out: UploadSweep = { uploads: 0, aborted: 0, failed: 0, bytes: new Map() };
  let marker: { key: string; uploadId: string } | undefined;
  // SWEEP_CONCURRENCY at a time, not one: an empty upload is free to start, and
  // one ListParts round trip each (~50 ms) put a million of them 14 h in front
  // of every org's measurement, which runs after the sweep (2026-11-18 review).
  const one = async (u: WorkerUpload) => {
    // The provider is asked for this prefix only; never act on a key outside it.
    const g = u.key.startsWith(prefix) ? group(u.key) : null;
    if (g === null) return;
    out.uploads++;
    try {
      // An unreadable start time is kept (and measured) unless everything
      // goes: aborting on a date we cannot read could end a live upload on
      // every pass, where keeping it only costs its bytes, which are billed.
      const old = Number.isFinite(u.initiated) ? u.initiated < abortBefore : abortBefore === Infinity;
      if (old) {
        await client.abort(u.key, u.uploadId);
        out.aborted++;
      } else {
        const n = await client.partBytes(u.key, u.uploadId);
        out.bytes.set(g, (out.bytes.get(g) ?? 0) + n);
      }
    } catch (e: any) {
      out.failed++;
      console.warn(`[worker-uploads] ${u.key} upload ${u.uploadId.slice(0, 16)}: ${e?.message ?? e}`);
    }
  };
  do {
    const page = await client.list(prefix, marker);
    for (let i = 0; i < page.uploads.length; i += SWEEP_CONCURRENCY) {
      await Promise.all(page.uploads.slice(i, i + SWEEP_CONCURRENCY).map(one));
    }
    marker = page.next;
  } while (marker);
  return out;
}
const SWEEP_CONCURRENCY = 16;
