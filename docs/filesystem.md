---
icon: FolderTree
title: Filesystem
description: Read, write, search, and watch files inside a sandbox.
---

Read, write, search, and watch files inside a sandbox — no SSH, no network setup. Paths are absolute guest paths.

## Pick an operation

| Operation | REST | TS SDK | Python SDK |
|---|---|---|---|
| Download / read | `GET /v1/sandboxes/:id/files?path=` | `sbx.files.read(path)` | `sbx.files.read(path)` |
| Upload / write | `PUT /v1/sandboxes/:id/files?path=` | `sbx.files.write(path, body)` | `sbx.files.write(path, body)` |
| List directory | `GET …/files/list?path=` | `sbx.files.list(path)` | `sbx.files.list(path)` |
| Stat | `GET …/files/stat?path=` | `sbx.files.stat(path)` | `sbx.files.stat(path)` |
| Exists | stat, `404` → false | `sbx.files.exists(path)` | `sbx.files.exists(path)` |
| Create directory | `POST …/files/mkdir?path=` | `sbx.files.mkdir(path)` | `sbx.files.mkdir(path)` |
| Delete | `DELETE …/files?path=&recurse=` | `sbx.files.delete(path, { recurse })` | `sbx.files.delete(path, recurse=)` |
| Find by name | `GET …/files/find?path=&pattern=` | `sbx.files.find(path, pattern)` | `sbx.files.find(path, pattern)` |
| Grep contents | `GET …/files/grep?path=&pattern=` | `sbx.files.grep(path, pattern)` | `sbx.files.grep(path, pattern)` |
| Find & replace | `POST …/files/replace` | `sbx.files.replace(path, find, replace)` | `sbx.files.replace(path, find, replace)` |
| Watch changes (SSE) | `GET …/files/watch?path=` | `sbx.files.watch(path)` | `sbx.files.watch(path)` |

The async Python client (`AsyncPlatinum`) mirrors `sbx.files`. The CLI covers the basics: `pt sandbox cp` and `pt sandbox fs ls|read|write|rm|mkdir|stat`.

## Upload and download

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
curl -X PUT "$PT_API_URL/v1/sandboxes/$ID/files?path=/workspace/app.py&mode=0755" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @app.py
curl "$PT_API_URL/v1/sandboxes/$ID/files?path=/workspace/app.py" \
  -H "Authorization: Bearer $PT_TOKEN" -o app.py
```

Parent directories are created automatically.

No batch upload — one file per call:

```ts
for (const f of ["a.py", "b.py", "c.py"])
  await sbx.files.write(`/workspace/${f}`, fs.readFileSync(f));
```

```python
for f in ["a.py", "b.py", "c.py"]:
    sbx.files.write(f"/workspace/{f}", Path(f).read_bytes())
```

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

## Delete

```ts
await sbx.files.delete("/tmp/junk");
await sbx.files.delete("/tmp/junkdir", { recurse: true });
```

```python
sbx.files.delete("/tmp/junk")
sbx.files.delete("/tmp/junkdir", recurse=True)
```

```bash
pt sandbox fs rm $ID /tmp/junkdir -r
```

Non-empty directories need `recurse`. Deleting `/` is refused.

## Search and replace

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
curl "$PT_API_URL/v1/sandboxes/$ID/files/find?path=/workspace&pattern=*.py&max=500" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes/$ID/files/grep?path=/workspace&pattern=TODO&max=500" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/files/replace" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"path": "/workspace", "find": "TODO", "replace": "DONE", "glob": "*.py"}'
```

`find` matches filename globs — anything `find -name` accepts. `grep` returns one `file:line:content` line per match. In `replace`, `find` is an ERE regex handed to `sed -E`, so escape metacharacters for literal matches. For large trees, run ripgrep via [exec](exec.md) if the template ships it.

## Watch for changes

Stream file-change events under a path as Server-Sent Events.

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
curl -N "$PT_API_URL/v1/sandboxes/$ID/files/watch?path=/workspace&interval_ms=1000&max_seconds=300" \
  -H "Authorization: Bearer $PT_TOKEN"
```

`ready` fires once when the baseline is set — only later changes are reported. A `heartbeat` follows every poll tick. The stream ends after `max_seconds` — reconnect to keep watching.

Watch polls `find -newer` inside the guest. Deletions are not detected. mtime granularity is one second, so a change in the same second as a poll tick can be missed — treat the stream as best-effort. Consume it server-side: browser `EventSource` can't send `Authorization`, and `/files/watch` takes no `?token=`.

## Limits

| Limit | Value |
|---|---|
| Upload (`PUT /files`) | 16 MiB practical per request |
| Download (`GET /files`) | 256 MiB per request (buffered end-to-end) |
| RPC replies (stat, list, find, grep) | 16 MiB per call |

The API accepts writes up to 128 MiB (`413 payload_too_large` above). The transport caps uploads at 16 MiB — a 16–128 MiB write passes validation, then breaks mid-transfer. Every PUT truncates the target — there is no append, so chunked uploads to one path don't work. For bigger files, fetch inside the sandbox via [exec](exec.md) (`wget`/`curl`) or stage them on a [volume](volumes.md).

Every file call resets the auto-stop idle timer — steady file traffic keeps an ephemeral sandbox alive.

## Details

| Detail | Behavior |
|---|---|
| Transport | All ops use the in-VM agent over a host-private channel |
| Paths | `..` segments and NUL bytes → `400` |
| Sandbox state | Must be `running`, else `409 sandbox_not_running` |
| Write response | `{ ok, size, mode }` |
| Read response | Bytes; octal mode in `x-pt-mode` header |
| `mode` on PUT | Octal, HTTP-only, default `0644`; SDKs never set it |
| `stat` response | `{ ok, size, mode, mtime }` — decimal permission bits (493 = `0755`), `mtime` unix ms, `is_dir` only when true |
| `list` entries | No mtime |
| `mkdir` inputs | Query params `path` + optional octal `mode` (HTTP-only), not a JSON body |
| Non-empty delete without `recurse` | `500 "directory not empty"` |
| `max` on find/grep | Result cap — default 500, max 5000 |
| `replace` response | `{ ok, stdout, stderr }`, no per-file change count |
| Search execution | In-guest busybox; find/grep/replace time out at 15/30/60 s |
| `watch` path | Default `/workspace` |
| `interval_ms` | 500–10000, default 1000 |
| `max_seconds` | 5–3600, default 300 |
| `change` payload | `{ ts, type, path }` — `ts` unix seconds; `type`: `file`, `dir`, `link`, `other` |

## Browse from the dashboard

The sandbox detail view in the [dashboard](https://platinum.dev/dashboard#sandboxes) has a **Files** tab — browse, upload, download.

## See also

- **[Exec](exec.md)** — run commands and code, redirect large output to files
- **[Volumes](volumes.md)** — persistent storage that survives sandbox deletion
- **[API reference](/docs/api)** — exact request/response schemas
