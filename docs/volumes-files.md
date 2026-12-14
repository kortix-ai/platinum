---
icon: Files
title: Volume files and S3
description: Read and write a volume's files without a sandbox, from the API, any S3 client, or your own bucket.
---

Every volume is reachable without a sandbox. Use the files API for single files, any S3 client for bulk data, and a connected bucket to import or export objects.

To work on a volume with your own tools, [mount it on your machine](volumes-mount.md).

Browse and edit a volume's files in the **Volumes** tab of the [dashboard](https://www.platinum.dev/dashboard#volumes). Open the volume, then its **Files** tab.

## Read and write files

Read and write files by path. No sandbox needs to run.

```ts
const vol = await client.volumes.open("data");
await vol.files.write("/config.json", JSON.stringify({ debug: true }));
const text = await vol.files.readText("/config.json"); // {"debug":true}
const entries = await vol.files.list("/", { recursive: true });
// [{ path: "/config.json", type: "file", size: 14, ... }]
await vol.files.move("/config.json", "/etc/config.json");
await vol.files.remove("/etc", { recursive: true });
```
```python
vol = client.volumes.open("data")
vol.files.write("/config.json", '{"debug": true}')
text = vol.files.read_text("/config.json")
entries = vol.files.list("/", recursive=True)
vol.files.move("/config.json", "/etc/config.json")
vol.files.remove("/etc", recursive=True)
```
```bash
pt vol cp ./config.json data:/config.json
pt vol cat data:/config.json
pt vol ls data:/ -r
pt vol mv data:/config.json data:/etc/config.json
pt vol rm -r data:/etc
```
```curl
curl -X PUT "$PT_API_URL/v1/volumes/data/files/content?path=/config.json" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @config.json
curl "$PT_API_URL/v1/volumes/data/files/content?path=/config.json" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/volumes/data/files?path=/&recursive=true" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/volumes/data/files?path=/etc&recursive=true" -H "Authorization: Bearer $PT_TOKEN"
```

Every write lands in the volume's history. Pass `at` (a commit id or a tag) to any read to see an older version. See [Volume history](volumes-history.md).

### Write large files

How a large file gets in depends on the volume's type.

| | **Drive** | **Disk** |
| --- | --- | --- |
| `PUT /files/content` | Up to the volume's size, with a `Content-Length` header | Up to 64 MiB |
| SDK `files.write` | Up to 8 MiB | Any size. Over 8 MiB, it uploads in 1 MiB blocks. |
| SDK `files.upload`, `files.copy` | No | Yes |
| `pt vol cp` | Files up to 8 MiB | Files and directories, any size |

On a Drive, put larger files through a mount ([on your machine](volumes-mount.md) or in a sandbox) or the [S3 API](#use-any-s3-client). On a Disk, `files.upload` sends a whole directory and skips data the volume already holds.

### Make links and change attributes

On a Drive, make a symbolic link, or change a file's mode or modification time without rewriting it. Disks answer `422 block_unsupported`.

```curl
curl -X POST "$PT_API_URL/v1/volumes/data/files?action=symlink" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"path": "/bin/latest", "target": "run.sh"}'
curl -X POST "$PT_API_URL/v1/volumes/data/files?action=attributes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"path": "/bin/run.sh", "mode": "755", "mtime_ms": 1700000000000}'
```

Every listed file on a Drive carries its `version`, the same value as its read `ETag`. Pass it as `If-Match` on a write to replace only that version.

### Save several changes as one version

On a Disk, one upload can remove paths and write files in the same commit. A rename plus an edit is one version, not two.

```ts
await vol.files.upload((up) => {
  up.remove("/a.txt"); // removed first
  up.file(new TextEncoder().encode("b"), "/b.txt");
  up.file(new TextEncoder().encode("c2"), "/c.txt");
}, { overwrite: true });
```
```python
vol.files.upload(lambda up: up.remove("/a.txt").file(b"b", "/b.txt").file(b"c2", "/c.txt"), overwrite=True)
```
```bash
# The CLI does not remove paths in an upload. Use the SDK or the API (cURL tab).
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/files/upload" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"overwrite": true, "removes": ["/a.txt"],
    "files": [{"path": "/b.txt", "size": 1, "blocks": ["3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d"]}]}'
# {"upload_id": "vu_…", "missing": ["3e23…"], "removes": 1, …}: send the missing blocks, then commit the upload.
```

The commit removes paths first, then writes files, so removing `/a.txt` and writing `/b.txt` is a rename. A removed folder takes everything in it. If any removed path does not exist, nothing changes and the commit fails with `409 path_not_found`.

### Save only on the version you read

Pass `base_id`, the commit you read, to save only if nobody wrote since.

```ts
const vol = await client.volumes.get("data");
const base = vol.headCommitId; // the version you read
await vol.files.upload((up) => { up.file(new TextEncoder().encode("v2"), "/config.yaml"); },
  { overwrite: true, base_id: base }); // ConflictError head_moved when another write landed first
```
```python
vol = client.volumes.get("data")
base = vol.head_commit_id  # the version you read
vol.files.upload(lambda up: up.file(b"v2", "/config.yaml"), overwrite=True, base_id=base)
```
```bash
# The CLI does not take base_id. Use the SDK or the API (cURL tab).
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/files/upload" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"overwrite": true, "base_id": "vc_…", "files": […]}'
curl -X POST "$PT_API_URL/v1/volumes/data/files/upload/vu_…/commit" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"base_id": "vc_…"}'
```

If another write landed first, the upload fails with `409 head_moved` and nothing changes. Read the head and upload again. Without `base_id`, a later upload is merged with the other write.

## Use any S3 client

Use any S3 client by pointing it at the volume S3 endpoint. Each volume is a bucket, and a file's path is its key.

Get the credentials for your API key:

```curl
curl -X POST "$PT_API_URL/v1/volumes/s3-credentials" -H "Authorization: Bearer $PT_TOKEN"
# {"access_key_id": "…", "secret_access_key": "…", "endpoint": "https://api.platinum.dev/v1/s3", "region": "auto"}
```

Then use them with any S3 tool:

```bash
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… AWS_REGION=auto
aws s3 cp model.bin s3://models/weights/model.bin --endpoint-url "$S3_ENDPOINT"
aws s3 ls s3://models/ --recursive --endpoint-url "$S3_ENDPOINT"
```

The credentials act as the API key that asked for them, with its scopes. Revoke the key and they stop working. A read-only key gives read-only credentials. Get, put, list, delete, copy and multipart uploads work, and creating a bucket creates a volume.

### Limit credentials to one volume

Name a `volume` to get credentials for that volume only. They expire after an hour unless you set a lifetime, up to 7 days.

```ts
const cred = await client.volumes.s3Credentials({
  volume: "models", prefix: "runs/42/", access: "read-write", ttlSeconds: 900,
});
```
```python
cred = client.volumes.s3_credentials(
    volume="models", prefix="runs/42/", access="read-write", ttl_seconds=900)
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/s3-credentials" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"volume": "models", "prefix": "runs/42/", "access": "read-write", "ttl_seconds": 900}'
```

They reach only keys under `prefix`. `access` is `read` unless you say `read-write`.

To let them read a file they must never change, name it in `read_only_keys`. The key can be inside `prefix` or outside it. Set it through the API; the SDKs do not take it yet:

```curl
curl -X POST "$PT_API_URL/v1/volumes/s3-credentials" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"volume": "models", "prefix": "runs/42/", "access": "read-write", "read_only_keys": ["shared/config.json"]}'
```

These credentials have an access key id that starts with `PTV2`. Other credentials for one volume start with `PTV1`. Accept both if you check the id.

## Sync a bucket

Sync a bucket by naming it at volume create. Platinum tests the keys, imports the objects, and can export changes back. Amazon S3 (`aws`), Cloudflare R2 (`r2`), Google Cloud Storage (`gcs`), Tigris (`tigris`) and any https S3 endpoint (`custom`) work.

1. Open the **Volumes** tab and click **New volume**.
2. Enter a **Name** and pick **Sync a bucket**.
3. Fill in the bucket and keys, then click **Create and sync**.

```ts
// The TypeScript SDK does not connect buckets. Use POST /v1/volumes with "source" (cURL tab).
```
```python
# The Python SDK does not connect buckets. Use POST /v1/volumes with "source" (cURL tab).
```
```bash
# The CLI does not connect buckets. Use POST /v1/volumes with "source" (cURL tab).
```
```curl
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "datasets", "source": {"provider": "aws", "bucket": "my-bucket", "prefix": "train/",
       "region": "eu-west-1", "access_key_id": "…", "secret_access_key": "…"}}'
curl -X POST "$PT_API_URL/v1/volumes/datasets/source?action=sync" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"direction": "export"}'
```

A sync copies changes. It does not mirror deletes.

## Limits

| Limit | Value |
| --- | --- |
| One `PUT /files/content` to a Disk | 64 MiB |
| One `PUT /files/content` to a Drive without `Content-Length` | 64 MiB |
| One file | The volume's size |
| Files in one upload (Disk) | 10,000 |
| Removes in one upload plan (Disk) | 10,000 |
| Upload block size (Disk) | 1 MiB |
| Uploads in progress per organization | 4 |
| Objects in one bucket sync run | 10,000 |
| Bytes in one bucket sync run | 10 GiB |

### Errors

| `code` | Status | Meaning |
| --- | --- | --- |
| `path_not_found` | 404, 409 | No file at that path. On an upload (409), a removed path does not exist; nothing changed. |
| `head_moved` | 409 | Another write landed after the `base_id` you read. Nothing changed. Read the head and upload again. |
| `payload_too_large` | 413 | A single write was over 64 MiB. Use `files.upload` on a Disk. |
| `file_too_large` | 413 | The file is larger than the volume. |
| `sharedfs_unsupported` | 422 | `upload` and `copy` work on Disks only. |
| `block_unsupported` | 422 | `POST /files/symlink` and `PATCH /files` work on Drives only. |
| `source_too_large` | 413 | The bucket sync would move more than one run allows. Use a narrower `prefix`. |
