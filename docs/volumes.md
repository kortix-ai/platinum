---
icon: Database
title: Volumes
description: Keep files between sandboxes and share them with other sandboxes.
---

A volume keeps your files after a sandbox is deleted. Mount it in another sandbox to keep working with the same data.

This guide creates a volume, writes a file, and reads it from a second sandbox.

## Create a volume

Use your workspace's API key as `PT_TOKEN`. For cURL, set `PT_API_URL` to `https://api.platinum.dev`.

This example requests 1 GiB. Your workspace's limits apply.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({
  apiUrl: "https://api.platinum.dev", token: process.env.PT_TOKEN,
});
const created = await client.volumes.create({ name: "project-data", size_gib: 1 });
console.log(created);
```
```python
import os
from platinum import Platinum

client = Platinum(api_url="https://api.platinum.dev", token=os.environ["PT_TOKEN"])
created = client.volumes.create("project-data", size_gib=1)
print(created)
```
```bash
pt volume create project-data --size 1
```
```curl
curl --fail-with-body -sS "$PT_API_URL/v1/volumes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"project-data","size_gib":1}'
```

Save the returned volume ID and replace `vol_...` below with it; the volume's name works too. The SDKs and CLI wait until the volume is `ready`. With cURL, a `202` means it is still `creating`: poll `GET /v1/volumes/$VOLUME_ID` until it is `ready`.

## Mount in sandboxes

[Create two sandboxes](sandboxes.md) and wait until both are running. Replace `sbx_writer` and `sbx_reader` with their IDs.

Start with a read/write mount:

```ts
console.log(await client.volumes.mount("vol_...", "sbx_writer", "/mnt/project"));
```
```python
print(client.volumes.mount("vol_...", "sbx_writer", "/mnt/project"))
```
```bash
pt volume mount vol_... --sandbox sbx_writer --mount-path /mnt/project
```
```curl
curl --fail-with-body -sS "$PT_API_URL/v1/volumes/$VOLUME_ID/mounts" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"sandbox_id":"sbx_writer","mount_path":"/mnt/project"}'
```

The SDKs and CLI wait until the mount is `attached`. With cURL, a `202` means it is still `attaching`: poll `GET /v1/volumes/$VOLUME_ID/mounts` until it is `attached`. Repeat for `sbx_reader` as a read-only mount: pass `{ readOnly: true }`, `read_only=True`, `--read-only`, or `"read_only":true`.

A volume supports multiple read/write mounts when enabled for your workspace.
Use read-only mounts for sandboxes that only need to read.

## Write and read files

After both mounts are attached, `/mnt/project` is a shared folder inside each sandbox.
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

## Unmount and reuse

Stop using the files before unmounting. Unmounting removes the folder from that sandbox; it keeps the volume's files.

```ts
await client.volumes.unmount("vol_...", "sbx_writer", { mountPath: "/mnt/project" });
```
```python
client.volumes.unmount("vol_...", "sbx_writer", mount_path="/mnt/project")
```
```bash
pt volume unmount vol_... --sandbox sbx_writer --mount-path /mnt/project
```
```curl
curl --fail-with-body -sS -X DELETE "$PT_API_URL/v1/volumes/$VOLUME_ID/mounts/sbx_writer?mount_path=/mnt/project" \
  -H "Authorization: Bearer $PT_TOKEN"
```

With cURL, a `204` means the mount is gone; a `202` means it is still `detaching`. Mount the same volume in another sandbox. Your files remain there.

## Delete a volume

**Deleting a volume permanently deletes its files and its snapshots.** Unmount it from every sandbox first, including the reader. A mounted volume answers `409`.

```ts
await client.volumes.delete("vol_...");
```
```python
client.volumes.delete("vol_...")
```
```bash
pt volume rm vol_...
```
```curl
curl --fail-with-body -sS -X DELETE "$PT_API_URL/v1/volumes/$VOLUME_ID" \
  -H "Authorization: Bearer $PT_TOKEN"
```

A `204` means the volume is gone; a `202` means it is still `deleting`.
