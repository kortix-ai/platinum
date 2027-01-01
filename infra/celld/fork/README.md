# Platinum's celld: upstream plus eleven patches

`pt-celld` runs celld **v0.6.3 plus the patches in this directory**. It is built
by `build.sh` and published as a release of
[`kortix-ai/celld`](https://github.com/kortix-ai/celld) (a fork of
`denoland/celld`). `pt-celld.spec.json` pins that release's asset by sha256.
This is the same arrangement as `infra/ch/` for cloud-hypervisor.

## Why a fork

celld's internal listener serves the peer protocol **and** an operator API that
upstream does not authenticate (docs/security.md, v0.6.2/v0.6.3):

| route | does |
| --- | --- |
| `/state` | lists every resident cell's scope |
| `/do/<scope>` | sends a request straight to any ordinary Durable Object, past the Worker's routing |
| `/cell/<scope>`, `/evict/<scope>` | resolves, activates or evicts a cell |
| `POST /shutdown`, `/reload`, `/rebalance/*` | stops the node, reloads, toggles rebalancing |

Upstream's answer is a trusted private network. On Platinum that network is
the fleet's own peer pairs plus the host. Other fleets, other orgs and the
internet cannot reach it (`src/peerGroups.ts`, and the expose refusal
`celld_internal_port`). **The node itself can.** Measured on 0.6.3
(2026-11-13, local MinIO, the repo's `testdata/worker`):

```
Worker fetch("http://127.0.0.1:<internal>/state")          -> 200, every resident scope
Worker fetch("http://127.0.0.1:<internal>/do/Counter:<id>") -> 200, that object's state
```

So a single SSRF in a Worker, such as an agent fetching a URL it was handed,
reaches every user's Durable Object and a shutdown switch. celld has no option
to restrict a Worker's outbound fetch. A guest firewall cannot tell a Worker's
fetch to a peer's `:8090` from celld's own peer traffic, because both leave
the same process for the same destination. Only celld can tell them apart.

## The patch (`0001-operator-token.patch`, `crates/celld/main.rs` only)

When `CELLD_OPERATOR_TOKEN` is set and non-empty, the operator routes above
require `Authorization: Bearer <token>`. The comparison is constant-time
(`subtle`, already a celld dependency), and anything else gets `401`. When it
is unset, behaviour is exactly upstream's. The peer and runtime routes
(`/peer/*`, `/runtime/*`) are not touched: they already verify the fleet HMAC.

Platinum's side:
- The host derives one token per sandbox: `HMAC(host secret, "celld-operator" ‖ sandbox id)`, in host-agent `cell_operator.go`.
- The host passes it to the cell as `CELLD_OPERATOR_TOKEN`.
- The host presents it on its `/state` poll (`cellstate.go`).
- `celld-stop.sh` reads it from the node's own environment, on stdin, never argv.
- The CP refuses a caller-set value (`CELL_CREDENTIAL_ENV_KEYS`).

A stock celld ignores the variable and starts normally (checked on 0.6.2 and
0.6.3), so the host hands it to every cell whatever binary a template pins.

## Verified (2026-11-13, patched 0.6.3 against local MinIO)

1. A Worker's own `fetch` to `/state`, `/do`, `/cell`, `/evict` and `/reload` gets `401`.
2. The host with no token or a wrong token gets `401`, including `POST /shutdown`, and the node stays up.
3. The host with the right token gets `200`.
4. The public Worker and Durable Objects are unaffected.
5. Two nodes with **different** tokens peer normally: a call through node B is routed to owner A (`route: remote`), and three increments landed in order with zero peer errors.
6. An authorised `POST /shutdown` hands cells to the peer in 0.3 s with the state intact.
7. `celld-stop.sh preserve` stops both nodes cleanly in 0.33 s, and a restart reads the state back.
8. Under `nodejs_compat`, Worker code sees an empty `process.env`, no `Deno.env` and no matching globals, so neither the token nor the storage keys are visible to it.

## The patch (`0002-memory-limits.patch`): one request cannot OOM-kill the node

V8's heap limit (`CELLD_V8_HEAP_LIMIT_MB`, 128 MB) does not count ArrayBuffer
memory. Stock celld therefore lets one request take the whole node down: an
OOM kill, or a swap stall past its lease and a self-fence (rc=3). Every cell
on the node goes down with it. The patch adds two limits per process:

| limit | knob (default) | what it does |
| --- | --- | --- |
| ArrayBuffer budget (`array_buffer_budget.rs`) | `CELLD_ARRAY_BUFFER_LIMIT_MB` (half of memory) | Every isolate allocates ArrayBuffers through one budgeted allocator. The allocation that would cross the budget throws `RangeError: Array buffer allocation failed`. An async op's bytes (fetch body, storage read) reject with the same error. Other Rust→JS bytes are charged but not refused, because their routes cap their size. |
| memory guard (`memory_guard.rs`) | `CELLD_MEMORY_LIMIT_MB` (85% since pt.4; 0 disables) | Resizable ArrayBuffers and WebAssembly memory never reach the allocator. A thread samples resident plus swapped memory every 10 ms (25 ms before pt.4). Over the line, it interrupts the running JavaScript, runs a GC, waits up to 100 ms for the sweeper, and then terminates the request with `Worker exceeded its memory limit` (like the CPU watchdog). If memory is still over the line 10 s after a termination, it is held across requests, so the node shuts down gracefully and its supervisor starts a fresh one. |

`celld-boot.sh` splits both limits between nodes when `CELLD_NODES>1`, because
each node is its own process.

**`0003-memory-floor.patch`** (pt.3) adds a second guard line. The guard also
trips when the machine has less than `CELLD_MEMORY_FLOOR_MB` available
(MemAvailable, or the cgroup limit minus its working set). The default is 10%
of memory, at least 64 MiB, and `0` disables it. It counts only while celld
holds at least half its own line. Why: on a real 4 GiB Dev cell, pt.2 got
OOM-killed by 4096 small resizable buffers while it held less than its 90%
line, because dockerd, the agent and the kernel hold the rest of the guest.
The half-line condition keeps a guest that is short of memory for another
reason (a Worker's containers) from having every request terminated.

**`0004-guard-headroom.patch`** (pt.4) gives the guard more room on a real guest:
it samples every 10 ms (was 25 ms), and the defaults move to an 85% process
line and a 15% machine floor (were 90% and 10%). On a real 4 GiB Dev cell,
about one guard-handled attack in four still won pt.3's race: a fill grows
2–5 GB/s, and the lines sat a few hundred MiB from the kernel's OOM kill.
The pt.3 run where every attack was caught shows the guard working on that
cell: rab was terminated at 3550/3524 MiB, rabmany by the floor at 380/391 MiB
available, and wasm and wasmmany at 3525 and 3528 MiB. The node never
restarted, and a 600 MiB job passed after them.

**`0005-memory-returns.patch`** (pt.5) is for prod's 2 GiB cells. There, pt.4
fenced itself (rc=3) four times in three minutes. After budget-refused attacks,
the process still held the gigabyte the budget had refused: glibc keeps freed
blocks of 256 KiB and up, and jemalloc keeps freed Rust pages (fetch bodies,
storage reads) for 10 s. The next attack then pushed the guest into zram
thrash past its lease. The changes:
- ArrayBuffers of 256 KiB and up get their own pages, and `munmap` returns
  them on free.
- The guard purges jemalloc after its GC.
- The defaults keep 384 MiB for dockerd, the agent and the kernel: the line
  is min(85%, memory − 384 MiB) and the floor is max(15%, 384 MiB).

Measured on the build box: a 2 GiB cgroup with a resident 350 MiB hog, at a
2 GiB cell's 983/1582 MiB. All 8 attacks were handled, with 0 deaths.

**`0006-memory-stall.patch`** (pt.6) adds the line that actually holds a 2 GiB
cell. On Dev, pt.5 still fenced under a resizable-buffer attack, and no
guard termination was logged first. zram (zstd) swaps the attacker's
compressible pages out, so `MemAvailable` stays above the floor and the
process line is not reached, while reclaim stalls every thread, the lease
renewal among them. The new line trips when the machine spends
`CELLD_MEMORY_STALL_PCT` (default 25%) of the last 200 ms with every runnable
task stalled on memory (PSI `full`), counted only while the stall is still
going on and celld holds half its line. On a real 2 GiB Dev cell, every
attack was terminated by it (33–82% stall), with the node up and the next
request served. At 2 GiB this line fires before the 983 MiB ArrayBuffer
budget is used up, so code that gets near 1 GB is terminated rather than
handed a catchable RangeError: the guest really runs out of RAM first.

Measured on the build box: a 2 GiB cgroup with zram (the shape of a 2 GiB
cell), budget 1024 MiB, guard 1843 MiB. The hostile Worker and the runner
are in `infra/celld/test/memattack/`. Pings went to the same Worker while each attack ran.

| attack (one request) | stock v0.6.3-pt.1 | patched |
| --- | --- | --- |
| 4096 × `new Uint8Array(1 MiB).fill(1)` | OOM-killed | RangeError, node up |
| 64 × `await (await fetch(64 MiB)).arrayBuffer()` kept | OOM-killed | RangeError at 1.1 GiB, pings 15/15 |
| 64 × AES-GCM encrypt of 64 MiB kept | OOM-killed | RangeError, node up |
| 64 × `structuredClone(64 MiB)` kept | OOM-killed | refused (`Unable to deserialize`), node up |
| resizable ArrayBuffer grown to 4 GiB | OOM-killed | memory-limit termination, pings 7/7 |
| 4096 small resizable buffers kept | OOM-killed | memory-limit termination, pings 8/8 |
| `WebAssembly.Memory` grown to 4 GiB | OOM-killed | memory-limit termination, pings 7/7 |
| 4096 wasm memories kept | OOM-killed | memory-limit termination, pings 8/8 |
| 64 MiB kept in module scope per request | — | every request over the line terminated, then a clean self-shutdown 10 s later (no OOM kill) |

After every attack, a 32 MiB allocation in the same Worker succeeds, so no
innocent request is blamed. Process deaths: 8 of 8 attacks on stock, 0 patched. Overhead,
as medians of 7 (stock → patched): 200k small allocations 270 → 261 ms;
2000 SHA-256 digests 531 → 532 ms; a legitimate 600 MiB job 419 → 432 ms;
streaming 256 MiB 541 → 547 ms.

Three things in V8 shaped the code:
- `v8::ArrayBuffer::new` called from Rust aborts the process when the allocator
  refuses it. So allocations of 64 bytes or less are never refused, and
  `webcrypto_return_bytes` builds its store from bytes instead.
- An isolate moves between threads under its `Locker`, and an interrupt
  requested while it is unlocked can lose its flag. The guard therefore
  re-requests every 50 ms, and a check in progress blocks new requests, so
  requests never pile up faster than V8 drains them.
- A collection does not lower RSS at once (the backing-store sweeper runs in
  the background), and `malloc_trim` stalled a guest that was at its limit.
  The guard waits for the sweeper instead, and celld collects once more when it
  hands a memory termination back.

## The patch (`0007-disk-reserve.patch`, pt.7): a full disk cannot take the node down

A Worker that filled its node's disk took the node down for good. On a 2 GiB
Dev cell with a 10 GB disk, on pt.6:

1. At 9.2 GiB of Durable Object values, celld's WAL capture failed with
   "database or disk is full".
2. celld aborted (rc 134).
3. Every restart then failed on the same full disk (rc 1). The supervisor's
   backoff grew, and the platform still showed the cell running.

Reads, deletes and the application's own recovery could never run again. This
was reproduced three times; the node never answered again.

The patch caps each database before it is used. Its SQLite `max_page_count` is
set to the pages it holds plus the filesystem's free space above a reserve,
re-read at most every 100 ms.

- A write that needs a new page past the cap fails with `SQLITE_FULL`. celld
  already handles that: a statement error the Worker can catch
  (`storage.put: database or disk is full`), or a failed-closed actor where
  SQLite rolled an explicit transaction back.
- Reads, deletes and writes into pages the database already holds keep
  working, as at a Cloudflare Durable Object's storage limit.
- The node keeps room for its WAL, replication segments and log.
- `CELLD_DISK_RESERVE_MB` sets the reserve (0 turns it off). The default is the
  larger of 512 MiB and 5% of the filesystem.

Measured with `celld dev` and `CELLD_DISK_RESERVE_MB` set to leave 400 MiB of
room (the probe Worker writes 512 KiB values into one Durable Object):

| step | result |
| --- | --- |
| fill 8 MiB per request | refused at 378.5 MiB, `storage.put: database or disk is full` |
| at the reserve | ping 200, read ok, small write ok |
| delete 64 MiB, then write 16 MiB | both ok (freed pages reused) |
| write past the freed pages | refused again at the same 378.5 MiB |

The log line, once when it starts refusing: `disk reserve reached: a storage
write that needs more space fails with SQLITE_FULL until space is freed`.

On a real Dev cell (2 GiB RAM, 5 GB disk, the runner built from this spec), the
same Worker filled one Durable Object 32 MiB a request:

| | pt.6 (10 GB disk, 3 runs) | pt.7 (5 GB disk) |
| --- | --- | --- |
| disk fills | WAL capture fails, celld aborts (rc 134), every restart fails (rc 1) | `storage.put: database or disk is full` at 3,507 MiB; log `free_mib=511 reserve_mib=512` |
| right after | node unreachable | ping, read, small write ok |
| 60 s later | unreachable, cell shown running | all ok, no restart |
| delete 1 GiB, write again | unreachable | both ok |

A separate limit remains: a multi-GB write burst into one node with a slow
bucket can fence the node before the disk fills. Its lease renewal waits
behind the uploads; on Dev this happened at 5.6 GiB on a 10 GB disk. The node
restarts, and the data is in the bucket. This patch does not change that.

## The patch (`0008-cell-directories.patch`, pt.8): per-object directories cannot fill the inode table

Each Durable Object's database lives in its own directory,
`<watch>/<cell>/ltx/e<epoch>/`. Before pt.8, nothing removed those directories:

- A pruned eviction snapshot left its three directories behind (`<cell>`, `ltx`, `e<epoch>`).
- Every reactivation works in a new `e<epoch>`, and the previous one stayed, empty.

So a node kept three inodes for every Durable Object it had ever held, plus
one for every wake. A 10 GiB cell has 655,360 inodes (read from the Dev cells'
ext4 superblocks), which is about 215,000 distinct objects. A Worker reaches
that with one object per user, room or session name. Anyone who can make the
Worker call `idFromName(<their input>)` can also do it on purpose. The byte
reserve (pt.7) does not see this: the disk still has free bytes.

What a full inode table does, measured with a fleet-mode node (local MinIO
bucket), its watch directory on an ext4 with 6,016 inodes, idle eviction 5 s
and a 1 MiB snapshot cache, creating 300 new one-key objects a round:

| | pt.7 | pt.8 |
| --- | --- | --- |
| inodes after each round's prune | +900 a round (3 per object), +1 per wake of a hot object | flat at 380 for 3,300 new objects |
| at 3,300 objects | 6,002 of 6,016 used, 5,900 of them empty directories | 380 used |
| new objects | 98% fail: `RestoreFailed` (ENOSPC), then `DurabilityUnproven` | all succeed |
| existing objects | WAL capture fails with ENOSPC; some writes fail | all succeed |
| restart | no help: the directories are still there | not needed |

The pt.8 node started on pt.7's exhausted filesystem (directories backdated
two hours). Its first prune removed 5,628 directories: inodes went from 6,008
to 380, and new, old and hot objects all wrote again.

The patch:

- **Eviction, the prune and reactivation** remove the epoch directory and its parents once they are empty. They use `rmdir` only, so a directory that still holds anything stays.
- **An activation** removes its cell's empty older epoch directories.
- **The prune's walk** removes empty epoch directories older than an hour. This heals a node an earlier release filled. The hour spares a directory an activation has just created and has not restored into yet.
- **The snapshot cache is bounded by count as well as bytes.** It keeps at most 16,384 snapshots. A one-key object leaves a 48 KiB snapshot, so the 2 GiB byte limit alone allowed about 44,000 of them, four inodes each.
- **`FileSystem::remove_empty_dir`** is the new call. Its default refuses, so other filesystem backends keep their directories, as before.

An activation that creates its directory while the cleanup runs is safe:
`create_dir_all` recreates a parent that disappeared under it, and the
cleanup stops at the first directory that still holds anything. Unit tests:
`replication::directory_tests` (5).

## The patch (`0009-cpu-limit.patch`, pt.9): a request stuck in a loop cannot wedge the node

celld has a CPU watchdog, but before pt.9 it ran only for a Dynamic Worker
whose `WorkerCode.limits` declared `cpuMs`. A deployed Worker and its Durable
Objects had no CPU limit. JavaScript runs on the host runtime's worker
threads (`CELLD_TOKIO_THREADS`, default one per CPU), so a request stuck in a
loop (a bug, or a regular expression a user's input sends into backtracking)
kept its thread after its client had gone.

Measured with a fleet-mode node pinned to 2 CPUs (a cell's shape), local
MinIO bucket, one forever-loop route:

| | pt.8 | pt.9 |
| --- | --- | --- |
| 1 looping request | stateless requests time out; Durable Objects still answer | stopped at 30.0 s with a 500, `cpu_limit_exceeded` logged |
| 2 looping requests | every request, Durable Object and operator `/state` call times out | both stopped at 30 s; the node answers again |
| after the clients leave | the loops keep both threads at 100% for good | |
| SIGTERM | ignored (30 s, then SIGKILL) | |
| node leases | keep renewing, so no peer takes the cells over | |
| `celld-boot` / host agent | celld never exits, so nothing restarts it | |

The patch:

- **Every isolate gets `CELLD_CPU_LIMIT_MS`** (default 30,000, Cloudflare's default for a Worker or Durable Object request; `0` turns it off) when nothing declared a limit. It is applied where each isolate's runtime state is built, so stateless requests, Durable Object events and Dynamic Workers without `cpuMs` are all covered. CPU time is thread CPU time: `await`ing a fetch or storage does not count.
- **`celld deploy` accepts the config's `limits.cpu_ms`** (1 to 300,000, as on Cloudflare). Other `limits` keys are refused, like any key celld does not understand. The node installs it on that deployment, so a Worker can ask for less or for up to five minutes.
- **A stopped invocation logs** `cpu_limit_exceeded` with its script and limit, so the owner reads why requests failed in the cell's logs.

On Dev, real 2 GiB cells, two looping requests and one looping Durable Object
at once, then `/ping` and another object probed every 5 s for 100 s:

| | pt.8 (1 run) | pt.9 (3 runs) |
| --- | --- | --- |
| `/ping` and the other object | every probe timed out, t=5 to 100 s, and after | answering again from t=20-25 s, every probe 200 to t=100 s |
| the loops | never ended; clients got the edge's 502 | stopped at ~31 s (`Worker exceeded CPU limit of 30000 ms`, or the edge's 502 when it came first) |
| `cpu_limit_exceeded` in the cell's log | — | 3 of 3 |
| platform state, restarts | running, 0 restarts: wedged for good | running, 0 restarts |

In the first pt.9 run the other object answered 500 for about 25 s after the
stop before returning to 200; the next two runs (one with that object
touched first, so it was resident) had none. Not explained yet.

A Durable Object stopped mid-request keeps its stored data (the counter test
read 3, then 4 after the stop). celld packs many Durable Objects into one V8
isolate (`max_cells` per isolate), so while one loops, the others in its
isolate wait too, for up to the limit. A Worker that needs a shorter bound
sets a lower `limits.cpu_ms`. Unit tests: `js::default_cpu_limit_tests` (7).

## The patch (`0010-loop-and-subrequest-limits.patch`, pt.10): a request cannot loop or fan out without bound

Before pt.10, a Worker that fetched its own URL, or two Workers that fetched
each other, made a chain nothing stopped. Every hop is a new request through
the host's shared edge, each waits on the next, and the CPU limit (pt.9)
never fires, because waiting costs no CPU. One invocation could also make any
number of subrequests. Cloudflare stops both: loops by a hop count in the
request, fan-out by a subrequest limit per invocation (10,000 by default on a
paid plan, `limits.subrequests` up to 10,000,000).

Measured on one fleet node pinned to 2 CPUs, local MinIO bucket, one probe
Worker (`/self/chain` fetches its own URL, `/do/chain` goes Worker → Durable
Object → `fetch(own URL)` → Worker …, both until the probe's own cap):

| | pt.9 | pt.10 |
| --- | --- | --- |
| `fetch(own URL)` chain | 200 hops: the probe's cap, nothing else stopped it | refused at 32 hops, `request_loop` logged |
| Worker → DO → `fetch` chain | 60 levels: the probe's cap | refused at 32 hops (16 levels: a DO call and a fetch each count) |
| self service binding chain | refused at 8 (upstream's recursion limit) | unchanged |
| 10,001 fetches from one request | all 10,001 ran | 10,000 ran, the last threw `Worker exceeded subrequest limit of 10000` |
| `limits.subrequests: 5` | `celld deploy` refused the key | deploys; 5 fetches ran, the 6th threw |

The patch:

- **Request loops.** Each invocation records how many `celld` entries the
  standard `CDN-Loop` header ([RFC 8586](https://www.rfc-editor.org/rfc/rfc8586))
  of the request that started it carried. Every `fetch`, service binding call,
  Durable Object request and Worker Loader call it makes carries one more.
  celld writes the entries after the Worker's own headers, so a Worker cannot
  reset the count, and other CDNs' entries are kept. A request that would
  pass `CELLD_MAX_LOOP_HOPS` (default 32; `0` turns it off) is refused with a
  thrown error, and the node logs `request_loop` with the script. A client
  that sends extra entries only shortens its own request's chain. The
  Platinum edge forwards `CDN-Loop` (only `x-pt-*` headers are stripped), so
  the count survives a hop through a public preview URL.
- **Subrequests.** An invocation whose Worker declares no limit gets
  `CELLD_SUBREQUEST_LIMIT` (default 10,000; `0` turns it off).
  `limits.subrequests` (1 to 10,000,000) replaces it per Worker. As before,
  only a declared limit counts each followed redirect (that needs a client of
  the invocation's own); the default keeps the shared client and its
  connection pool, whose policy follows at most 10 redirects per `fetch`.

What it does not stop: a Worker that fans out on purpose (each hop fetching
itself twice) still makes up to 2^32 requests before the hop limit refuses
one. That traffic is bounded per sandbox by the edge
(`apps/edge/src/transportAdmission.ts`: 256 open requests per sandbox), which
is the same bound as any sandbox flooding a preview URL. Unit tests:
`js::default_cpu_limit_tests` (12, five new).

On Dev, real 2 GiB cells, the probe deployed with `pt worker deploy`, every
hop through the cell's own public preview URL (CP, host edge, cell):

| | pt.9 | pt.10 / pt.11 |
| --- | --- | --- |
| `CDN-Loop` a client sent (2 entries) | arrives as 2: the edge forwards it | arrives as 2 |
| `fetch(own URL)` chain | 100 hops: the probe's cap | refused at 32 hops, 0.3 s |
| Worker → DO → `fetch` chain | 40 levels: the probe's cap | refused at 32 hops (16 levels) |
| `limits.subrequests: 5` | celld deploy refuses the key | 5 fetches ran, the 6th threw |
| 300 fetches of its own `/ping` | 300 ran | 300 ran |
| WebSocket chains (pt.11) | 100 hops: the probe's cap | 100 hops: the CP drops `CDN-Loop` on an upgrade until #3509 |
| platform state, restarts | running, 0 | running, 0 |

A preview token in the URL (`t=`) does not reach the cell (the edge strips
it), so a token-gated Worker that fetches its own URL gets the edge's 404
`token-required` unless it carries the token itself; the probe passes it in
`tok=`.

## The patch (`0011-websocket-hops.patch`, pt.11): a Worker cannot loop through WebSockets

pt.10 counted fetches, service binding calls, Durable Object requests and
Worker Loader calls, but not the two ways a Worker dials a WebSocket:
`fetch(url, { headers: { Upgrade: "websocket" } })` and `new WebSocket(url)`
(which sent no headers at all). A Worker that opened a WebSocket to its own
URL on every connection made a chain nothing stopped. The Platinum edge does
not count WebSocket upgrades against its per-sandbox request cap
(`transportAdmission.ts`), so nothing in front bounded it either.

Both now spend one subrequest and carry the invocation's hop count plus one in
`CDN-Loop`, refused past `CELLD_MAX_LOOP_HOPS` like a fetch. Same local node
and probe (`/ws/chain` dials its own URL on each connection and relays the
innermost hop's report back):

| | pt.10 | pt.11 |
| --- | --- | --- |
| `fetch()` upgrade chain | 200 hops: the probe's cap | refused at 32 hops |
| `new WebSocket()` chain | 200 hops: the probe's cap | refused at 32 hops |

What is still not counted: a Durable Object's hibernation events
(`webSocketMessage` and friends) start with a count of 0, so a loop built
from one WebSocket message per hop is not caught. It takes deliberate code:
the hop limit is for the accidental loop. A deliberate WebSocket flood is the
same as any sandbox opening WebSockets to a preview URL, and the edge caps
bytes per WebSocket connection (`wsProxy.ts`) but not the number of them.

## Rebasing onto a new upstream tag

1. In `build.sh`, set `TAG` to the new tag and `RUST` to that tag's `release.yml` `RUST_VERSION`.
2. Re-apply the patches onto the tag (`git am`). If 0001 no longer applies, re-check `handle_internal` for new operator routes and gate them too. If 0002 no longer applies, re-check every `v8::Isolate::new`, `bytes_value` caller and `ArrayBuffer::new` from Rust.
3. Run `build.sh`.
4. Publish `<tag>-pt.N` on `kortix-ai/celld` with the `.gz`.
5. Update the URL, `SHA` and the `--version` line in `pt-celld.spec.json`.
6. Run `infra/celld/test/boot_test.sh` and the live suites (`hosts/host-agent` `TestCellS3Live*`).
