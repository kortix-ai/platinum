---
icon: FolderTree
title: Filesystem
description: Read, write, search, and watch files inside a sandbox over HTTP.
---

The filesystem API reads, writes, searches, and watches files inside a sandbox. It works over HTTP — no SSH, no network setup. Use it to move code and data in and out of a running sandbox.

All paths are absolute paths inside the sandbox.

## Read and write

One write carries at most 100 MiB (104,857,600 bytes) through `api.platinum.dev`, whose edge refuses a larger body; the API's own limit is 128 MiB less 4 KiB. One read returns at most 256 MiB. See [Limits](#limits) for larger files.

```ts
await sbx.files.write("/workspace/app.py", "print('hello')");
const buf = await sbx.files.read("/workspace/app.py");
```

```python
sbx.files.write("/workspace/app.py", b"print('hello')")
data = sbx.files.read("/workspace/app.py")
```

```bash
pt sandbox cp ./app.py $ID:/workspace/app.py
pt sandbox cp $ID:/workspace/app.py ./app.py
```

```curl
curl -X PUT "$PT_API_URL/v1/sandboxes/$ID/files?path=/workspace/app.py&mode=0755" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @app.py
curl "$PT_API_URL/v1/sandboxes/$ID/files?path=/workspace/app.py" \
  -H "Authorization: Bearer $PT_TOKEN" -o app.py
```

Writes create parent directories automatically. There is no batch upload — send one file per call.

Downloads stream with standard HTTP framing; clients must consume the response body rather than require a `Content-Length` header. Ranged reads report the complete file size and EOF state in `X-Total-Bytes` and `X-PT-EOF`.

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
pt sandbox fs ls $ID /workspace
pt sandbox fs stat $ID /workspace/app.py
pt sandbox fs mkdir $ID /workspace/data
```

```curl
curl "$PT_API_URL/v1/sandboxes/$ID/files/list?path=/workspace" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes/$ID/files/stat?path=/workspace/app.py" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/files/mkdir?path=/workspace/data" -H "Authorization: Bearer $PT_TOKEN"
```

`exists` returns a boolean and does not throw. Over REST, use `stat` — a `404` means the path does not exist.

## Delete

Non-empty directories need `recurse`. The API refuses to delete `/`.

```ts
await sbx.files.delete("/tmp/junk");
await sbx.files.delete("/tmp/junkdir", { recurse: true });
```

```python
sbx.files.delete("/tmp/junk")
sbx.files.delete("/tmp/junkdir", recurse=True)
```

```bash
pt sandbox fs rm $ID /tmp/junk
pt sandbox fs rm $ID /tmp/junkdir -r
```

```curl
curl -X DELETE "$PT_API_URL/v1/sandboxes/$ID/files?path=/tmp/junkdir&recurse=true" \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Search and replace

In `replace`, `find` is a regular expression. Escape metacharacters to match them literally. `/` needs no escaping in either `find` or the replacement.

```ts
const files = await sbx.files.find("/workspace", "*.py");
const hits  = await sbx.files.grep("/workspace", "TODO");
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
  -H "Content-Type: application/json" -d '{"path": "/workspace", "find": "TODO", "replace": "DONE", "glob": "*.py"}'
```

`find` matches filename globs — anything `find -name` accepts. `grep` returns one `file:line:content` line per match. For large trees, run ripgrep via [exec](exec.md) if your template ships it.

## Watch for changes

`watch` streams file-change events under a path as Server-Sent Events.

The stream is best-effort. It does not report deletions. A change in the same second as a poll can slip by. Consume it server-side — a browser `EventSource` cannot send the auth header.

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
pt sandbox fs watch $ID /workspace --max-seconds 300
```

```curl
curl -N "$PT_API_URL/v1/sandboxes/$ID/files/watch?path=/workspace&interval_ms=1000&max_seconds=300" \
  -H "Authorization: Bearer $PT_TOKEN"
```

`ready` fires once, after the watcher arms the baseline. The stream reports only changes after that point. The stream ends after `max_seconds` — reconnect to keep watching.

## Limits

| Limit | Value |
|---|---|
| Upload (`PUT /files`) | 100 MiB per request (104,857,600 bytes) through `api.platinum.dev`: the edge answers a larger body with an HTML `413` before it reaches the API. The API's own limit is 128 MiB less 4 KiB (134,213,632 bytes): a larger body gets `413 payload_too_large` with the limit in `max_bytes`. Either way nothing is written. |
| Download (`GET /files`) | 256 MiB per request. A larger file gets `413 file_too_large` with its `size` and the limit in `max_bytes`. Read it in ranges with `offset` and `limit` (up to 50 MiB per range). |
| RPC replies (stat, list, find, grep) | 16 MiB per call. A directory whose listing is larger gets `413 list_too_large`; a larger `find` or `grep` result gets `413 reply_too_large`. |

Every write replaces the whole file. There is no append, so one path cannot be uploaded in chunks. For files past the upload limit, fetch them from inside the sandbox with `wget`/`curl` via [exec](exec.md), or upload them to a [volume](volumes.md) and mount it.

File calls reset the auto-stop idle timer. Steady traffic keeps an ephemeral sandbox alive.

## Behavior details

The async Python client (`AsyncPlatinum`) mirrors `sbx.files` with awaited calls.

| Detail | Behavior |
|---|---|
| Sandbox state | Must be `running`, else `409 sandbox_not_running` |
| Paths | `..` segments and NUL bytes → `400` |
| Non-empty delete without `recurse` | `409 directory_not_empty` |
| Delete of `/` (also `//`, `/.`) | `400 root_delete_refused` |
| A file where a directory is needed (mkdir or PUT under a file) | `409 not_a_directory` |
| A directory where a file is needed (PUT onto a directory) | `409 not_a_file` |
| A listing over the 16 MiB reply limit | `413 list_too_large`, not retryable. List a subdirectory, use `find` with `max`, or write `ls` output to a file with [exec](exec.md) and download it |
| The sandbox's own disk is full (PUT or mkdir) | `507 disk_full` — free space in the guest or grow it with `POST /v1/sandboxes/:id/resize {"disk_gb": …}` (a running sandbox grows in place) |
| Write response | `{ ok, size, mode }`. `mode` is octal: the mode the file has after the write |
| Read response | Bytes; octal mode in `x-pt-mode` header |
| `mode` on PUT | Octal (`0755`), HTTP-only; SDKs never set it. Applied exactly, to a new or an existing file. Without it, a new file is `0644` and an existing file keeps its mode. Not octal, or over `7777`: `400 invalid_mode` |
| `mode` on mkdir | Octal, HTTP-only, default `0755` |
| `stat` response | `{ ok, size, mode, mtime, is_dir }` — decimal permission bits (493 = `0755`), `mtime` unix ms, `is_dir` always present |
| `max` on find / grep | Result cap — default 500, max 5000 |
| Search timeouts | find 15 s, grep 30 s, replace 60 s |
| `replace` response | `{ ok, stdout, stderr }`, no per-file change count. A failed `sed` (bad expression, unwritable file) is `422 replace_failed` with sed's output |
| `watch` tunables | `path` default `/workspace`; `interval_ms` 500–10000 (default 1000); `max_seconds` 5–3600 (default 300) |
| `change` payload | `{ ts, type, path }` — `ts` unix seconds; `type`: `file`, `dir`, `link`, `other` |

Exact request and response schemas are in the [API reference](/docs/api).

## Browse from the dashboard

The sandbox detail view in the [dashboard](https://www.platinum.dev/dashboard#sandboxes) has a **Files** tab — browse, upload, download.

## See also

- **[Exec](exec.md)** — run commands and code, redirect large output to files
- **[Volumes](volumes.md)** — persistent storage that outlives a sandbox
- **[API reference](/docs/api)** — exact request/response schemas
