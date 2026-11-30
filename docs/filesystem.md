---
icon: FolderTree
title: Filesystem
description: Read, write, search and watch files in a running sandbox over HTTP.
---

Move code and data in and out of a running sandbox, search it and watch it for changes. No SSH or network setup. Paths are absolute paths inside the sandbox.

## Read and write

```ts
await sbx.files.write("/workspace/app.py", "print('hello')");
const bytes = await sbx.files.read("/workspace/app.py");
```
```python
sbx.files.write("/workspace/app.py", "print('hello')")
data = sbx.files.read("/workspace/app.py")
```
```bash
pt sandbox cp ./app.py $SBX:/workspace/app.py
pt sandbox cp $SBX:/workspace/app.py ./app.py
```
```curl
curl -X PUT "$PT_API_URL/v1/sandboxes/$SBX/files?path=/workspace/app.py" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @app.py
curl "$PT_API_URL/v1/sandboxes/$SBX/files?path=/workspace/app.py" \
  -H "Authorization: Bearer $PT_TOKEN" -o app.py
```

- A write creates missing parent directories and replaces the whole file. There is no append.
- A new file gets mode `0644`. An existing file keeps its mode. Over HTTP, `?mode=0755` sets it.
- `atomic: true` (Python `atomic=True`) writes to a temp file and renames it into place, so readers never see a half-written file.
- One file per call.

For a file over the read limit, read it in pieces with `readRange` (TS) or `?offset=&limit=` (HTTP).

## List, stat, mkdir

```ts
const entries = await sbx.files.list("/workspace");
const st = await sbx.files.stat("/workspace/app.py");
const there = await sbx.files.exists("/workspace/app.py");
await sbx.files.mkdir("/workspace/data");
```
```python
entries = sbx.files.list("/workspace")
st = sbx.files.stat("/workspace/app.py")
there = sbx.files.exists("/workspace/app.py")
sbx.files.mkdir("/workspace/data")
```
```bash
pt sandbox fs ls $SBX /workspace
pt sandbox fs stat $SBX /workspace/app.py
pt sandbox fs mkdir $SBX /workspace/data
```
```curl
curl "$PT_API_URL/v1/sandboxes/$SBX/files/list?path=/workspace" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes/$SBX/files/stat?path=/workspace/app.py" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/files/mkdir?path=/workspace/data" -H "Authorization: Bearer $PT_TOKEN"
```

`exists` returns `false` instead of throwing. Over HTTP, `stat` answers `404` for a missing path.

## Delete

```ts
await sbx.files.delete("/tmp/junkdir", { recurse: true });
```
```python
sbx.files.delete("/tmp/junkdir", recurse=True)
```
```bash
pt sandbox fs rm $SBX /tmp/junkdir -r
```
```curl
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX/files?path=/tmp/junkdir&recurse=true" -H "Authorization: Bearer $PT_TOKEN"
```

A non-empty directory needs `recurse`. Deleting `/` is refused.

## Search and replace

```ts
const files = await sbx.files.find("/workspace", "*.py");
const hits = await sbx.files.grep("/workspace", "TODO");
await sbx.files.replace("/workspace", "TODO", "DONE", { glob: "*.py" });
```
```python
files = sbx.files.find("/workspace", "*.py")
hits = sbx.files.grep("/workspace", "TODO")
sbx.files.replace("/workspace", "TODO", "DONE", glob="*.py")
```
```bash
pt sandbox fs find $SBX '*.py' --path /workspace
pt sandbox fs grep $SBX TODO --path /workspace
pt sandbox fs replace $SBX TODO DONE --path /workspace --glob '*.py'
```

- `find` matches file names against a glob.
- `grep` takes an extended regex and returns one `file:line:content` per match.
- `replace` takes an extended regex too. Escape special characters to match them literally.
- `find` and `grep` return 500 results by default. Pass `max` for up to 5,000.

## Watch for changes

```ts
for await (const ev of sbx.files.watch("/workspace", { maxSeconds: 300 })) {
  if (ev.event === "change") console.log(ev.data.path);
}
```
```python
for ev in sbx.files.watch("/workspace", max_seconds=300):
    if ev["event"] == "change":
        print(ev["data"]["path"])
```
```bash
pt sandbox fs watch $SBX /workspace --max-seconds 300
```

The stream sends `ready` once, then a `change` event for each file created or modified. It polls, so it doesn't report deletions and can miss a quick second change. It ends after `max_seconds`, 300 by default and up to 3,600. Reconnect to keep watching.

Read it from your server: a browser `EventSource` can't send the auth header.

## Limits

| | |
|---|---|
| Read | 256 MiB per call. A range read takes up to 50 MiB. |
| Write | 128 MiB at most per call. The `413` says the exact limit in `max_bytes`. |
| `list`, `stat`, `find`, `grep` reply | 16 MiB |

For bigger files, download them from inside the sandbox with `curl` via [`exec`](exec.md), or put them on a [volume](volumes.md).

## Errors

| Code | Status | Meaning |
|---|---|---|
| `sandbox_not_running` | 409 | Start the sandbox, or add [`resume`](sandboxes.md#resume-on-call). |
| `file_too_large` | 413 | Over 256 MiB. Read it in ranges. |
| `payload_too_large` | 413 | The upload is over the write limit. Nothing was written. |
| `list_too_large` | 413 | The listing is over 16 MiB. List a subdirectory. |
| `directory_not_empty` | 409 | Add `recurse` to delete it. |
| `not_a_directory` · `not_a_file` | 409 | A file is where a directory should be, or the other way round. |
| `root_delete_refused` | 400 | You can't delete `/`. |
| `disk_full` | 507 | The sandbox's disk is full. Free space or [grow it](sandboxes.md#resize). |
| `replace_failed` | 422 | `sed` rejected the expression or couldn't write a file. |

## See also

- **[Processes & code execution](exec.md)**: run commands and code
- **[Volumes](volumes.md)**: storage that outlives a sandbox
- **[API reference](/docs/api)**: full request and response shapes
