---
icon: Database
title: Volumes
description: Keep files between sandboxes and share them with other sandboxes.
---

A volume keeps your files after a sandbox is deleted. Attach it to another sandbox to keep working with the same data.

This guide creates a Shared Volume, writes a file, and reads it from a second sandbox.

## Create a volume

Use your workspace's API key as `PT_TOKEN`. For cURL, set `PT_API_URL` to `https://api.platinum.dev`.

This example requests 1 GiB and space for 1,000 files and directories (`inode_quota`). Your workspace's limits apply.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({
  apiUrl: "https://api.platinum.dev", token: process.env.PT_TOKEN,
});
const created = await client.volumes.create({
  name: "project-data", type: "shared", driver: "juicefs",
  size_gb: 1, inode_quota: 1000,
});
console.log(created);
```
```python
import os
from platinum import Platinum

client = Platinum(api_url="https://api.platinum.dev", token=os.environ["PT_TOKEN"])
created = client.volumes.create(
    "project-data", type="shared", driver="juicefs", size_gb=1, inode_quota=1000,
)
print(created)
```
```bash
# Use the cURL tab to create this Shared Volume.
```
```curl
curl --fail-with-body -sS "$PT_API_URL/v1/volumes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: project-data-create-01" \
  -d '{"name":"project-data","type":"shared","driver":"juicefs","size_gb":1,"inode_quota":1000}'
```

Save the returned volume ID and `operation_id`. Replace `vol_...` and `jfop_...` below with those IDs.

### Wait for changes to finish

Create, attach, detach, and delete return an `operation_id`. Wait for `succeeded` after each request before continuing.

```ts
const operation = await client.volumes.operations.wait("jfop_...");
if (operation.state !== "succeeded") throw new Error(JSON.stringify(operation));
```
```python
operation = client.volumes.wait_operation("jfop_...")
if operation["state"] != "succeeded":
    raise RuntimeError(operation)
```
```bash
# Use the cURL tab to check the operation.
```
```curl
curl --fail-with-body -sS "$PT_API_URL/v1/volume-operations/$OPERATION_ID?wait_ms=5000" \
  -H "Authorization: Bearer $PT_TOKEN"
```

For cURL, repeat this check until `succeeded`. Stop on `failed`, `cancelled`, or `manual_required: true`.

The SDKs and CLI add an idempotency key to each of these requests for you. If a request fails, the key it used is on the error (`err.idempotencyKey` in TypeScript, `err.idempotency_key` in Python); pass it back as `idempotencyKey` to retry that same action safely. Supply your own key only when a retry must survive a process restart.

With cURL, send your own `Idempotency-Key` header: reuse it to retry a request, and use a new one for each new action.

To reuse a volume by name, `client.volumes.getOrCreate("project-data", {...})` in TypeScript or `client.volumes.get_or_create("project-data", ...)` in Python returns the existing volume or creates it.

## Attach to sandboxes

[Create two sandboxes](sandboxes.md) and wait until both are running. Replace `sbx_writer` and `sbx_reader` with their IDs.

Start with a read/write (`rw`) attachment:

```ts
console.log(await client.volumes.attach("vol_...", "sbx_writer", {
  mountPath: "/mnt/project", mode: "rw",
}));
```
```python
print(client.volumes.attach(
    "vol_...", "sbx_writer", mount_path="/mnt/project", mode="rw",
))
```
```bash
# Use the cURL tab to attach this Shared Volume.
```
```curl
curl --fail-with-body -sS "$PT_API_URL/v1/volumes/$VOLUME_ID/attach" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: project-data-writer-01" \
  -d '{"sandbox_id":"sbx_writer","mount_path":"/mnt/project","mode":"rw"}'
```

Wait for success. Repeat for `sbx_reader`, changing `mode` to `ro`. With cURL, also use a new key such as `project-data-reader-01`.

A volume supports multiple read/write mounts when enabled for your workspace.
Use read-only mounts for sandboxes that only need to read.

## Write and read files

After both attachments succeed, `/mnt/project` is a shared folder inside each sandbox.
Your code can use normal file operations there, or the [filesystem API](filesystem.md):

```ts
const writer = await client.sandboxes.connect("sbx_writer");
const reader = await client.sandboxes.connect("sbx_reader");
await writer.files.write("/mnt/project/hello.txt", "Hello from the writer!");
console.log(new TextDecoder().decode(await reader.files.read("/mnt/project/hello.txt")));
```
```python
writer = client.sandboxes.connect("sbx_writer")
reader = client.sandboxes.connect("sbx_reader")
writer.files.write("/mnt/project/hello.txt", b"Hello from the writer!")
print(reader.files.read("/mnt/project/hello.txt").decode())
```
```bash
printf 'Hello from the writer!' > hello.txt
pt sandbox cp ./hello.txt sbx_writer:/mnt/project/hello.txt
pt sandbox cp sbx_reader:/mnt/project/hello.txt ./hello-from-reader.txt
cat hello-from-reader.txt
```
```curl
curl --fail-with-body -sS -X PUT "$PT_API_URL/v1/sandboxes/$WRITER_ID/files?path=/mnt/project/hello.txt" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary 'Hello from the writer!'
curl --fail-with-body -sS "$PT_API_URL/v1/sandboxes/$READER_ID/files?path=/mnt/project/hello.txt" \
  -H "Authorization: Bearer $PT_TOKEN"
```

Changes can take a moment to appear in another sandbox. Read-only mounts see these changes but cannot modify files.

**Concurrent writes:** Have each sandbox write to different files. Writing to the same file at once can overwrite or mix data.

## Detach and reuse

Stop using the files before detaching. Detaching removes the folder from that sandbox; it keeps the volume's files.

```ts
console.log(await client.volumes.detach("vol_...", {
  sandboxId: "sbx_writer", mountPath: "/mnt/project",
}));
```
```python
print(client.volumes.detach(
    "vol_...", sandbox_id="sbx_writer", mount_path="/mnt/project",
))
```
```bash
# Use the cURL tab to detach this Shared Volume.
```
```curl
curl --fail-with-body -sS "$PT_API_URL/v1/volumes/$VOLUME_ID/detach" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: project-data-detach-writer-01" \
  -d '{"sandbox_id":"sbx_writer","mount_path":"/mnt/project"}'
```

Wait for success. Attach the same volume ID to another sandbox. Your files remain there.

## Delete a volume

**Deleting a volume permanently deletes its files.** Detach every sandbox first, including the reader, and wait for each detachment.

```ts
console.log(await client.volumes.delete("vol_..."));
```
```python
print(client.volumes.delete("vol_..."))
```
```bash
# Use the cURL tab to delete this Shared Volume.
```
```curl
curl --fail-with-body -sS -X DELETE "$PT_API_URL/v1/volumes/$VOLUME_ID" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Idempotency-Key: project-data-delete-01"
```

Wait for the delete operation to succeed.
