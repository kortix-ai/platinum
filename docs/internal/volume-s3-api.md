# Volume S3 API

An org's volumes as S3 buckets; a file's path in the volume is its key. Separate
from bring-your-own object storage (`vol/source`): there the customer's bucket
feeds a volume; here the volume *is* the bucket.

```
aws s3 cp model.bin s3://my-volume/models/model.bin --endpoint-url https://api.platinum.dev/v1/s3
```

Code: `apps/api/src/api/volumeS3.ts` (the translator), `sigv4.ts` (request
authentication, shared with worker storage), `vol/s3Listing.ts` (S3 key order),
`vol/s3Multipart.ts` (part staging), `internalRequest.ts`.

## Endpoint

Path-style only: `/<bucket>/<key>`, served two ways by one middleware mounted
ahead of every route in `server.ts` (`volumeS3Front`):

- on any host whose first label is `s3` (`s3.platinum.dev`, `s3.localhost`), at the root;
- under `/v1/s3` on the API's own host, which needs no DNS or certificate.

Virtual-host style (`<bucket>.s3.<domain>`) is not served: it needs a wildcard
DNS name and certificate, and volume names allow upper case and `_`, which a
host name cannot carry. Path-style is what every S3 client can be set to.

## Design: two candidates

1. **Translator over the files API (chosen).** Each S3 call becomes one or more
   `/v1/volumes/...` requests sent through the app in process, carrying the
   caller's identity on the Request object (`internalRequest.ts`; nothing from
   outside can construct one). The files API stays the single owner of what a
   write, read, list, copy or delete means on a block or a shared volume, and
   every gate it has applies to S3 unchanged: scopes, suspension, tombstone,
   spend limits, credits, volume and org quotas, the per-org file rate and
   transfer caps, and audit (`volume.file.write` etc., attributed to the key).
2. **A second front end over `vol/*`.** Call `writeFile`, `listFiles`,
   `sfsFiles.*` directly. Faster by a few in-process hops, but it re-implements
   the volume gate, spend gate, folder-fit checks, write slots, transfer
   admission and audit, and splits block/shared branching across two owners.

The translator is the smaller module and keeps one owner per concept. Its only
direct database reads are the credential lookup and `resolveVolume` (the volume
id and type, for multipart staging and for big writes).

## Authentication

SigV4: header auth, presigned URLs (up to 7 days), payload modes hex sha256,
`UNSIGNED-PAYLOAD`, and aws-chunked (`STREAMING-UNSIGNED-PAYLOAD-TRAILER`, which
the aws CLI uses over HTTPS, and the signed `STREAMING-AWS4-HMAC-SHA256-PAYLOAD[-TRAILER]`,
each chunk's signature checked; a chunk at most 16 MiB, clients send 8 KiB to
1 MiB). Any region in the credential scope is accepted.

- **Access key id** = an org API key's public prefix (`pt_live_xxxx`).
- **Secret** = `HMAC(credentialKey('platinum/volume-s3/v1'), prefix + "\n" + key hash)`,
  where `credentialKey` derives from `PT_BAUTH_SECRET` (as worker storage
  credentials do). Nothing new is stored. Making it needs the CP secret, and a
  database read alone does not give it.
- `POST /v1/volumes/s3-credentials`, called with the API key, answers
  `{access_key_id, secret_access_key, endpoint, region}`. The same answer every
  time. A `volumes:read` key may call it (`scopes.ts`) and gets a read-only
  credential; a session (no key) is told to use a key.
- Each request authenticates through the same function a bearer key does
  (`auth.ts apiKeyAuth`): revoked, expired, removed-member, banned-user,
  machine and tombstoned keys all fail. Only `role: org` keys are served.
  Revocation lands within the auth cache window, as for bearer keys.
- A signed sha256 and a Content-MD5 are checked as the body streams; the last
  chunk is held back until they match, so a replayed signature with a
  different body never reaches the volume (`sigv4.ts checkDigests`).
- So is a flexible checksum (`x-amz-checksum-crc32|crc32c|sha1|sha256`): a
  header, an aws-chunked trailer (`x-amz-trailer`), or, on a presigned URL, the
  query parameter an SDK hoists it into. A mismatch is `BadDigest`; two at once
  `InvalidRequest`. `crc64nvme` is accepted unchecked and not stored.
  A presigned PUT made by the JavaScript S3 SDK v3 (3.729 on) with its
  default `requestChecksumCalculation` declares the CRC32 of an empty body in
  its query, so a browser sending real bytes on it gets `BadDigest`: presign
  with `requestChecksumCalculation: 'WHEN_REQUIRED'`.

### Scoped credentials

`POST /v1/volumes/s3-credentials` with a body `{volume, prefix?, access?,
ttl_seconds?, max_object_bytes?, content_types?}` mints a credential for one
volume (bucket), keys under `prefix`, `access` `read` (default) or
`read-write`, expiring after `ttl_seconds` (default 3600, 60 to 604800), and
optionally the largest object and the Content-Types a write may have. It
answers `{access_key_id, secret_access_key, endpoint, region, bucket, prefix,
access, expires_at, ...}`.

- The access key id (`PTV1…`) carries the grant; the secret is an HMAC of the
  id (`scopedCredential.ts`, the mechanism Worker storage credentials use, whose
  ids and secrets are unchanged). Nothing is stored.
- A request authenticates as the minting API key (its scopes, suspension,
  revocation, member and ban checks) and is then held to the grant: the bucket
  must be the volume it was minted for, by id (a volume deleted and made again
  by name is not reached); every key, a list's `prefix`, each DeleteObjects
  key (a per-key `AccessDenied`) and a copy's source must be under the prefix;
  ListBuckets lists that one bucket; a read credential writes nothing; bucket
  create, delete, `?cors` and `?lifecycle` are refused.
- A read-write credential needs a key that may write volumes.

One S3 write is one token of the org's mutation budget (`writeLimit.ts`);
the files-API requests it sends are exempt (`server.ts`). DeleteObjects is one
token per key (the call's own token covers its first): a key past the budget is
not attempted and answers a per-key `SlowDown` in the result. Part uploads are
exempt, as block uploads are.

## Operations

| S3 call | Files API | Notes |
|---|---|---|
| ListBuckets | `GET /v1/volumes` (paged, to 10k) | non-temporary volumes; name = bucket |
| HeadBucket, GetBucketLocation | `GET /:v/files?path=/&limit=1` | location answers empty (us-east-1) |
| GetBucketVersioning | none | never enabled: `versionId=null` names the current object; any other `versionId` (on a request or a copy source) is `400 InvalidArgument` |
| CreateBucket | `POST /v1/volumes {name}` | type is the create default (`createFsType`); TooManyBuckets past `max_volumes` |
| DeleteBucket | walk, then `DELETE /:v` | BucketNotEmpty while any file or link exists, or when 1000 folder listings do not prove it empty; empty folders go with the volume; staged uploads dropped |
| HeadObject, GetObject | `GET /:v/files/stat`, then `GET /:v/files/content?at=` | read pinned to the stat's commit (block) or stamp (shared); Range incl. suffix; If-Match / If-None-Match / If-(Un)Modified-Since; `response-*` overrides |
| PutObject | `PUT /:v/files/content?overwrite=true` | key ending `/` with 0 bytes = folder (`POST /:v/files/folder`); `If-None-Match: *` = create-only; `If-Match` passed through |
| DeleteObject | `DELETE /:v/files?path=` | missing key is success; a folder key whose folder has files is success |
| DeleteObjects | DeleteObject per key, 8 at once | up to 1000 keys, `Quiet` honoured; one write token per key, `SlowDown` per key past the budget |
| ListObjectsV2, ListObjects | `GET /:v/files?path=&after=&at=` per folder | see Listing |
| CopyObject | same volume: `POST /:v/files/copy`; else stream | a shared volume (no copy, 422) and another volume are streamed read-then-write; `x-amz-metadata-directive` COPY (default) keeps the source's record, REPLACE takes the request's |
| Get/Put/DeleteBucketCors, Get/Put/DeleteBucketLifecycleConfiguration | `GET` / `PATCH /:v/s3-config` | see Bucket configuration |
| OPTIONS (CORS preflight) | none | answered before auth: see Bucket configuration |
| CreateMultipartUpload / UploadPart / UploadPartCopy / ListParts / AbortMultipartUpload / ListMultipartUploads | object storage staging | see Multipart |
| CompleteMultipartUpload | one whole-file write | see Multipart |

Anything else (`?acl`, `?tagging`, `?policy`, object lock, versions, select,
...) answers `501 NotImplemented`.

ETag = the files API's version of the file (a block file's vid, a shared file's
`ino.ver`), the same on PUT, HEAD, GET, copy and complete. It is not an MD5, and
its shape (not 32 hex) keeps clients from reading it as one. A folder's ETag is
the MD5 of nothing.

### Stored object metadata

`volume_s3_objects` (regional, one row per key written through S3) keeps what
a write said the object is: its Content-Type, `Cache-Control`,
`Content-Disposition`, `Content-Encoding` (less `aws-chunked`),
`Content-Language`, `Expires`, `x-amz-meta-*` (at most 2 KiB, else
`MetadataTooLarge`), and the flexible checksum it was verified against
(`vol/s3Objects.ts`). GET and HEAD answer them; `x-amz-checksum-mode: ENABLED`
adds `x-amz-checksum-<algo>` and `x-amz-checksum-type` (FULL_OBJECT, or
COMPOSITE after a multipart upload) on a whole-object read. A row holds for
the file version it was written as: a file changed through a mount or the
files API answers as one with no row (Content-Type from the extension, no
metadata, no checksum) until S3 writes it again. Every S3 write leaves a row,
metadata or not: it is what makes the file an S3 object (lifecycle expires only
those). The table is bounded: a delete through S3 deletes the row, deleting the
volume deletes its rows (in the background, up to 50,000; the rest by the GC),
and the region leader's GC (`gcS3Objects`, every 10 minutes) deletes up to
20,000 rows of deleted volumes a run and checks 1,000 rows of live volumes a
run against their file, deleting a row whose file is gone or changed outside S3.
So the table holds at most one row per object S3 wrote that still exists, plus
the rows of files changed or deleted outside S3 since the GC last passed them
(a full pass takes rows / 1,000 runs of 10 minutes). A non-passive Content-Type is still served as an attachment under
the CSP sandbox (`guardObjectHeaders`).

Keys must spell a path back exactly: no empty, `.` or `..` segments, each
segment at most 255 bytes, the key at most 4096 bytes. Otherwise `InvalidArgument`.

## Listing

S3 lists keys in UTF-8 byte order and sync tools depend on it (the aws CLI's
sync walks both sides in lockstep). A volume lists one folder at a time in name
order, which differs at a folder: `a/…` sorts after `a.txt` and `a-2` though
`a` comes first by name. `vol/s3Listing.ts` walks folders and holds each one
until the listing passes its key. A page resumes after the last key it gave
(the continuation token is that key and the commit or stamp the first page
read, so a block volume's pages all read one commit); the folders a resume
needs whose names sort before the key are its own prefixes ending before a byte
below `/`, each asked by one stat. `GET /:v/files` gained `after=<name>` for
this. Only delimiter `/` is served. Folders are not keys: without a delimiter
only files are listed; with one, every folder (empty too) is a common prefix.
A page reads at most 1000 folder listings (`LIST_CALLS_MAX`): a tree of many
folders with no files (each a listing that yields nothing) ends a page early,
`IsTruncated` with fewer keys than asked (possibly none), and the continuation
token or `NextMarker` names where the walk stopped. Every page moves past where
it started.
ListObjects does not return an ETag (the folder listing does not carry versions).

## Consistency

- **Shared volumes** write live: a PUT is visible to every mount and every
  reader when it answers. The file API writes under a temporary name and
  renames, so readers see the old file or the new one.
- **Block volumes** commit per write: a PUT, delete or copy is one commit,
  serialized per volume (`withVolumeWriteSlot`), visible on the volume head and
  to the files API at once; mounted sandboxes see it when they pull.
  DeleteObjects of 1000 keys is 1000 commits.
- A GET reads one version end to end (pinned commit or stamp).

## Multipart

A volume takes a file whole, and parts arrive in any order, over hours, at any
control plane. So parts wait in the control plane's own object storage
(`PT_S3_*`), under `<prefix>/s3-multipart/<org>/<volume>/<upload id>/`:
`meta.json` (the key), `parts/NNNNN.bin` and `parts/NNNNN.json` (size, MD5 =
part ETag, SHA-256 of each 1 MiB block). No database rows. The upload id
carries its creation time.

Complete checks each named part's ETag and order, then writes the file once,
streamed from the parts (nothing buffers in CP memory beyond a block):

- shared volume: one streamed `PUT /:v/files/content` (no size cap of its own now; the volume's size bounds it);
- block volume up to 64 MiB: the same PUT;
- bigger block file: the upload plan (`POST /:v/files/upload` with the blocks'
  hashes, taken from the part sidecars when every part but the last is a whole
  number of MiB, as every common client's part size is; else one hashing pass),
  then only the blocks the store lacks, 8 at a time, then the commit. A
  re-upload of bytes the org holds sends no blocks.

Complete, CopyObject and UploadPartCopy start their 200 after 2 s and keep the
connection alive with whitespace, ending with the result or an `<Error>`, as
S3 does, so a multi-GiB complete survives the server's 60 s idle timeout and
the edge's 90 s header timeout.

Bounds: 100 open uploads per volume, 10,000 parts, a part at most the request
body cap (128 MiB), a copied part (UploadPartCopy) at most 5 GiB (S3's own part
maximum; a bigger source needs `x-amz-copy-source-range`), 24 h life. A copied
part is one write token; a body part is none. One org may have 64 part uploads
and 16 part copies running per control plane; past that, `SlowDown`. Abort
deletes the parts; an upload nobody completes is deleted by the hourly
`s3-multipart-expiry` loop (`vol/gc.ts`), which walks org, volume and upload
folders so it lists only expired uploads' keys. Staged parts are not billed to
the org while they wait.

## Bucket configuration

`volumes.s3_config` (`vol/s3Config.ts`), set with `PUT` (whole) or `PATCH`
(per section) `/v1/volumes/:v/s3-config`, or the S3 `?cors` / `?lifecycle` calls:

- `cors`: S3 CORS rules. An OPTIONS preflight is answered before any
  credential by the rules of the bucket the URL names; a bucket name is an
  org's own, so the org is the one the URL's presigned `X-Amz-Credential`
  names, and only when that credential is a live key of the org (a scoped
  one: of the volume it names). A preflight with no credential, an unknown
  one, an unknown bucket, no rules, or no rule for the origin all get the same
  403. A lookup is cached 10 s (per credential and bucket; cleared when this
  process writes a bucket's configuration). Signed answers carry
  `Access-Control-Allow-Origin`, `-Expose-Headers` and `Vary` for an allowed
  origin; a refused one carries them only when its preflight's lookup is
  cached (no database read on the error path).
  `Access-Control-Allow-Credentials` is never sent.
- `lifecycle`: rules of a prefix, `Expiration.Days` and/or
  `AbortIncompleteMultipartUpload.DaysAfterInitiation`. A Date, transitions,
  noncurrent versions, tag and size filters are `501`, never stored. The
  region leader runs `sweepS3Lifecycle` every 10 minutes. Only S3 objects
  expire: a key S3 wrote (a `volume_s3_objects` row) whose file is still the
  version S3 wrote, aged by when S3 wrote it. A file a mount or the files API
  wrote (whatever its mtime) or changed since is never deleted. Deletions go
  through the files API as the org and are paced on the org's write budget as
  DeleteObjects is (one write per 10 deletions, waited for): at most 5,000 a
  run, 1,000 a volume, 5 minutes; volumes take turns. Every upload is dropped
  at 24 h regardless.
- `upload`: `max_object_bytes` (`EntityTooLarge`) and `content_types`
  (`type/subtype`, `type/*`, `*/*`; `AccessDenied` otherwise) on PutObject,
  presigned PUT, CopyObject, CreateMultipartUpload (type), UploadPart and
  CompleteMultipartUpload (size). A scoped credential's limits apply too.
- `public_read: true`: an unsigned GET or HEAD of an object answers, at
  `/<volume id>/<key>` (by id: a name is unique only within its org, and an
  unsigned request names none). Read through the files API as the org with
  `volumes:read` only, so its gates (volumes switched off, the org's file
  rate) and ingress's per-IP gate hold. Range, ETag, Last-Modified and
  conditional GET as a signed read; the query is ignored (no `response-*`
  overrides); `Cache-Control: public, max-age=300` unless the object was
  written with its own. Nothing else is answered unsigned (no listing, write,
  delete, multipart or bucket call). A missing, private or by-name volume is
  one `403 AccessDenied`; a missing key of a public volume is `404 NoSuchKey`;
  refusals carry `Cache-Control: no-store`. Unset takes effect on the next
  request (a CDN may still hold a copy for its max-age).

## Limits

- PutObject: 64 MiB on a block volume (`SINGLE_PUT_MAX_BYTES`), 128 MiB on a
  shared one (the request body cap); bigger files use multipart, which every
  client does past its threshold (aws CLI 8 MiB, rclone 200 MiB).
- A file at most the volume's size; the org's stored-bytes budget applies.
- The org's mutation rate (20/s, burst 60 by default) counts S3 writes.

## Errors

Files-API refusals map to S3 codes: 404 volume → `NoSuchBucket`, 404 path →
`NoSuchKey`, 400 → `InvalidArgument`, 402/403/410 → `AccessDenied`
(`QuotaExceeded` for a quota), 409 → `InvalidRequest` (`BucketAlreadyOwnedByYou`,
`PreconditionFailed` for create-only), 412 → `PreconditionFailed`, 413 →
`EntityTooLarge`, 416 → `InvalidRange`, 422 → `NotImplemented`, 429 → `SlowDown`
(503, Retry-After), 503 → `ServiceUnavailable`. Authentication failures are
`AccessDenied` (unsigned) or `SignatureDoesNotMatch` (wrong secret, dead key);
body failures `XAmzContentSHA256Mismatch`, `BadDigest`, `IncompleteBody`.

## Verified (2026-11-22)

Local control plane on a scratch Postgres, a real `sharedfs metad` (`-kv pg`
on the same database) for shared volumes, and a local S3 stand-in (moto) for
the CP's object storage. A raw TLS pipe in front for HTTPS.

- aws CLI 2.34: mb/rb, ls, cp up/down (single and multipart, 8 MiB parts),
  sync both ways (idempotent, names `a.txt` / `a-2/` / `a/` / spaces / `é`),
  mv, rm --recursive, presign, get-object --range; over HTTP (signed payload)
  and HTTPS (aws-chunked unsigned trailer), at `/v1/s3` and on `s3.localhost`.
- boto3 1.44: every op in the table, including list paging at 7 and 9 keys,
  delimiter, start-after, conditionals, unaligned parts (5,000,000 B),
  UploadPartCopy across buckets, presigned GET and PUT, wrong secret.
- Scopes and revocation through the real `server.ts`: a `volumes:read`
  credential lists and reads, and is refused PUT, DELETE, CreateBucket and
  CreateMultipartUpload; a revoked key is refused at once.
- `api/volumeS3.int.test.ts`: real routes, schema and metad, signed by
  aws4fetch: org isolation, revocation, swapped-body replay refused and not
  written, presign, core ops. `vol/s3Listing.test.ts`: order and resume
  against a plain sort. `sigv4.test.ts`: the signed aws-chunked mode against
  AWS's published streaming example (seed and chunk signatures).

Measured there (a Mac, metad and the stand-in on the same laptop disk, so
these bound the translator, not production):

| | |
|---|---|
| 1 GiB PUT (multipart, 128 parts, stdin) | 43 MiB/s, 23.8 s: parts staged in 4.5 s, the write into metad 19.3 s (metad alone writes new data at ~59 MiB/s here) |
| 1 GiB GET | 397 MiB/s cold, 436 MiB/s warm |
| 120 MiB single PUT / GET (aws CLI, incl. its start-up) | 0.6-0.8 s / 0.45 s (REST to metad: 2.0 s first write, 0.14 s read) |
| 10,000 keys, list a prefix (boto3, 10 pages) | 1.2 s (10 folders of 1,000 or one of 10,000) |
| 10,000 small PUTs (aws CLI, 10 at once) | 21 s, 479 objects/s |
| delete 10,000 keys (10 DeleteObjects) | 11 s |

### On the dev rig (2026-11-22)

The rig control plane (`:3592`, its own database and hosts allen-metal and
jang) run from this branch, a block volume and a shared volume, the aws CLI
2.34 and rclone 1.76. The control plane is a Mac on a home link: measured
0.5 MB/s up and 1.7 MB/s down, so every throughput number below is that link,
not the API (each byte crosses it twice: to the staging bucket, then to the
gateway host).

| | block | shared |
|---|---|---|
| PutObject, GetObject, Range, HeadObject | pass | pass |
| ListObjectsV2: byte order (`a-2/x`, `a.txt`, `a/y`), paged by 1, delimiter, start-after (uses `after=`) | pass | pass |
| CopyObject in the volume, and to the other volume | pass | pass |
| DeleteObject, DeleteObjects (`s3 rm --recursive`) | pass | pass |
| rclone copy, ls, lsd, check, sync (adds and deletes), copy back | pass | pass |
| 1 GiB multipart (128 parts) through the block upload plan, md5 equal | pass | not run (link) |

- rclone sync re-uploads unchanged files unless `--size-only` (or
  `--checksum`, which our ETag cannot answer): it keeps a file's mtime in
  `x-amz-meta-mtime`, which is not stored, and the ETag is not an MD5. With
  `--size-only` a second sync transfers nothing.
- 1 GiB into the block volume: 3,624 s up (0.28 MiB/s, including a first
  completion that failed and was retried, see below), 888 s down (1.2 MiB/s,
  ranged GETs). The plan used the parts' own block hashes (aligned 8 MiB parts).
- A 20 MB rclone PUT to the block volume took over the gateway's 300 s write
  timeout twice while the 1 GiB upload shared the link; alone it took 17 s.

Found on the rig and fixed: one block PUT answered 503 and the whole 1 GiB
completion failed (the client retried it). A block refused with 429/503 is now
sent again (5 tries), a plan the gateway lost (404) is planned again (the
blocks already sent stay in the store, so the new plan asks for the rest),
staged parts are read 4 at a time, a part with no missing block is not read,
and a part the object store fails to stage answers 503, not 500.
After the fix, a 100 MiB multipart into the block volume saw one block PUT
answer 503; it was sent again and the upload completed. The same file uploaded
again sent no blocks (the store had them all): completion took 2.5 s.

Still not verified: the signed aws-chunked mode from a real client (only the
AWS example); a slow-answer `<Error>` inside a 200 read by a client after a
failure (the retry above shows the CLI reads it and retries, but only as
inferred from the log); 1 GiB into a shared volume on a real host; any number
with the control plane next to its hosts and bucket.

## Open decisions

- DNS name: `s3.platinum.dev` (and per-region names) need a record and a
  certificate at the edge; until then the endpoint is `https://api.platinum.dev/v1/s3`.
- Dashboard issuance: today a credential is made with the API key itself.
  Showing it in the API-keys page (per key, owner or admin only) is not built.
- A PutObject over 64 MiB to a BLOCK volume is still `EntityTooLarge` (the
  files API's single write); a shared volume streams it. Use multipart there.
