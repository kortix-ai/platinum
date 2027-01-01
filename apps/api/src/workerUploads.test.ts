// Unfinished multipart uploads in Worker folders: parsed, measured, aborted.
// The real client against a real store: workerUploads.int.test.ts (MinIO,
// exact keys) and, for prefix listing, the Scaleway run noted in the PR.
import { test, expect } from 'bun:test';
import { parseUploadList, parsePartList, sweepUploads, WORKER_UPLOAD_ABORT_MS, type UploadsClient, type WorkerUpload } from './workerUploads';

const LIST = (uploads: string, extra = '') => `<?xml version="1.0" encoding="UTF-8"?>
<ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>b</Bucket><KeyMarker></KeyMarker><UploadIdMarker></UploadIdMarker>${extra}<MaxUploads>1000</MaxUploads>${uploads}</ListMultipartUploadsResult>`;
const UP = (key: string, id: string, at: string) => `<Upload><Key>${key}</Key><UploadId>${id}</UploadId><Initiator><ID>x</ID></Initiator><StorageClass>STANDARD</StorageClass><Initiated>${at}</Initiated></Upload>`;

test('an upload listing is parsed, XML entities decoded, and a complete listing has no next page', () => {
  const r = parseUploadList(LIST(UP('orgs/o/workers/w/a&amp;b &lt;x&gt;.bin', 'u1', '2026-11-16T10:00:00.000Z') + UP('orgs/o/workers/w/c', 'u2', '2026-11-01T00:00:00Z'), '<IsTruncated>false</IsTruncated>'));
  expect(r.uploads).toEqual([
    { key: 'orgs/o/workers/w/a&b <x>.bin', uploadId: 'u1', initiated: Date.parse('2026-11-16T10:00:00.000Z') },
    { key: 'orgs/o/workers/w/c', uploadId: 'u2', initiated: Date.parse('2026-11-01T00:00:00Z') },
  ]);
  expect(r.next).toBeUndefined();
});

test('a truncated listing names the next page from the markers outside the Upload blocks', () => {
  // A key inside an <Upload> that looks like a marker must not be read as one.
  const r = parseUploadList(LIST(UP('orgs/o/workers/w/NextKeyMarker', 'u1', '2026-11-16T10:00:00Z'), '<IsTruncated>true</IsTruncated><NextKeyMarker>orgs/o/workers/w/z</NextKeyMarker><NextUploadIdMarker>u9</NextUploadIdMarker>'));
  expect(r.next).toEqual({ key: 'orgs/o/workers/w/z', uploadId: 'u9' });
  expect(() => parseUploadList(LIST('', '<IsTruncated>true</IsTruncated>'))).toThrow(/NextKeyMarker/);
  // An error body (or anything else) is not an empty listing.
  expect(() => parseUploadList('<Error><Code>AccessDenied</Code></Error>')).toThrow(/not a ListMultipartUploadsResult/);
});

test('a part listing sums every part, pages on NextPartNumberMarker, and refuses an error body', () => {
  const P = (n: number, size: number) => `<Part><PartNumber>${n}</PartNumber><ETag>"e"</ETag><Size>${size}</Size></Part>`;
  expect(parsePartList(`<ListPartsResult><IsTruncated>false</IsTruncated>${P(1, 5242880)}${P(2, 1234)}</ListPartsResult>`)).toEqual({ bytes: 5244114 });
  expect(parsePartList(`<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>2</NextPartNumberMarker>${P(1, 1)}${P(2, 2)}</ListPartsResult>`)).toEqual({ bytes: 3, next: '2' });
  expect(parsePartList('<ListPartsResult><IsTruncated>false</IsTruncated></ListPartsResult>')).toEqual({ bytes: 0 });
  expect(() => parsePartList('<Error><Code>NoSuchUpload</Code></Error>')).toThrow(/not a ListPartsResult/);
});

/** A store holding uploads, listed `pageSize` at a time the way S3 lists them (key, then upload id). */
function store(uploads: Array<WorkerUpload & { bytes: number }>, opts: { pageSize?: number; failAbort?: string; failParts?: string; failList?: boolean } = {}) {
  const live = [...uploads].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : a.uploadId < b.uploadId ? -1 : 1);
  const calls: string[] = [];
  const client: UploadsClient = {
    async list(prefix, marker) {
      if (opts.failList) throw new Error('503 SlowDown');
      calls.push(`list ${prefix}${marker ? ` after ${marker.key}#${marker.uploadId}` : ''}`);
      const all = live.filter((u) => u.key.startsWith(prefix));
      const at = marker ? all.findIndex((u) => u.key === marker.key && u.uploadId === marker.uploadId) + 1 : 0;
      const size = opts.pageSize ?? 1000;
      const page = all.slice(at, at + size);
      const last = page[page.length - 1];
      return { uploads: page.map(({ key, uploadId, initiated }) => ({ key, uploadId, initiated })), next: at + size < all.length && last ? { key: last.key, uploadId: last.uploadId } : undefined };
    },
    async partBytes(key, uploadId) {
      if (opts.failParts === uploadId) throw new Error('ListParts HTTP 500');
      calls.push(`parts ${uploadId}`);
      return live.find((u) => u.key === key && u.uploadId === uploadId)?.bytes ?? 0;
    },
    async abort(key, uploadId) {
      if (opts.failAbort === uploadId) throw new Error('AbortMultipartUpload HTTP 500');
      calls.push(`abort ${uploadId}`);
      const i = live.findIndex((u) => u.key === key && u.uploadId === uploadId);
      if (i >= 0) live.splice(i, 1);
    },
  };
  return { client, live, calls };
}

const NOW = Date.parse('2026-11-16T12:00:00Z');
const DAY = 86_400_000;
const folder = (k: string) => /^orgs\/([^/]+)\/workers\/([^/]+)\//.exec(k)?.slice(1, 3).join('/') ?? null;

test('the meter\'s sweep: an upload older than seven days is aborted, a newer one is measured into its folder', () => {
  expect(WORKER_UPLOAD_ABORT_MS).toBe(7 * DAY);
  return (async () => {
    const s = store([
      { key: 'orgs/o1/workers/w1/r2/a', uploadId: 'old', initiated: NOW - 8 * DAY, bytes: 50 },
      { key: 'orgs/o1/workers/w1/r2/b', uploadId: 'new', initiated: NOW - 6 * DAY, bytes: 5_000_000 },
      { key: 'orgs/o1/workers/w1/r2/b', uploadId: 'new2', initiated: NOW - 1000, bytes: 7 },   // same key, second upload
      { key: 'orgs/o1/workers/w2/x', uploadId: 'w2', initiated: NOW, bytes: 3 },
      { key: 'orgs/o2/workers/w1/x', uploadId: 'o2', initiated: NOW, bytes: 11 },
    ]);
    const r = await sweepUploads(s.client, 'orgs/', NOW - WORKER_UPLOAD_ABORT_MS, folder);
    expect(r).toMatchObject({ uploads: 5, aborted: 1, failed: 0 });
    expect([...r.bytes].sort()).toEqual([['o1/w1', 5_000_007], ['o1/w2', 3], ['o2/w1', 11]]);
    expect(s.live.map((u) => u.uploadId).sort()).toEqual(['new', 'new2', 'o2', 'w2']);
    expect(s.calls).not.toContain('parts old');   // an aborted upload is not measured
  })();
});

test('only what the group names is touched: an upload outside a Worker folder is neither aborted nor measured', async () => {
  const s = store([
    { key: 'orgs/o1/vols/v1/chunk', uploadId: 'vol', initiated: NOW - 30 * DAY, bytes: 1 },
    { key: 'orgs/o1/workers/w1/a', uploadId: 'w', initiated: NOW - 30 * DAY, bytes: 1 },
  ]);
  const r = await sweepUploads(s.client, 'orgs/', NOW - WORKER_UPLOAD_ABORT_MS, folder);
  expect(r).toMatchObject({ uploads: 1, aborted: 1 });
  expect(s.live.map((u) => u.uploadId)).toEqual(['vol']);
  // Nor a key the provider returned outside the prefix it was asked for.
  const stray = store([{ key: 'orgs/o1/workers/w2/a', uploadId: 'stray', initiated: 0, bytes: 1 }]);
  stray.client.list = async () => ({ uploads: [{ key: 'orgs/o1/workers/w2/a', uploadId: 'stray', initiated: 0 }] });
  const d = await sweepUploads(stray.client, 'orgs/o1/workers/w1/', Infinity, () => 'w1');
  expect(d).toMatchObject({ uploads: 0, aborted: 0 });
  expect(stray.live).toHaveLength(1);
});

test('delete\'s sweep (Infinity) aborts every upload in the folder whatever its age, across pages', async () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ key: `orgs/o1/workers/gone/k${i}`, uploadId: `u${i}`, initiated: NOW - i, bytes: 1 }));
  const s = store([...many, { key: 'orgs/o1/workers/gone-too/k', uploadId: 'neighbour', initiated: 0, bytes: 1 }], { pageSize: 2 });
  const prefix = 'orgs/o1/workers/gone/';
  const r = await sweepUploads(s.client, prefix, Infinity, (k) => k.startsWith(prefix) ? 'gone' : null);
  expect(r).toMatchObject({ uploads: 7, aborted: 7, failed: 0 });
  expect(s.live.map((u) => u.uploadId)).toEqual(['neighbour']);
  // Each page was asked for after the previous page's last upload, never from the start again.
  expect(s.calls.filter((c) => c.startsWith('list')).length).toBe(4);
});

test('an unreadable start time is kept and measured (never aborted for age), but delete still aborts it', async () => {
  const s = store([{ key: 'orgs/o1/workers/w1/a', uploadId: 'nan', initiated: NaN, bytes: 9 }]);
  const r = await sweepUploads(s.client, 'orgs/', NOW - WORKER_UPLOAD_ABORT_MS, folder);
  expect(r).toMatchObject({ uploads: 1, aborted: 0 });
  expect(r.bytes.get('o1/w1')).toBe(9);
  const d = await sweepUploads(s.client, 'orgs/o1/workers/w1/', Infinity, () => 'w1');
  expect(d).toMatchObject({ aborted: 1 });
});

test('a failed abort or part listing is counted and left for the next pass; a failed listing throws', async () => {
  const s = store([
    { key: 'orgs/o1/workers/w1/a', uploadId: 'stuck', initiated: 0, bytes: 1 },
    { key: 'orgs/o1/workers/w1/b', uploadId: 'unsized', initiated: NOW, bytes: 1 },
    { key: 'orgs/o1/workers/w1/c', uploadId: 'fine', initiated: NOW, bytes: 4 },
  ], { failAbort: 'stuck', failParts: 'unsized' });
  const r = await sweepUploads(s.client, 'orgs/', NOW - WORKER_UPLOAD_ABORT_MS, folder);
  expect(r).toMatchObject({ uploads: 3, aborted: 0, failed: 2 });
  expect(r.bytes.get('o1/w1')).toBe(4);
  expect(s.live).toHaveLength(3);
  await expect(sweepUploads(store([], { failList: true }).client, 'orgs/', 0, folder)).rejects.toThrow(/SlowDown/);
});

test('the sweep asks about up to 16 uploads at once, not one at a time', async () => {
  // 2026-11-18 review: an empty upload is free to start, and one ListParts each,
  // in series, put a million of them hours in front of every org's measurement.
  const uploads = Array.from({ length: 40 }, (_, i) => ({ key: `orgs/o1/workers/w1/k${i}`, uploadId: `u${i}`, initiated: NOW, bytes: 2 }));
  let inFlight = 0, peak = 0;
  const client: UploadsClient = {
    async list() { return { uploads: uploads.map(({ key, uploadId, initiated }) => ({ key, uploadId, initiated })) }; },
    async partBytes() {
      peak = Math.max(peak, ++inFlight);
      await Bun.sleep(5);
      inFlight--;
      return 2;
    },
    async abort() { throw new Error('nothing here is old enough to abort'); },
  };
  const r = await sweepUploads(client, 'orgs/', NOW - WORKER_UPLOAD_ABORT_MS, folder);
  expect(r).toMatchObject({ uploads: 40, aborted: 0, failed: 0 });
  expect(r.bytes.get('o1/w1')).toBe(80);
  expect(peak).toBe(16);
});
