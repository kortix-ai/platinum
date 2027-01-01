# pt-celld — a durable-cell sandbox

Runs [celld](https://github.com/denoland/celld) (self-hosted Cloudflare Durable Objects)
inside one Platinum microVM. The microVM is the **tenant** boundary; the V8 isolates
inside it are one tenant's own cells, which already trust each other. celld's docs are
explicit that it is *"not safe for hostile multi-tenant use"* — so **never put two orgs
on one celld node.**

**The isolation unit is the celld FLEET (one Worker), not the org.** celld's
`docs/security.md` says "one fleet runs one application" and that the fleet bucket is
the root of authority. So each of the two external boundaries celld depends on is
drawn per Worker:

| celld depends on | Platinum enforces it per Worker with |
| --- | --- |
| object-storage credentials control the fleet | the host gateway fences every key at `orgs/<org>/workers/<worker>/` (`cell_s3_gateway.go` `cellS3Prefix`); a sibling Worker's folder and the org root are refused. See [CREDENTIALS.md](CREDENTIALS.md). |
| a trusted private network protects the internal listener (`:8090`, mostly unauthenticated) | nftables peer pairs per (org, Worker) (`src/peerGroups.ts` `peerFleetKey`); every other guest-to-guest packet is dropped. See [PEERING.md](PEERING.md). |
| *(not covered by celld)* the node itself: a Worker's own `fetch` reaches the internal listener over loopback | the patched celld answers its operator routes only with the host's per-cell `CELLD_OPERATOR_TOKEN`, and an expose of `:8090/8091` is refused (`celld_internal_port`). See [fork/README.md](fork/README.md). |

Two Workers of the same org are therefore as isolated from each other as two orgs.

Runs **celld v0.6.3 + one security patch** ([fork/](fork/README.md): the operator API
answers only the host's per-cell token) — 0.6.3 since 2026-11-13: a rustls TLS fix, GHSA-2mjx-qc3c-rqvc, the
compromised eMudhra CAs distrusted, and a node that refuses to start a cell empty when
its `own.json` is lost; a rolling upgrade from v0.6.2 per its release notes). The
measurements below were taken on **v0.6.2**. Measured on dev's cloud-hypervisor hosts 2026-10-19 with
`verify/workers-parity` — one Worker exercising every binding and runtime API
celld ships (KV incl. >1 MiB values, R2 incl. multipart and ranges, D1, Durable
Objects incl. SQL, RPC, alarms, facets and hibernating WebSockets through the
edge, Queues with a dead-letter queue, Workflows, Dynamic Workers with Tail
Workers and CPU limits, service bindings, static assets, cron, outbound fetch
and raw TCP): **102 of 104** claims passed on hosts still running the old
gateway, and the two that did not were both R2 deletes, which need the gateway's
DeleteObjects support in this same change. Against the new gateway path
(locally, MinIO): **104 of 104**.

## Containers and the Sandbox SDK run in the cell

`pt-celld` ships a container engine (Debian's `docker.io`, plus the guest kernel
modules nested containers need) and `celld-boot.sh` starts it before celld, so a
Durable Object's `ctx.container`, `@cloudflare/containers` and the Cloudflare
Sandbox SDK work as upstream documents. Measured on a dev cell, 2026-10-19:

| | |
|---|---|
| Containers example, first request (image load + fence + start) | 6.4 s |
| …the same container, warm | 168 ms |
| Sandbox SDK: `exec`, `writeFile`/`readFile`, `startProcess` + `listProcesses`, a second sandbox | all pass; 25 s cold (225 MB image), 0.2–0.6 s warm |
| a container connecting to the host's S3 gateway, the node's `:8090`, the host | **refused** (celld's nftables fence) |
| a container connecting to the Internet | connects |

The engine shares the microVM's kernel, which is the tenant's own boundary —
the same trust as Docker in any Platinum sandbox — and celld's fence keeps
containers off 10/8 (the gateway, peers, the host). `CELLD_CONTAINERS=0` keeps
the engine off.

## Workers are Cloudflare Workers, deployed with stock celld

Since 0.4 celld serves KV, R2, Queues, Workflows, D1, the Cache API and
HTMLRewriter natively, and since 0.5–0.6 Containers, Dynamic Workers, Python
Workers and facets. The JS shim this directory used to carry for v0.3.0
(`bindings/`, `build.mjs`, `.platinum-build/`) is gone: a project deploys with
its own `wrangler.jsonc`, unmodified.

```bash
pt worker deploy ./my-worker            # runs `celld deploy` for you
# or, by hand, with any celld tooling:
eval "$(pt worker credentials my-worker --env)"   # exports CELLD_BUCKET and S3_ENDPOINT too
celld deploy ./my-worker
celld r2 list my-bucket
celld cell list
```

**The endpoint should not go through Cloudflare.** Cloudflare caps a request
body near 100 MB (a container image), and it gunzips an object stored with
`Content-Encoding: gzip` for celld, which never asks for gzip, and drops the
length. Caddy's default `reverse_proxy` transport does the same gunzip. So an
environment sets `PT_WORKER_STORAGE_URL` to a DNS-only hostname whose Caddy
site serves only `/v1/worker-storage`, with no `encode` and
`transport http { compression off }`, proxying to `PT_WORKER_STORAGE_PORT`:
a listener for worker storage alone, because the API listener refuses any body
over 128 MiB and `celld deploy` PUTs a container image whole. Dev runs
`https://worker-storage-dev.platinum.dev`, added 2026-10-20 in the
hand-managed `/etc/caddy/Caddyfile` (backup `Caddyfile.bak-pre-worker-storage-*`).
Measured there: a 150 MB put took 19 s, and a gzip object came back byte for
byte with its `contentEncoding`. Without it the endpoint is the API origin:
through Cloudflare the CP decodes such an object itself, so the length is exact
(`cf-ray` present, #1802), and marks answers `no-transform`.

Python Workers deploy the same way (`main: src/entry.py`, the `python_workers`
flag, packages vendored by `pywrangler sync`): `celld deploy` embeds Pyodide
0.28.3 in the bundle, so the guest needs nothing. Measured on a dev cell,
2026-10-19, with upstream's example: BeautifulSoup under Pyodide summarised a
page in 6.8 s cold (the interpreter's first boot) and the KV read back took
160 ms.

`pt worker credentials` mints a short-lived S3 credential for ONE worker's
folder (`orgs/<org>/workers/<name>/`); `/v1/worker-storage` is an S3 endpoint
fenced exactly like the host's cell gateway (`apps/api/src/workerStorage.ts`).
So everything `celld deploy` does — bundling, assets, queue consumer
attachments, crons, Python and Wasm modules, the compare-and-swap on the
pointer — happens exactly as on a self-hosted fleet. Running cells adopt the
new version within 30 s, without a restart.

**A Worker's values are `vars` in its wrangler config.** celld 0.5+ refuses to
start with any `CELLD_VAR_*` in its environment (the v0.3.0 per-node override),
so the API refuses them at create (`runtime_env_removed`) rather than letting a
cell crash-loop — for a template whose pinned celld is 0.5+ (read from its
build spec), so a cell still on a v0.3.0 template keeps reading them. There is
no per-cell value any more: a fleet runs one deployment. A value that differs
per cell belongs in a separate Worker — a folder per session, deployed with its
`vars` — or in the request.

## OFF BY DEFAULT

`flags.cell_runtime_enabled` defaults to **false**, and creating a
`runtime: 'cell'` sandbox is refused with `501 runtime_not_enabled` until an
operator turns it on for that environment. One org: `limits.org_overrides[org].cell`
(Admin → orgs · flags → workers) wins over the flag, in both directions.

The default is the decision, not an oversight. `cell` is `status: 'available'`
in the registry and every host with `PT_S3_*` advertises the `isolate` runner —
so without this flag, a deploy would make cells creatable the moment anyone
built a template named `pt-celld`. That is a gate by accident.

**This runtime has never run on a real Platinum host.** Everything below is
measured, but measured in containers, network namespaces and integration tests.
Turn the flag on per environment only after it has run on a host.

## A cell needs tier t1 or better

`pt-celld` ships `default_ram_mb: 4096`, and `overSpecCap()` in
`api/sandboxes.ts` checks the FINAL resolved spec — its own comment says it
"closes the 'omit the spec and inherit a big template default' path". The free
tier's per-sandbox ceiling is **2048 MB**.

So a free-tier org that creates a cell without naming resources inherits 4096,
exceeds the cap, and is refused. The refusal names `ram_mb` and a number. It
says nothing about tiers, nothing about the cell runtime, and nothing about the
template the value came from — the first person to hit it has no thread to pull,
which is why it is written down here.

| tier | max RAM/sandbox | can create a cell |
|---|---:|---|
| free | 2048 | **no** |
| t1 | 4096 | yes (exactly — the check refuses on `>`) |
| t2+ | 16384+ | yes |

**The 4 GB is not padding.** celld caps residency off the fd limit,
`celld-boot.sh` sets `nofile 8192` (~1024 cells), and 4096/1024 is ~4 MB per
cell. Measured at idle on dev a node is ~30 MB RSS, so the default is headroom
for a LOADED node rather than waste. It is the right number; it simply sits
above the free ceiling.

A free-tier org CAN still run one by naming `ram_mb` explicitly at or under
2048 — at the cost of proportionally fewer resident cells. Nothing enforces a
floor, so that is a real option rather than a workaround.

`cellStorage.test.ts` pins the relationship, not the numbers in isolation: move
the template default or the tier table and the test names the tier a cell now
needs.

## Turning it on for an environment

The two things this runtime still needs — a real celld through the real gateway
ON A HOST, and the control plane seeding peer groups for a running cell pair —
both need it deployed somewhere. Nothing here is hand-SSH work; the designed
path is safe and health-gated, and the order matters.

**Which host.** Ask the control plane, do not infer it from a provider console:

```
curl -sH "Authorization: Bearer $ADMIN_TOKEN" \
     https://api-dev.platinum.dev/internal/admin/hosts.json
```

That is the only authority on which hosts an environment owns. Guessing from
IP adjacency picks the wrong machine — the addresses next to a dev host in the
provider's range belong to other environments, or to other accounts entirely.

**1. Apply the index first.** `migrations/2026-08-29-cell-peer-group-index.sql`,
by psql, outside any transaction, AFTER `db:migrate`. Without it the peer read
still returns correct rows, just slowly (2855 buffers / 8.4 ms per 10 s beat,
fleet-wide). It is `CONCURRENTLY`, so it does not block writers, but check for
an INVALID index afterwards — the file says how.

**2. Deploy the control plane.** It auto-deploys blue-green with instant
rollback. After it, `/v1/runtimes` lists `cell` as `available` — and creating
one is still refused `501 runtime_not_enabled`, because the flag is off. That
refusal is the safety property that makes this order work.

**3. Roll the hosts.** `deploy-hosts.yml`, Development only. It restarts the
host-agent unit, which is why it is deliberate rather than automatic — but
`deploy-hosts.sh` health-gates every host: the unit must come active, the
cloud-hypervisor count must not collapse, and the agent must RE-ADOPT its VMs,
or the whole fleet roll aborts. Host keys are pinned by `ssh-keyscan` at roll
time, so a host is rollable the moment it registers and there is nothing to
maintain per host.

After the roll, the host advertises `runnerKinds: ["microvm","isolate"]` on its
next heartbeat, because it already has `PT_S3_*` for CAS and
`advertisedRunnerKinds()` keys off exactly that. Confirm it in `hosts.json`
before going further; a host that does not advertise `isolate` will never be
given a cell, and `DEFAULT_RUNNER_KINDS` is `['microvm']` so an un-rolled host
correctly refuses.

**4. Only now flip `flags.cell_runtime_enabled`,** for that environment alone, or
enable one org with its `cell` override.

**5. Verify, in this order.** Create one cell and check the agent logged
`[cell-s3] gateway listening`; then create a SECOND cell in the same org on the
same host and confirm the heartbeat response carries a `peerGroups` entry naming
both. That second step is the whole of the control-plane half — the datapath
half is already proven on a real kernel in `cell_peering_live_test.go`.

**Rolling back** is the flag, not a deploy: turning it off refuses new cells
immediately and leaves existing ones running. A CP rollback is blue-green and
instant. A host rollback is another roll.

**One thing to know before step 4.** Every host with `PT_S3_*` advertises
`isolate` after the roll, and every Platinum host has those for CAS. So the
flag is the ONLY thing standing between a deployed binary and a creatable cell,
in every environment the binary reaches. That is why it is per-environment and
why it defaults to false.

## Use it


```bash
pt worker deploy ./my-worker
pt sandbox create -t pt-celld --runtime cell --worker my-worker
pt sandbox expose <id> 8080
```

**No credentials in the request.** The host mints this sandbox its own S3
identity at spawn and points `CELLD_ENDPOINT` at the on-host gateway, which
holds the provider key and applies the org's prefix to every request. See
[CREDENTIALS.md](CREDENTIALS.md) — passing raw `AWS_*` in `envVars` hands the
sandbox the whole bucket, which is what that gateway exists to stop.

Deploy before (or after) creating the cell: a node with no deployment logs
`read s3://.../deploy/current.json: no such key` and serves once one lands.
The gateway roots the cell at its worker's folder; the guest addresses its
namespace from the root and never learns that a prefix exists.

Re-run the whole claim set on an environment with
`verify/workers-parity/live.sh` (deploy, cell, every claim through the edge,
stop/start, durability across the cold boot).

`verify/workers-parity/dist.sh` covers where a Worker's objects live. On Dev
on 2026-10-23, it ran with three cells, idle eviction at 30 s, and 300 objects
created through one cell:

- The objects started 301/0/0 and spread to 178/64/92 in 63 s.
- A fourth cell took its share in 21 s (83/64/76/80).
- The cell holding the most was killed. Every object answered again with its
  state within 9.1 s of the kill command returning.
- Afterwards, all 300 objects read correctly through every surviving cell.

Durable writes measured from the host took 27 ms (p50) on one cell, where the
bucket confirms them, and 28 ms (p50, 84 ms p99) on four cells, where a
follower does. The floor is the follower's fsync inside the guest: celld's
`log_append_serve` line shows `entry_fsync_us` at a 12 ms median.

See [RUNBOOK.md](RUNBOOK.md) for the failure modes and what each one looks like
from the outside.

## A cell cannot be forked or cloned

Both routes copy a running sandbox into a NEW one. For a microVM that is the
product; for a cell it produces a second celld node carrying the parent's
identity and pointed at the parent's bucket prefix — **two nodes owning one
cell**, which is the exact condition celld's startup probe exists to refuse and
names in its own words.

The child would also boot holding the parent's storage credential, baked into
the snapshot's environment and bound to the parent's guest address, so the
gateway would refuse it and the visible symptom would be a permissions error
rather than the ownership split underneath.

`/fork`, `/clone` and `/restore` are refused for a cell.
`/restore-from-backup` is NOT: a backup restores IN PLACE, same sandbox id, so
there is no second node — for a cell it is pointless rather than dangerous,
because celld's state lives in the bucket and the restored rootfs reads current
state anyway.

## Billing

A cell is charged **exactly like a microVM** — cpu, ram and storage, metered off
the sandbox row — because `src/billing.ts` is runtime-blind.

That is the wrong model for this runtime and the registry now says so rather
than pretending otherwise. A hibernated cell costs no CPU and no RAM (1.25 MiB
resident, 0 KiB host disk), so per-request is the only unit that charges for what
a cell actually does. Building it means counting at the gateway, reporting on the
heartbeat and metering in the control plane, and **none of that exists**.

The registry entry previously claimed `billed: ['cpu','ram','requests']`, which
was wrong twice: nothing counts a request, and storage IS charged. It now
describes what the platform does.

## Measured behaviour

| | |
|---|---|
| session write (durable, fleet-acked) | 5.96 ms p50 |
| history read, warm | 2.81 ms p50 |
| hibernate → wake | 69.8 ms p50 |
| read throughput, warm cells | ~1,500 req/s, flat to conc=128 |
| failover after killing the owner | 11.8 s |
| resident cell cost | ~1.25 MiB RAM, **0 KiB host disk** |

> **Durability.** `CELLD_NODES=2` on *guest loopback* shares one failure domain:
> `SIGKILL` to both lost **37.2% of acknowledged writes** (1,070 of 2,874).
> Peering **across the boundary** is the fix, and it is proven end to end —
> **200 of 200 acknowledged writes survived** a `SIGKILL` of the node that acked
> them, with the peer elements installed by the agent's own reconcile path from
> the control plane's own wire shape. `CELLD_NODES` now defaults to **1**: the
> durable arrangement is a SECOND SANDBOX in the same org, which the CP pairs
> automatically.
>
> **The limit, in the same breath:** peering is same-host by construction, so
> losing the HOST loses **1.5–16% of acknowledged writes** (five measurements).
> A cell survives losing a microVM; it does not survive losing the box. See
> [PEERING.md](PEERING.md).

Cell state lives in the node's tmpfs plus the bucket, so cells cost RAM while resident
and nothing durable on host NVMe. That is the opposite of a stopped microVM, which holds
its stop-snap on disk until it is archived.

## Why each line of celld-boot.sh exists

Every one of these was a real failure during the spike.

1. **eth0 comes up DOWN.** `pt-base` guests get an interface and a CP-assigned
   `10.42.x.y`, but nothing configures it — the guest sees only `lo`. The MAC encodes the
   address (`02:42:00:00:HH:LL`), so the script derives it rather than guessing.
2. **No `curl` in slim images.** Install scripts that pipe curl fail silently.
3. **The release asset is a bare `.gz`, not a tarball.** `tar -xzf` fails; use `gunzip`.
4. **celld is glibc-linked, not static.** The base image must be Debian/Ubuntu — Alpine
   will not run it.
5. **Backgrounded processes are reaped** when an exec session ends. Use `setsid` and
   detach stdin, or run celld from the entrypoint as this template does.
6. **`CELLD_NODE` must be distinct per co-located node.** Without it two nodes collide,
   one evicts the other as a *"gray follower"*, fleet acks silently degrade to bucket
   acks, and every durable write goes from **~4 ms to ~165 ms** with only a `WARN` in the
   log. This is the single most expensive mistake available here.
7. **The fd limit caps residency.** celld reads `ulimit -n` at startup: 4096 fds means it
   refuses to hold more than ~512 cells. `CELLD_NOFILE` raises it.
8. **One working directory per node, stable across restarts** (`CELLD_WATCH`). celld's
   default is `$TMPDIR/celld-<pid>`, so every supervisor restart orphaned the last one's
   SQLite cache and follower fragments, which upstream says to keep.
9. **A restart waits out a whole lease.** The first wait is `CELLD_TTL_MS` (10 s) plus a
   second, doubling to four leases: upstream's supervisor contract, because a node
   restarted inside its predecessor's lease races that lease's authority.
10. **A host stop is not a crash.** The host runs `celld-stop` in the guest first:
    `handoff` (SIGTERM — prove writes, final snapshot, release ownership to a peer) for a
    paired cell, `preserve` (`POST /shutdown?handoff=preserve`, keep ownership for the
    same node's restart) for a cell alone. Measured: handoff with no peer sits out its
    no-progress window, 15 s on every stop; preserve exits in 0.24 s and the restart
    serves in 1.7 s with every acknowledged write present. The stop marker it drops keeps
    the supervisor from restarting the node mid-stop.
11. **Hosts older than this template inject six `CELLD_VAR_PT_S3_*`** (the retired R2 shim's
    credential) and celld 0.5+ refuses to start with any `CELLD_VAR_*`; the script drops
    exactly those six, and leaves a user's own to fail loudly.

## The celld version is pinned, and that is load-bearing

`pt-celld.spec.json` installs **celld v0.6.3 plus Platinum's eleven patches**
(the operator token, the memory limits that keep one request from
OOM-killing the node, the disk reserve that keeps a full disk from taking
it down, the cleanup that keeps per-object directories from filling the
inode table, the CPU limit that keeps a request stuck in a loop from
wedging the node, and the hop and subrequest limits that keep a request
from looping through Workers, by fetch or WebSocket, or fanning out without
bound). That is release `v0.6.3-pt.11` of
[`kortix-ai/celld`](https://github.com/kortix-ai/celld), built by
[`fork/build.sh`](fork/README.md) from upstream v0.6.3,
[`fork/0001-operator-token.patch`](fork/0001-operator-token.patch),
[`fork/0002-memory-limits.patch`](fork/0002-memory-limits.patch),
[`fork/0003-memory-floor.patch`](fork/0003-memory-floor.patch),
[`fork/0004-guard-headroom.patch`](fork/0004-guard-headroom.patch),
[`fork/0005-memory-returns.patch`](fork/0005-memory-returns.patch),
[`fork/0006-memory-stall.patch`](fork/0006-memory-stall.patch),
[`fork/0007-disk-reserve.patch`](fork/0007-disk-reserve.patch),
[`fork/0008-cell-directories.patch`](fork/0008-cell-directories.patch),
[`fork/0009-cpu-limit.patch`](fork/0009-cpu-limit.patch),
[`fork/0010-loop-and-subrequest-limits.patch`](fork/0010-loop-and-subrequest-limits.patch) and
[`fork/0011-websocket-hops.patch`](fork/0011-websocket-hops.patch).
The build verifies it by sha256 of the extracted binary (`2d9579cb…`; the
`.gz` matches the release asset digest `sha256:5ab87cf9…`) and asserts it again from the
binary's own `--version`. Why a fork at all: [fork/README.md](fork/README.md). All three fail
the BUILD rather than surfacing later. `test/boot_test.sh` fails if the pin,
the checksum or the assertion is removed.

celld is **pre-1.0**, and 0.3 → 0.6 broke three things this integration
depended on, none of which a version bump alone would have surfaced:

- **`CELLD_VAR_*` stops the node.** Any variable with that prefix (and a list
  of removed names: `CELLD_OUTPUT_GATE`, `CELLD_STORAGE_PROBE`, …) makes celld
  exit at startup, `--version` included. The host injected six for the R2 shim
  and users set their own; see `cellStorage.ts` `CELLD_REMOVED_ENV_KEYS`.
- **R2 `delete()` is S3 DeleteObjects**, as are KV blob sweeps, facet deletes
  and LTX/node-log GC. The host gateway refused `POST ?delete` outright; it now
  scopes every `<Key>` in the body with the path fence's own rules.
- **A ranged GET is a startup gate** (celld's storage probe requires 206 +
  `Content-Range`). The gateway forwards Range unchanged, so this held — but it
  is a boot gate now, not a feature.

Also changed, and handled: the public health path is
`/.well-known/celld/health`; a deployment is adopted in place (no restart);
SIGTERM is a real handoff; restarts must wait a lease.

**Upgrading a worker from v0.3.0 is stop-all, per worker folder.** The peer
protocol went 2 → 5 and v0.6.2 refuses to start while any node lease in the
prefix is live, so no v0.3.0 and v0.6.2 node may share a `workers/<name>`
folder. Stop every cell of the worker, wait > 10 s (leases lapse), recreate
them on the new template. The data needs no migration: v0.6.2 reads v0.3.0's
LTX, ownership and deploy records, and migrates the alarm index once at first
start. See RUNBOOK.md.

## Host-loss recovery for a cell is a fresh boot, not a restore

`restorePhantomReaped` walks a reaped sandbox back by restoring its BACKUP
IMAGE, and requires `backup_s3_key IS NOT NULL`. A cell never has one — the
backup sweep is restricted to runtimes that declare `snapshot` — so for a while
a cell whose host died was simply never a candidate, and stayed down until
someone recreated it by hand.

Restoring an image would have been the wrong repair regardless. A cell's rootfs
is a cache; everything that matters is already replicated to `orgs/<org>/`. The
right recovery is to boot the template again on another host and let celld read
its own state back out of the bucket.

`recreateHostManagedReaped` does exactly that, for every runtime where
`storageIsHostManaged` — the same predicate, so a runtime cannot be in one set
and not the other by an editing slip.

It is a SEPARATE function rather than a branch inside `restorePhantomReaped`,
deliberately. That one carries the Shared Volume manifest machinery — admission,
supersession, manifest equality — which exists to keep a restored image
consistent with the volumes it was captured against. None of it applies to a
runtime that declares `volumes: false` and restores no image, and threading a
second mode through it is how the microVM path picks up a bug it never asked
for.

Every fence is kept: the same recoverable marks, the same reap window, the same
once-per-reap `autoRestoredAt` fence (a later reap re-arms it), the same region
scope, and the runner-kind gate on re-placement so a cell cannot land on a host
with no isolate runner.

**What this does NOT restore** is the unreplicated tail — the 1.5–16% RPO
measured for host loss. The sandbox comes back and reads what reached the
bucket; writes that were fleet-acked but not yet in object storage are gone,
exactly as before.

## The durable-object harness — all four proven on dev

`test/harness-durable-object.sh` drives the shape a real consumer needs, which
is not what the rest of this directory tests. Everything else exercises celld's
STORAGE and PEERING. The consumer is a pi-worker session
(`kortix-ai/suna@pi-worker`, `apps/kortix-worker`): a durable transcript per
session, resumable, served over HTTP, with no filesystem of its own. That is a
Durable Object, which is what a cell is.

Run against Development 2026-08-30, real cells on `em-hungry-lewin` (renamed `platinum-dev-h1` on 2026-11-03):

| | | result |
|---|---|---|
| a | inbound HTTP reaches the cell | **200 `{"n":0}`** |
| b | DO state survives ACROSS REQUESTS | **0 → 3, and 3 → 6, 6 → 9** |
| c | DO state survives STOP then START | **n=9 preserved** (`stoppedAt 17:41:30`, `startedAt 17:42:02`) |
| d | the cell can call OUT | **`{"ok":true,"status":200,"ms":49}`** to example.com, 114 ms to api-dev |

### What changed since this was measured

(c) was measured when a stop was a memory snapshot, so it proved the product
property (a resumed session keeps its data) without proving that state came
back from object storage. A cell's stop is now **disk-only** (`pause.go`): every
start is a cold boot that reads the cell back from the bucket, and
`verify/workers-parity/live.sh` checks exactly that — a marker written to KV,
R2, D1 and a Durable Object before the stop, read after the start.

And a redeploy now reaches running cells: celld 0.6 polls the pointer and
adopts a new version in place within 30 s (requests in flight finish on the
old one). On v0.3.0 it did not, and a session kept serving the bundle it booted
with.

### Reaching a cell from outside on dev

Caddy on the dev CP has **no vhost for the sandbox domain at all** — no
certificate AND no route to `sandboxProxy`. Two measurements settle it, and the
second is the one that distinguishes a TLS problem from a missing vhost:

```
SNI api-dev.platinum.dev        -> subject=CN=api-dev.platinum.dev (valid LE)
SNI probe.sbx-dev.platinum.dev  -> tlsv1 alert internal error, no peer certificate

Host: api-dev.platinum.dev             -> 200, 47 bytes, answered by the CP
Host: <port>-<id>.eu-west.sbx-dev...   -> 200, `server: Caddy`, EMPTY body
```

The probe hostname is not a sandbox, which rules out anything cell-specific.
And borrowing the API's certificate — SNI and Host are independent — reaches
the listener despite the missing cert: `server: Caddy` on an empty 200 is
Caddy's default for an unknown vhost, so the request never reaches the control
plane and `sandboxProxy` never runs. Not issuance, and not routing inside the
CP (`matchSandboxHost()` even tolerates the extra region label). There is
simply no vhost, and the fix is the front end `sandboxProxy.ts` documents:
"client → Caddy (:443, `*.sbx.<dom>`) → Bun CP".

The harness therefore talks to the **host
edge-proxy directly** on `:80`, carrying the CP-signed route hint
(`x-pt-route` + `x-pt-route-sig`, HMAC-SHA256 over the base64 payload with
`EDGE_HINT_SECRET`) that `sandboxProxy.ts` would normally attach. That is the
same contract the CP uses; only the front door differs.

Fixing the Caddy vhost would let the harness use the public URL unchanged.

## Known ceilings

- ~~**No cross-VM fleets.**~~ **Solved.** `internal/l2iso` now carries a peer
  allowlist the control plane fills from `src/peerGroups.ts` (same org, same Worker,
  both `runtime='cell'`, both running, same host). Proven at 1,051 writes/s with zero
  ack-tier degradation and zero loss across an owner kill.
- **Guest egress concurrency.** ~300 cells uploading LTX segments at once exhausted the
  guest's egress path (`Generic S3 error … retry_timeout:30s`). One connection is fast
  (0.57 ms TCP); concurrency is the limit. It is the host's uplink, not the gateway
  (2026-10-20, dev, 48 x 5 MiB to Scaleway): from the host 52-62 MiB/s direct and
  56-58 MiB/s through the gateway; from a Worker's `R2.put` in a cell 60-100 MiB/s, the
  slowest part 4 s at 64 in flight. A 5 MiB part reaches celld's 30 s deadline only with
  ~300 in flight (`TestCellS3LiveThroughputOverhead`, run on a host).
- ~~**Code rollout needs a restart.**~~ **Gone with celld 0.6:** a node adopts a new
  `deploy/current.json` within `CELLD_DEPLOY_POLL_S` (30 s), in place.
- **No per-cell values.** A fleet runs one deployment, so `vars` are per Worker. A
  value that differs per cell — a session id, a token — needs its own Worker, or the
  request.
- **Container images ride the deploy, whole.** `celld deploy` uploads each image as one
  `deploy/images/<key>.tar` PUT. Cloudflare refuses a request body over ~100 MB (api-dev,
  2026-10-19: 120 MB → 413, 90 MB passes), and the API listener one over 128 MiB, so an
  image deploys only through `PT_WORKER_STORAGE_URL` and its own listener
  (`PT_WORKER_STORAGE_PORT`, up to 5 GiB). Through them on dev (2026-10-21) the Sandbox
  SDK example's image (`cloudflare/sandbox:0.12.9`, a 593 MB tar) uploaded in 18 s with the
  CP's memory flat. A cell's first `exec` took 28 s, loading the image and starting the
  container, then 0.3 s; files, a background server and a second sandbox all worked.
  An environment without the two still fails above ~100 MB at the upload.
- **Reads through the endpoint carry their length.** celld's S3 client refuses a GET
  with no `Content-Length`, and Bun sends a streamed body chunked whatever header is set.
  So the endpoint reads a body of up to 64 MiB whole (every `celld deploy` reads the
  previous manifest back) and a larger one into the `PUT /files` spool on the CP's disk
  (`PT_FILE_UPLOAD_SPOOL_DIR`, at most `PT_FILE_UPLOAD_SPOOL_BYTES`, 4 GiB, at once), and
  sends it from there with its length; a full spool answers `SlowDown`, which celld
  retries. Only an object larger than the whole spool streams without a length: read it
  in ranges, each sized by its range.

## The application-side trap

A Durable Object holds its input gate across **storage** operations only. A handler that
does `read → await fetch(model) → write` releases the gate mid-transaction and concurrent
requests interleave. Measured: 30 concurrent read-modify-writes on one cell produced a
final count of **1**, not 30, with no error anywhere.

Wrap the read-write pair:

```js
await this.state.blockConcurrencyWhile(async () => {
  const history = await this.state.storage.get("history");
  const reply = await callModel(history);          // safe inside the guard
  await this.state.storage.put("history", [...history, reply]);
});
```

That restores 30/30. This is documented Cloudflare behaviour, not a celld defect — but it
is exactly the shape of an agent turn, so it will bite.
