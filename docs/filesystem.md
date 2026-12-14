---
icon: FolderTree
title: Filesystem
description: Read, write, search and watch files in a running sandbox over HTTP.
---

The filesystem API reads, writes, searches and watches files in a sandbox. Use it to move code and data in and out without a shell or network setup.

Browse files in the **Files** tab of a sandbox in the [dashboard](https://www.platinum.dev/dashboard#sandboxes). Every call needs a `running` sandbox. All paths are absolute.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const sbx = await client.sandboxes.create({ cpu: 1 }, { waitForRunning: true });

await sbx.files.write("/workspace/app.py", "print('hello')\n");
const text = new TextDecoder().decode(await sbx.files.read("/workspace/app.py"));
const entries = await sbx.files.list("/workspace");
// [{ name: "app.py", size: 15, mode: 420, is_dir: false }]

await sbx.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(cpu=1, wait_for_running=True)

sbx.files.write("/workspace/app.py", b"print('hello')\n")
text = sbx.files.read("/workspace/app.py").decode()
entries = sbx.files.list("/workspace")
# [{"name": "app.py", "size": 15, "mode": 420, "is_dir": False}]

sbx.delete()
```

The write creates `/workspace` if it is missing, and the read returns the bytes.

## Read and write

Write a file by sending its bytes to a path. Read it back by path.

1. In the [dashboard](https://www.platinum.dev/dashboard#sandboxes), open **Sandboxes** and select a running sandbox.
2. Open the **Files** tab.
3. Click **↑ upload** to send files, or **New folder** to make a directory.

```ts
await sbx.files.write("/workspace/app.py", "print('hello')");
const buf = await sbx.files.read("/workspace/app.py"); // Uint8Array
```
```python
sbx.files.write("/workspace/app.py", b"print('hello')")
data = sbx.files.read("/workspace/app.py")  # bytes
```
```bash
pt sandbox cp ./app.py $ID:/workspace/app.py
pt sandbox cp $ID:/workspace/app.py ./app.py
pt sandbox fs write $ID /workspace/note.txt 'some text'
pt sandbox fs read $ID /workspace/note.txt
```
```curl
curl -X PUT "$PT_API_URL/v1/sandboxes/$ID/files?path=/workspace/app.py&mode=0755" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @app.py
# {"ok":true,"size":12,"mode":"755"}
curl "$PT_API_URL/v1/sandboxes/$ID/files?path=/workspace/app.py" \
  -H "Authorization: Bearer $PT_TOKEN" -o app.py
```

A write creates missing parent directories and replaces the whole file. There is no append. A new file gets mode `0644`, and an existing file keeps its mode. Over REST, `mode` sets octal bits on any write.

The TypeScript SDK sends a body over 64 MiB in parts and joins them in the sandbox. Each part goes with `stream=true`, so the sandbox writes it while it uploads. Over REST, pass `stream=true` only for a file you delete when the upload fails: a failed upload leaves it partly written. A plain write leaves the file alone until the whole body has arrived.

Move files over 256 MiB through a [volume](volumes.md), or download them from inside the sandbox with [exec](exec.md).

### Read part of a file

Read a byte range by passing an offset and a length of up to 50 MiB. The response says the file's full size and whether the range reached the end.

```ts
const part = await sbx.files.readRange("/workspace/app.py", { offset: 0, length: 5 });
// { data: Uint8Array(5), totalBytes: 26, eof: false }
```
```python
# published SDK: no ranged read. Call GET /v1/sandboxes/:id/files with offset and limit.
```
```bash
# no CLI flag: call the API through the CLI
pt api /v1/sandboxes/$ID/files --query "path=/workspace/app.py&offset=0&limit=5"
```
```curl
curl "$PT_API_URL/v1/sandboxes/$ID/files?path=/workspace/app.py&offset=0&limit=5" \
  -H "Authorization: Bearer $PT_TOKEN" -D -
# HTTP/2 206 · x-total-bytes: 12 · x-pt-eof: false
```

### Replace a file atomically

Replace a file in one step by passing `atomic`. A reader then sees the whole old file or the whole new one.

```ts
await sbx.files.write("/workspace/config.json", "{}", { atomic: true });
```
```python
sbx.files.write("/workspace/config.json", b"{}", atomic=True)
```
```bash
# no CLI flag: call the API through the CLI
pt api PUT /v1/sandboxes/$ID/files/atomic --query "path=/workspace/config.json" -d '{}'
```
```curl
curl -X PUT "$PT_API_URL/v1/sandboxes/$ID/files/atomic?path=/workspace/config.json" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary '{}'
```

The new file does not inherit the old file's owner or mode, and a symlink at the path becomes a regular file.

## List, stat, mkdir

List a directory, stat a path, or make a directory by passing its path.

```ts
const entries = await sbx.files.list("/workspace");
const st = await sbx.files.stat("/workspace/app.py");
// { ok: true, size: 26, mode: 420, mtime: 1796321452163, is_dir: false }
const there = await sbx.files.exists("/workspace/app.py"); // true
await sbx.files.mkdir("/workspace/data/sub");
```
```python
entries = sbx.files.list("/workspace")
st = sbx.files.stat("/workspace/app.py")
there = sbx.files.exists("/workspace/app.py")  # True
sbx.files.mkdir("/workspace/data/sub")
```
```bash
pt sandbox fs ls $ID /workspace
pt sandbox fs stat $ID /workspace/app.py
pt sandbox fs mkdir $ID /workspace/data/sub
```
```curl
curl "$PT_API_URL/v1/sandboxes/$ID/files/list?path=/workspace" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes/$ID/files/stat?path=/workspace/app.py" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/files/mkdir?path=/workspace/data/sub" -H "Authorization: Bearer $PT_TOKEN"
```

`mode` is decimal permission bits: `420` is `0644`. `mkdir` creates missing parents.

## Delete files

Delete a path by passing it. Add `recurse` for a directory that is not empty.

```ts
await sbx.files.delete("/workspace/data", { recurse: true });
```
```python
sbx.files.delete("/workspace/data", recurse=True)
```
```bash
pt sandbox fs rm $ID /workspace/data -r
```
```curl
curl -X DELETE "$PT_API_URL/v1/sandboxes/$ID/files?path=/workspace/data&recurse=true" \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Search and replace

Find files by name glob, search their content, or replace text in them, by passing a root path and a pattern.

```ts
const files = await sbx.files.find("/workspace", "*.py");     // ["/workspace/app.py"]
const hits = await sbx.files.grep("/workspace", "TODO");      // ["/workspace/app.py:2:# TODO fix"]
await sbx.files.replace("/workspace", "TODO", "DONE", { glob: "*.py" });
```
```python
files = sbx.files.find("/workspace", "*.py")
hits = sbx.files.grep("/workspace", "TODO")
sbx.files.replace("/workspace", "TODO", "DONE", glob="*.py")
```
```bash
pt sandbox fs find $ID '*.py' --path /workspace
pt sandbox fs grep $ID TODO --path /workspace
pt sandbox fs replace $ID TODO DONE --path /workspace --glob '*.py'
```
```curl
curl "$PT_API_URL/v1/sandboxes/$ID/files/find?path=/workspace&pattern=*.py&max=500" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes/$ID/files/grep?path=/workspace&pattern=TODO&max=500" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/files/replace" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"path": "/workspace", "find": "TODO", "replace": "DONE", "glob": "*.py"}'
```

| Call | Pattern | Returns |
| --- | --- | --- |
| `find` | A name glob, as `find -name` takes | Matching paths |
| `grep` | An extended regular expression | One `file:line:content` line per match |
| `replace` | An extended regular expression, run by `sed -E` on each file that matches `glob` (default `*`) | `{ ok, stdout, stderr }`, with no count of changes |

A `replace` that `sed` rejects leaves the files as they were. The CLI searches `/workspace` when you omit `--path`.

## Watch for changes

Watch a directory by passing its path. Changes arrive as Server-Sent Events.

```ts
for await (const ev of sbx.files.watch("/workspace", { maxSeconds: 300 })) {
  if (ev.event === "change") console.log(ev.data.type, ev.data.path); // file /workspace/new.txt
}
```
```python
for ev in sbx.files.watch("/workspace", max_seconds=300):
    if ev["event"] == "change":
        print(ev["data"]["type"], ev["data"]["path"])
```
```bash
pt sandbox fs watch $ID /workspace --max-seconds 300
```
```curl
curl -N "$PT_API_URL/v1/sandboxes/$ID/files/watch?path=/workspace&interval_ms=1000&max_seconds=300" \
  -H "Authorization: Bearer $PT_TOKEN"
```

`ready` comes first, once the watch is armed. Only changes after it are reported. Each `change` carries `ts` (Unix seconds), `type` (`file`, `dir`, `link` or `other`) and `path`. `heartbeat` follows every poll.

The watch polls for new modification times. It does not report a deleted file, although the directory that held it shows as changed. The stream ends after `max_seconds`, so reconnect to keep watching. A browser `EventSource` cannot send the `Authorization` header, so read the stream from a server.

## Limits

| Limit | Value |
| --- | --- |
| One download | 256 MiB |
| One ranged read | 50 MiB (`limit`) |
| One upload | Named in `max_bytes` when an upload passes it |
| `list`, `stat`, `find`, `grep` reply | 16 MiB |
| `find`, `grep` results | Default 500, at most 5000 (`max`) |
| Search time | `find` 15 s, `grep` 30 s, `replace` 60 s |
| `watch` | `interval_ms` 500 to 10000 (default 1000), `max_seconds` 5 to 3600 (default 300), path default `/workspace` |
| Read calls per sandbox | 50 per second, bursts of 100 |
| Open watches | Count toward 32 long-held calls per sandbox and 256 per organization |

File calls count as activity, so they reset the sandbox's idle timer.

### When a file call fails

| Error | Cause |
| --- | --- |
| `400` | The path has a `..` segment or a NUL byte |
| `400 invalid_mode` | `mode` is not valid octal bits |
| `400 root_delete_refused` | A delete of `/` |
| `404 path_not_found`, `404 not_found` | Nothing at that path. `exists` returns `false` instead |
| `403 permission_denied` | The guest refused the operation |
| `409 not_a_directory` | A part of the path is a file |
| `409 not_a_file` | The path is a directory where a file is needed |
| `409 directory_not_empty` | Delete a directory with files in it with `recurse` |
| `409 atomic_write_unsupported` | The template is too old for `atomic` |
| `409 sandbox_not_running` | The sandbox is not `running` |
| `413 file_too_large` | The file is over 256 MiB. `size` and `max_bytes` say by how much |
| `413 payload_too_large` | The upload is over the limit in `max_bytes`. Nothing is written |
| `413 list_too_large`, `413 reply_too_large` | The reply is over 16 MiB |
| `422 replace_failed` | `sed` rejected the expression. The message says why |
| `429 rate_limited` | Over 50 read calls per second |
| `507 disk_full` | The sandbox disk is full. Free space or [resize](sandboxes.md) the disk |
