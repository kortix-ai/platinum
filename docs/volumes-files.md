---
icon: Files
title: Volume files and S3
description: Read and write a volume's files without a sandbox, from the API, any S3 client, or your own bucket.
---

Every volume is reachable without a sandbox. Use the files API for single files, any S3 client for bulk data, and a connected bucket to import or export objects.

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

| | **Shared** | **Block** |
| --- | --- | --- |
| `PUT /files/content` | Up to the volume's size, with a `Content-Length` header | Up to 64 MiB |
| SDK `files.write` | Up to 8 MiB | Any size. Over 8 MiB, it uploads in 1 MiB blocks. |
| SDK `files.upload`, `files.copy` | No | Yes |
| `pt vol cp` | Files up to 8 MiB | Files and directories, any size |

On a shared volume, put larger files through a mount or the [S3 API](#use-any-s3-client). On a block volume, `files.upload` sends a whole directory and skips data the volume already holds.

### Save several changes as one version

On a block volume, one upload can remove paths and write files in the same commit. A rename plus an edit is one version, not two.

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

- **Order.** The commit removes the paths in `removes` first, then makes the folders in `dirs`, then writes `files`. So removing `/a.txt` and writing `/b.txt` is a rename, and removing `/cfg` and writing `/cfg/new.yaml` replaces the folder.
- **Folders.** A folder in `removes` goes with everything in it. A path inside it may be named too: `["/cfg", "/cfg.bak", "/cfg/x.yaml"]` removes all three in one commit.
- **Paths.** A path in `removes` is absolute, not the root, not `/lost+found`, and named once. It must not also be in `files` or `dirs` (`400 bad_request`). A plan may hold only removes, at most 10,000.
- **All or nothing.** Every path in `removes`, also one inside a removed folder, must exist in the commit the upload was planned on. One that does not refuses the whole commit with `409 path_not_found`, and `path` names it. Nothing changes and the upload is released (`upload_released: true`): plan it again.
- **Size.** A plan without `overwrite` is refused with `403 quota_exceeded` when what the volume holds, less what its removes free, plus what it writes is over the volume's size. What the volume holds and what a remove frees are counted in filesystem blocks. A removed file frees the blocks it holds, at most its size: a sparse file's holes free nothing, a hardlinked file frees nothing (its other links keep the data), and space reserved but never written (`fallocate`) is not counted. The count reads at most 100,000 paths and 262,144 extents of the removes; past that, the refusal says the upload frees "at least" the bytes counted.
- **Cancel.** Cancelling an upload whose commit changed nothing (`noop`) answers `200`. Cancelling one that made a commit answers `409 conflict`.
- **Older servers.** The plan's answer carries `removes`, the number of removes it holds. A server whose volume gateway cannot apply removes refuses the plan with `409 removes_unsupported` and plans nothing. An older API answers without `removes`: the SDKs then cancel the plan and raise `removes_unsupported`.

### Save only on the version you read

Two writers that read the same head must not both land. Pass `base_id`, the commit you read: the upload lands only with that commit as its parent, on the head. It is never merged with another write.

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
# {"upload_id": "vu_…", "missing": […], "base_id": "vc_…", …}: send the missing blocks, then
curl -X POST "$PT_API_URL/v1/volumes/data/files/upload/vu_…/commit" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"base_id": "vc_…"}'
```

- **The plan checks it.** A plan whose `base_id` is not the head answers `409 head_moved`, and `head_commit_id` names the head. Nothing is planned: no upload slot is taken and no bytes are reserved. A `base_id` that names no commit of the volume answers `404 commit_not_found`. Only a commit id is a base: a tag or `head` is refused the same way. While a merge is queued or running, a plan with `base_id` answers `409 head_moved` with `merge_pending: true` and plans nothing. The merge moves the head when it lands: wait for it, read the head, and plan again.
- **The plan answer echoes it.** The answer carries the `base_id` the request named. An API that does not check `base_id` answers without it: cancel that plan. The SDKs do this and raise `base_id_unsupported`.
- **The commit checks it again.** Send the same `base_id` on the commit. When another write moved the head after the plan, or a merge is pending (`merge_pending: true`), the commit answers `409 head_moved`. Nothing changes and the upload is released (`upload_released: true`): read the head and plan again. Every later commit call of that upload answers `409 head_moved`, whatever it names, also one that waited for another call's build. A repeated call after a commit that landed answers what the first call answered, also one sent while the first call was still building. The outcome is `fast`, or `noop` when nothing changed, never `merged` or `queued`.
- **The plan binds it.** An upload planned with `base_id` lands only on that commit, also when its commit call leaves `base_id` out. A commit that names another `base_id` answers `400 base_mismatch`, with `base_id` and `plan_base_id`. Nothing changes and the upload is kept.
- **Without `base_id`** nothing is checked: a commit after another write moved the head is merged with it.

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
curl -X POST "$PT_API_URL/v1/volumes/datasets/source/sync" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"direction": "export"}'
```

A sync copies changes. It does not mirror deletes.

## Limits

| Limit | Value |
| --- | --- |
| One `PUT /files/content` to a block volume | 64 MiB |
| One `PUT /files/content` to a shared volume without `Content-Length` | 64 MiB |
| One file | The volume's size |
| Files in one upload (block) | 10,000 |
| Removes in one upload plan (block) | 10,000 |
| Upload block size (block) | 1 MiB |
| Uploads in progress per organization | 4 |
| Objects in one bucket sync run | 10,000 |
| Bytes in one bucket sync run | 10 GiB |

### Errors

| `code` | Status | Meaning |
| --- | --- | --- |
| `path_not_found` | 404, 409 | 404: no file at that path, or at that `at`. 409: an upload's commit removes a path its base does not hold, and nothing changed. |
| `removes_unsupported` | 409 | The volume's gateway cannot apply an upload's removes yet. Nothing was planned. |
| `head_moved` | 409 | An upload's `base_id` is not the volume's head. Nothing changed; a released upload says `upload_released`. Read the head and plan again. |
| `base_mismatch` | 400 | An upload's commit names another `base_id` than the commit the upload was planned on. Nothing changed. |
| `base_id_unsupported` | 409 | SDK only: the API answered a plan without echoing `base_id`, so it did not check it. The plan was cancelled. |
| `payload_too_large` | 413 | A single write was over 64 MiB. Use `files.upload` on a block volume. |
| `file_too_large` | 413 | The file is larger than the volume. |
| `sharedfs_unsupported` | 422 | `upload` and `copy` work on block volumes only. |
| `source_too_large` | 413 | The bucket sync would move more than one run allows. Use a narrower `prefix`. |
