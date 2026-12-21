---
icon: Package
title: Bring your own bucket
description: Connect an S3, R2, GCS, Tigris or other S3-compatible bucket to a volume, import its objects as files, and export changes back.
---

Connect a bucket you already have to a volume. Platinum copies its objects into the volume as files, and copies changed files back when you ask.

To use a volume itself as a bucket, see [S3 API](volumes-s3.md).

## Connect a bucket

Connect a bucket when you create the volume. Platinum tests the keys first, so wrong keys create nothing. The first import starts right away.

1. Open the **Volumes** tab of the [dashboard](https://www.platinum.dev/dashboard#volumes) and click **New volume**.
2. Enter a **Name** and pick **Sync a bucket**.
3. Pick the provider, fill in the bucket and keys, and click **Create and sync**.

```ts
const vol = await client.volumes.create("datasets", {
  source: {
    provider: "aws", bucket: "my-bucket", prefix: "train/", region: "eu-west-1",
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  },
});
```
```python
# POST /v1/volumes with `source` (see the curl tab).
```
```bash
# Reads AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or asks for the secret.
pt vol create datasets --bucket my-bucket --prefix train/ --region eu-west-1
```
```curl
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "datasets", "source": {"provider": "aws", "bucket": "my-bucket", "prefix": "train/",
       "region": "eu-west-1", "access_key_id": "…", "secret_access_key": "…"}}'
```

### Connect to an existing volume

Open the volume in the dashboard and click **Connect** under **Bucket**, or:

```ts
const vol = await client.volumes.get("data");
await vol.connectSource({
  provider: "r2", bucket: "my-bucket", endpoint: "https://<account id>.r2.cloudflarestorage.com",
  accessKeyId: process.env.R2_ACCESS_KEY_ID!, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
});
```
```python
# POST /v1/volumes/{name}/source (see the curl tab).
```
```bash
pt vol source connect data --provider r2 --bucket my-bucket \
  --endpoint https://<account id>.r2.cloudflarestorage.com
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/source" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"provider": "r2", "bucket": "my-bucket", "endpoint": "https://<account id>.r2.cloudflarestorage.com",
       "access_key_id": "…", "secret_access_key": "…"}'
```

A volume has one connected bucket. Files already in the volume stay.

## Pick a provider

| Provider | `provider` | `region` | `endpoint` |
| --- | --- | --- | --- |
| Amazon S3 | `aws` | The bucket's region. Default `us-east-1`. | Leave out |
| Cloudflare R2 | `r2` | Leave out | `https://<account id>.r2.cloudflarestorage.com` |
| Google Cloud Storage | `gcs` | Leave out | Leave out. Use HMAC keys. |
| Tigris | `tigris` | Leave out | Leave out |
| Any other S3-compatible store | `custom` | Default `auto` | Its `https` address, on the public internet. A path is allowed. |

Every provider takes `bucket`, `access_key_id`, `secret_access_key` and these optional fields:

| Field | Meaning |
| --- | --- |
| `prefix` | Only objects under this prefix. The files appear in the volume without it. Default: the whole bucket. |
| `session_token` | The token of temporary credentials. A sync fails once they expire. |

The keys need to list and read the bucket, and to write to it if you export. Platinum stores them encrypted and never returns them.

## Test the keys

Test keys before you connect them. The test lists the bucket under the prefix. It does not check that the keys can write.

```ts
const r = await client.volumes.testSource({
  provider: "aws", bucket: "my-bucket", region: "eu-west-1",
  accessKeyId: process.env.AWS_ACCESS_KEY_ID!, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
}); // { ok: true, objects_found: 10, more: true }
await vol.testSource(); // the keys of a connected bucket
```
```python
# POST /v1/volumes/{name}/source with "dry_run": true (see the curl tab).
```
```bash
pt vol source test --bucket my-bucket --region eu-west-1
pt vol source test datasets    # the keys of a connected bucket
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/datasets/source" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"dry_run": true, "provider": "aws", "bucket": "my-bucket", "region": "eu-west-1",
       "access_key_id": "…", "secret_access_key": "…"}'
# {"ok": true, "objects_found": 10, "more": true}
curl -X POST "$PT_API_URL/v1/volumes/datasets/source" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"dry_run": true}'   # the keys of a connected bucket
```

`objects_found` stops at 10. `more` says there are others.

## Sync changes

After the first import, a sync runs only when you start one. In the dashboard, open the volume and click **Import** or **Export** under **Bucket**.

```ts
await vol.syncSource("import"); // bucket to volume
await vol.syncSource("export"); // volume to bucket
await vol.syncSource("verify"); // compare the two, write nothing
```
```python
# POST /v1/volumes/{name}/source/sync (see the curl tab).
```
```bash
pt vol source sync datasets             # bucket to volume
pt vol source sync datasets --export    # volume to bucket
pt api POST /v1/volumes/datasets/source/sync -d '{"direction": "verify"}'
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/datasets/source/sync" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"direction": "export"}'   # import (default), export or verify
```

| Direction | What it does |
| --- | --- |
| `import` | Copies objects that are new or changed in the bucket into the volume |
| `export` | Copies files that are new or changed in the volume into the bucket |
| `verify` | Checks that every object is in the volume with the same size and content |

- **Deletes are never copied.** A file you delete on one side stays on the other.
- **Conflicts are never overwritten.** When both sides changed, neither is written, and the run lists the path.
- **Some keys are skipped.** A key that is not a valid file path has no file, such as one with `//` or `..` in it. The run lists those too.
- **Exported objects get the type `application/octet-stream`.** The export does not set the file's own type.

### Watch a run

Read the connected bucket to see its state and its last run.

```ts
const src = await vol.source();
// { state: "importing", last_run: { copied: 1200, conflicts: 0, problems: [], … }, … }
const runs = await vol.sourceRuns({ limit: 20 });
```
```python
# GET /v1/volumes/{name}/source (see the curl tab).
```
```bash
pt vol source show datasets
pt vol source runs datasets
```
```curl
curl "$PT_API_URL/v1/volumes/datasets/source" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/volumes/datasets/source?include=runs&limit=20" -H "Authorization: Bearer $PT_TOKEN"
```

The bucket's `state` is `importing`, `exporting`, `verifying`, `ready` or `error`. A run's `state` is `queued`, `running`, `done`, `failed` or `canceled`.

| Field of a run | Meaning |
| --- | --- |
| `copied`, `copied_bytes` | What the run wrote |
| `unchanged` | Already the same on both sides |
| `skipped` | Left alone: not a valid path, or changed or present only on the other side |
| `conflicts` | Changed on both sides |
| `failed` | Copies that failed. In a `verify`, objects that are missing or differ. |
| `problems` | The first 100 paths, each with a reason |
| `error` | Why the run stopped, with a `code` |

### Cancel and resume

Cancel the run in progress. What it already copied stays. A failed or canceled import can continue from where it stopped when its `resumable` is `true`.

```ts
await vol.cancelSourceSync();
await vol.syncSource("import", { resume: true });
```
```python
# POST /v1/volumes/{name}/source/cancel (see the curl tab).
```
```bash
pt api POST /v1/volumes/datasets/source/cancel
pt api POST /v1/volumes/datasets/source/sync -d '{"direction": "import", "resume": true}'
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/datasets/source/cancel" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/volumes/datasets/source/sync" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"direction": "import", "resume": true}'
```

## Disconnect a bucket

Disconnect to stop syncing and delete the stored keys. The files stay in the volume, and the objects stay in the bucket.

```ts
await vol.disconnectSource();
```
```python
# DELETE /v1/volumes/{name}/source (see the curl tab).
```
```bash
pt vol source disconnect datasets
```
```curl
curl -X DELETE "$PT_API_URL/v1/volumes/datasets/source" -H "Authorization: Bearer $PT_TOKEN"
```

A run in progress stops. To change the keys, disconnect and connect again. Deleting the volume disconnects its bucket too.

## Limits

| Limit | Value |
| --- | --- |
| Buckets connected to one volume | 1 |
| Objects in one import or verify (Drive) | No limit |
| Files and folders in a Disk that syncs | 50,000 |
| Files and folders in a volume you export | 50,000 |
| Objects under the prefix when you export | 10,000 |
| Files one export writes | 10,000 |
| Bytes one export writes | 10 GiB |
| One exported file | 5 GiB |
| Runs at once per volume | 1 |
| Runs at once per organization | 2. More wait in the queue. |
| `prefix` | 512 bytes |

### Errors

A request or a run fails with one of these codes:

| `code` | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | A field is missing or wrong. The message names it. |
| `source_endpoint_not_allowed` | 400 | The endpoint is not `https`, or not on the public internet. |
| `insufficient_credits` | 402 | The organization has no credits left. Add credits, then resume the import. |
| `source_access_denied` | 403 | The bucket refused the keys. Check the keys and the bucket's policy. |
| `source_not_found` | 404 | No bucket is connected to this volume. |
| `source_bucket_not_found` | 404 | No bucket of that name at this endpoint. |
| `source_exists` | 409 | The volume already has a bucket. Disconnect it first. |
| `source_busy` | 409 | A run is in progress. Wait, or cancel it. |
| `no_active_run` | 409 | Nothing to cancel. |
| `nothing_to_resume` | 409 | The last run is not a stopped import. Start a new one. |
| `rate_limited` | 429 | Too many connects or tests. Retry after `retry_after` seconds. |
| `source_unreachable` | 400, 502, 504 | The endpoint did not answer, or the bucket is in another region. |

These appear only in a run's `error`:

| `code` | Meaning |
| --- | --- |
| `source_too_large` | Over a limit above. Use a narrower `prefix`. |
| `volume_busy` | The volume kept changing during the import. Run it again. |
| `source_keys_unreadable` | The stored keys could not be opened. Disconnect and connect again. |
| `interrupted` | The run was interrupted too many times. Start it again. |
| `canceled`, `disconnected` | You canceled the run, or disconnected the bucket. |

## See also

- [S3 API](volumes-s3.md): use a volume as a bucket, with any S3 client
- [Volume files](volumes-files.md): read and write files without a sandbox
- [Volumes](volumes.md): create, mount and share volumes
