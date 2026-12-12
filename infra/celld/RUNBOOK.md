# Operating cell runners

Every entry here is a failure that was actually produced and watched, not one
imagined while writing the code. The symptom column is what an operator sees
first, which is rarely the same as the cause.

**The runtime is OFF by default** (`flags.cell_runtime_enabled`). A create with
`runtime: 'cell'` is refused `501 runtime_not_enabled` until it is turned on for
an environment, or for one org by its `cell` override (`limits.org_overrides`). Nothing below applies to a fleet that has not done that.

---

## Writes went from ~4 ms to ~90 ms and nothing is broken

Look for this in the node's log:

```
WARN celld::node_log: log ensemble degraded; acks ride the bucket
     epoch=1 why="gray follower <node> evicted"
```

The fleet ack tier has collapsed to bucket acks. Every durable write now pays
the provider's fixed commit cost instead of a peer's fsync. **The cell keeps
working.** Nothing 500s, nothing pages, and read latency is unchanged — which is
why this is the failure most likely to run for weeks unnoticed.

`gray follower evicted` has exactly one meaning: **an ensemble member's
advertised address could not be reached.** Three causes produce it identically:

| cause | check |
|---|---|
| the peer allowlist has no entry for the pair | `nft list set bridge pt_l2_v1 peer_pairs` |
| the node advertises loopback | `grep advertise /var/log/celld-boot.log` — must be the guest IP, not `127.0.0.1` |
| the prefix holds a DEAD node's address | `aws s3 ls s3://<bucket>/orgs/<org>/nodes/` — stale entries from a failed formation |

For the first: the control plane only pairs sandboxes that are same-org, both
`runtime='cell'`, both `running`, **and on the same host**. If one moved hosts,
the pair is gone by design and cannot be restored by peering.

> `fleet acks enabled` in the log does NOT mean the peer is reachable.
> Membership comes from the bucket, and a node names its peers before speaking
> to any of them. Only the absence of `acks ride the bucket`, seconds later,
> tells you peering is working.

---

## A cell cannot reach storage at all

Symptom: the guest logs `Generic S3 error`, or `bucket unavailable or
inaccessible`. Look at the HOST log, not the guest's — the guest is told nothing
useful on purpose:

```
[cell-s3] WARN upstream PUT /<bucket>/orgs/<org>/... failed for sandbox <id>: <cause>
[cell-s3] refused GET <key> for sandbox <id>: <cause>
```

The first is the gateway failing to reach the provider — DNS, IPv6 with no
route, credentials, the provider itself. The second is the gateway refusing:
the prefix fence, an unknown key, or a source address that is not the one the
control plane assigned that sandbox.

If there is **no `[cell-s3]` line at all**, the gateway never started. It refuses
to start without complete `PT_S3_*`, and a host without them does not advertise
the `isolate` runner, so it should not have been given a cell in the first place.

---

## Every cell on a host started returning AccessDenied after a deploy

This was a real bug, fixed on 2026-08-28. Credentials are now DERIVED from a
per-host secret plus the sandbox id, and `recoverCellS3Identities()` re-registers
running cells at boot, so a restart is transparent.

If it happens again, check in this order:

1. `/var/platinum/cell-s3-host-secret` — if it is missing or was replaced, every
   credential on the host changes and every running cell breaks. It is written
   once, atomically, `0600`. **Back it up with the host, and never copy it
   between hosts**: two hosts sharing it means one host's secret mints the
   other's credentials.
2. `<data root>/cell-fleet/<id>` — the marker recovery reads: JSON naming the
   cell's org AND Worker. Root-only (`0700` directory, `0600` file) and outside
   the jail on purpose: the per-VM uid allocator chowns the whole jail to that
   VM's cloud-hypervisor uid, so a marker in the jail could be rewritten by a
   guest that escaped into its VMM, and recovery would re-mint its credential in
   whatever org the file named. No marker means the agent does not know that
   sandbox is a cell and will not restore it.
3. `[cell-s3] restored N cell credential(s) after restart` in the agent log at
   boot. Absent with cells running is the bug.
4. `[cell-s3] ERROR <id> was spawned before the fleet fence` — a cell an older
   agent started, which recorded only its org, in `<jail>/cell-org`. It is
   deliberately NOT restored: its Worker was never written down, and its org
   came from a file the VM could rewrite. Its storage stays closed (it serves
   from memory and stops replicating) until it is stopped and started, which
   re-mints from the sandbox row. Expected exactly once per such cell, on the
   first roll of the fleet-fence agent.

---

## A cell's storage reaches exactly one Worker

The gateway fences every key at `orgs/<org>/workers/<worker>/` — the fleet's
folder — not at the org. celld's own model is that the fleet bucket is the root
of authority (deployments, cell state, ownership leases, the shared
`fleet/peer-auth.json`), and "a holder of the bucket credentials controls the
fleet" (`docs/security.md` at v0.6.2). An org-wide fence handed every cell the
credential to every sibling Worker in its org.

- A key outside the folder (`deploy/current.json` at the org root,
  `workers/<sibling>/…`) answers `AccessDenied` and never reaches the provider.
  The agent log names it: `[cell-s3] refused GET … key is outside the cell's
  fleet org_…/workers/<name>`.
- A LIST whose prefix is an ancestor of the folder (`""`, `workers/`, or a
  partial segment such as `workers/pi` for `pi-agent`) is answered from the
  folder alone. A prefix that diverges from it is refused.
- A cell with no Worker is refused at spawn and at start (`no worker on the
  payload`). The control plane has refused to create one since 2026-09-05; on
  2026-11-13 neither prod nor Dev had one.

---

## Losing a host

**Up to ~16% of acknowledged writes are lost.** Measured, 5 runs of 200
fleet-acked writes with both nodes killed: 1.5%, 3.0%, 15.0%, 16.0%, 16.0%.

This is not a bug and there is no setting that improves it. Peering is same-host
by construction — a bridge spans one machine — so both members die together and
what survives is whatever reached the bucket. A fleet ack means a PEER has the
write, not the provider.

Losing one microVM of a pair loses nothing (200/200). Losing the box does not
have that property. If a workload cannot accept it, it should not be on a cell
until peers can span hosts.

---

## Never reuse a bucket prefix after a failed formation

A prefix keeps `nodes/` records of node ids and their advertised addresses. A
node that died without cleaning up leaves an address nobody can reach, and the
next formation on that prefix degrades on it — the `gray follower` line above.

Each org gets its own prefix, applied by the gateway from the sandbox row, so
this only arises within one org. After a failed formation, clear that prefix's
`log/` and `nodes/` records rather than restarting into them.

---

## Knobs a tenant can set, and what each one costs

`envVars` on a cell is filtered (`src/cellStorage.ts`). Three groups are
REFUSED with `400 runtime_manages_storage`:

| group | why |
|---|---|
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | a credential that is not the minted one |
| `S3_ENDPOINT`, `AWS_ENDPOINT_URL*`, `AWS_PROFILE`, `AWS_*_FILE`, `AWS_REGION`, `CELLD_BUCKET`, `CELLD_ENDPOINT`, `CELLD_REGION` | moves the endpoint, so the request never reaches the gateway that scopes it |
| `CELLD_STORAGE_PROBE` | switches off the conditional-write check; celld's own refusal says the stake is "two nodes can own one cell" |

The third is the one to understand. It is not there because it weakens
durability — it is there because it can produce **two writers on one SQLite
database**, which is corruption rather than loss.

These are NOT refused, and each is a real trade a tenant may want:

| knob | effect |
|---|---|
| `CELLD_OUTPUT_GATE=0` | removes the durability wait from writes. Faster; an acknowledged write may not be anywhere yet |
| `CELLD_DURABILITY=bucket` | acks wait for the bucket instead of a peer. ~90 ms per write instead of ~4 ms, and no dependence on peering |
| `CELLD_NODES=2` | a second node in the SAME guest. Faster than one node, and **37.2% of acknowledged writes were lost** when both died together — see PEERING.md |

A support question that starts "writes are slow" or "we lost writes" should check
these before anything else: the platform's measured numbers assume none of them
are set.

## `SlowDown` / 503 from the gateway

```
[cell-s3] admission refused for sandbox <id> (sandbox limit reached)
[cell-s3] admission refused for sandbox <id> (host limit reached)
```

One gateway serves every cell on the host, and the guests behind it belong to
different orgs. Two ceilings bound that: **128 concurrent requests per sandbox**
and **256 per host**. Over either, the gateway answers `503 SlowDown` with
`Retry-After: 1`, which celld's S3 client already retries with backoff.

Those numbers come from a measurement, and the first attempt got them wrong. A
burst of 64 writers across 40 cells on ONE node peaks at ~38–46 concurrent
storage requests — a cell runner hosts many cells, and every cold activation is
a bucket read on top of every write's segment upload:

| per-sandbox cap | peak reached | writes ok | failed |
|---:|---:|---:|---:|
| 16 | 16 (pinned) | 466 | **46** |
| effectively none | 46 | 501 | 11 |
| **128** | 38 | **512** | **0** |

A cap a legitimate burst can reach is worse than no cap: it turns a load problem
into 503s the tenant did nothing to earn. If these refusals start appearing for
a workload that is not obviously pathological, re-run that measurement before
assuming the tenant is at fault.

`sandbox limit reached` is one cell misbehaving — a hot loop, or an application
issuing storage calls per request. It affects only that cell.

`host limit reached` is the one to act on: the host is saturated and OTHER orgs'
cells are being refused too. Check whether one sandbox is close to its own cap
while the rest are idle, which points at a single cause.

503 is deliberate rather than 429: the HOST is full, possibly because of someone
else, and that is not a statement about the caller's rate.

## A cell that must move hosts should be RECREATED, not migrated

Storage credentials are derived per HOST, so the one baked into a stop-snap
belongs to the host that took it. Resumed anywhere else it resolves to nothing
and the gateway answers 403 to every storage request.

`sandbox.start` now carries `runtime` and `orgId`, so a **cold-boot** resume —
which re-clones the overlay and rewrites `/etc/pt-env` — comes up with the new
host's credential and works. A **memory-snapshot** resume cannot be helped that
way: the process is already running with the old environment.

So a cell whose host is gone is best replaced rather than moved. Nothing is lost
by doing so — celld's state lives in the bucket, and a new node on the same org
prefix picks it up. That is also the only recovery for host loss, which costs
1.5–16% of acknowledged writes (see PEERING.md).

If a cell comes back after a move and every storage call 403s, this is why.
Check `[cell-s3] refused ... for sandbox <id>` on the new host.

## Rolling the host-agent back

Safe, and specifically so. An agent that predates the cell runtime does not send
`runnerKinds`, and the control plane **removes** the key rather than keeping the
last value — so the scheduler stops offering that host cells within one beat.
The alternative would be a host still advertising `isolate` while running an
agent that ignores `runtime` and `orgId`, mints no credential and starts no
gateway: cells placed there would boot with no storage configuration at all.

Cells already running on that host keep their credentials only while the NEW
agent runs. A rollback takes the gateway with it, and those cells lose storage
until the agent is rolled forward. Roll back the CP, the agent, or both — but a
cell sandbox on a rolled-back host is not serving.

## What to watch

One alert exists, and it covers the failure that is otherwise invisible.

**`cell <id> has no peer on host <h> — durable writes are on BUCKET acks`**
(`apps/api/src/cellPairingWatch.ts`, warning, once per (host, org) per hour).

That is the quiet one, made loud. A cell with no reachable peer serves requests
normally, passes its health check — invm-agent answers the vsock ping whatever
celld is doing — and reports `running`. The only thing that changed is a
durability property: ~4 ms fleet acks that survive losing a microVM become
~90 ms bucket acks that survive only the bucket.

The control plane cannot see the ack tier. It CAN see the condition that forces
it: an org with exactly ONE running cell on a host has nothing to pair with.
`buildPeerGroups` already computes and discards this — it drops groups smaller
than two — so the watch reports precisely what that function throws away, using
the same predicate so the two cannot describe different populations.

It is a WARNING, not an error: one cell is a legitimate thing to run, and a
pair mid-provision is briefly one (hence a ten-minute grace, well outside the
~1 min a partner takes to boot and form its ensemble). The fix belongs to the
tenant — run a second cell in the same org — not to an operator.

Two metrics now exist on the control plane's `/metrics`, which is what a
dashboard can actually be built on:

| metric | meaning |
|---|---|
| `aec_cells_running` | running sandboxes on the cell runtime |
| `aec_cells_unpaired` | running cells with **no peer on their host** |

`aec_sandboxes` counts every runtime together, so a fleet could go from zero
cells to hundreds without a single series moving. `aec_cells_unpaired` is the
durability one, and it reads the SAME population as the alert above and as
`buildPeerGroups` — the alert says WHEN, the metric says HOW MANY, and a graph
that counted a different fleet than the page would be worse than no graph. A
test pins the predicate.

Worth graphing as a ratio: `aec_cells_unpaired / aec_cells_running` is the
fraction of the fleet whose durable writes are riding the bucket.

The other signals remain log- and nft-side:

| where | signal |
|---|---|
| node log | `acks ride the bucket` — the tier degraded; the quiet one |
| host log | `[cell-s3] WARN upstream` — storage unreachable |
| host log | `[cell-s3] refused` — the fence or an unknown credential |
| host log | `[cell-s3] restored N cell credential(s)` — expected at every boot with cells |
| nftables | `nft list counters table bridge pt_l2_v1` — `c_peer` vs `c_xtenant` |

`c_peer` counts frames the allowlist ALLOWED; `c_xtenant` counts guest-to-guest
frames DROPPED. A pair that should be peering and shows no `c_peer` growth has
no allowlist entry.

## `NotImplemented` on a PUT, naming a header

```
[cell-s3] refused PUT orgs/<org>/<key> for sandbox sbx_…: header X-Amz-Copy-Source — server-side copy names a source key this gateway cannot scope
```

**Not a fault.** The gateway refuses seven headers outright: `x-amz-copy-source`
(names a key the path fence cannot see — a cross-tenant read) and `x-amz-acl` +
the five `x-amz-grant-*` (widen who can read an object in a shared bucket). See
CREDENTIALS.md.

celld emits none of them, so this line means something OTHER than celld is
talking to the gateway — a debug script, a sidecar, or a client that is not the
one this runtime is built for. Check what is running in the guest before
changing anything here.

**Do not "fix" it by adding the header to the forward list.** Scoping
`x-amz-copy-source` means parsing a bucket-and-key out of a header with its own
encoding rules. If a real need appears, that parsing belongs next to
`cellS3ScopeKey`, with the same refuse-rather-than-resolve rule and its own
tests, not in the strip list.

## `503` with `admission refused for sandbox … (org limit reached)`

One org's cells are holding 160 concurrent storage requests, which is the
per-ORG ceiling. Three scopes exist and the message names which one refused:

| scope | cap | means |
|---|---:|---|
| `sandbox` | 128 | one cell is the problem |
| `org` | 160 | one tenant's cells together are |
| `host` | 256 | the host genuinely is full |

`org` is the scope that keeps a neighbour alive. Without it two sandboxes of a
single tenant reach the host ceiling of 256 exactly, and every other org on the
box is refused its first request — its LTX replication stalling because a
neighbour is busy. One tenant's hot loop became another tenant's durability
problem.

Measured demand is 46 concurrent per sandbox, so 160 clears a 2-3 cell ensemble
bursting flat out. Seeing `org` repeatedly means either a genuine hot loop worth
looking at in the tenant's workload, or an ensemble larger than this cap was
sized for — check how many cell sandboxes that org runs on this host before
raising anything. Raising `cellS3MaxInFlightPerOrg` above the host cap minus a
reserve puts the starvation back.

## Every cell on a host stops replicating at once, and nothing else changed

Look for this in the agent log at startup:

```
[cell-s3] ERROR the host secret was MISSING and has been regenerated, but this
host already has cell sandbox(es) on disk. ...
```

**The host secret was lost.** Credentials are derived — `HMAC(host secret,
sandbox id)` — which is what lets them survive an agent restart without storing
a secret per sandbox. It also makes `/var/platinum/cell-s3-host-secret` the
single point of failure for every cell on the box.

If it is regenerated while cells are running, each guest keeps presenting the
key it read at startup (celld: `Using Static credential provider`, read once,
never refreshed), the gateway derives a different one, and every request is
refused. It is silent in every other place by design: the gateway answers all
rejections identically so it cannot be used as an oracle, so the only symptom
is that replication stops — which looks like celld being slow.

**If you still have the old secret** (a snapshot, a backup, the previous root
filesystem), restore it to that path and restart the agent. Every credential
comes back, because they are derived rather than stored.

**If it is genuinely gone**, the running cells cannot be repaired: nothing can
reconstruct a key their guests already hold. Recreate those sandboxes. Data in
the bucket is not lost — it is under `orgs/<org>/` and a new cell for the same
org reads it — but everything not yet replicated at the moment access was lost
is gone.

Causes worth ruling out: a restore from an image taken before the secret
existed, a wipe of `/var/platinum`, or a crash before the write reached the
platter. The last one is now closed — the write is fsynced before the rename
that publishes it, and the rename is fsynced too — but a host that crashed
before that fix shipped can still land here.

## Upgrading celld

**Not a rolling operation across versions that cannot share a fleet** — and
0.3 → 0.6 is one of those twice over (peer protocol 2 → 5; the 0.5 wake-index
format). v0.6.2 enforces it: it refuses to start while any node lease in its
prefix is live.

A fleet is one **worker folder** (`orgs/<org>/workers/<name>/`, celld's
`nodes/` live there), so "the fleet" means every cell serving that worker, on
every host. Rolling hosts one at a time, which is how `deploy-hosts.yml`
correctly rolls the agent, would produce precisely the mixed fleet celld
forbids. Per worker:

1. Stop every cell of the worker. On a new host the stop runs `celld-stop`
   first (a clean handoff); on an old one it is a crash-stop, which v0.6.2
   recovers from — slower, not lossy.
2. Wait more than one lease (10 s), so every node lease in the folder lapses.
3. Recreate (or start) the cells on the new template. The first v0.6.2 node
   upgrades the folder's alarm index once (`existing fleet wake index upgraded
   during startup seeds=N`) and serves.
4. Never let a v0.3.0 node of that folder boot again. The format marker cannot
   stop an old binary; the template pin is what does.

**The data needs no migration.** Measured 2026-10-19 (MinIO, real binaries):
v0.3.0 wrote three Durable Objects with storage, SQL rows, one fired alarm and
one pending; after a clean stop and 12 s, v0.6.2 on the same prefix read all of
it back, loaded the deployment v0.3.0's `celld deploy` had written, fired the
pending alarm on time, and took new writes. Rollback is a restore of the
stopped folder, never an old binary on an upgraded one.

**Template:** bump the tag, the sha256 and the `--version` assertion in
`pt-celld.spec.json` together (`test/boot_test.sh` fails if any is dropped),
then rebuild. Re-run `verify/workers-parity/live.sh` against the environment.

### Moving an existing cell onto the new template, same id

A cell keeps the template it was created from: a stop is disk-only and a start
boots that same disk. So a rebuilt template reaches only NEW cells, until each
existing one is recreated:

```sh
pt sandbox stop <id>
pt api POST /v1/sandboxes/<id>/recreate      # ?wait_for_state=running to hold
```

Recreate boots the cell fresh from the template `POST /v1/sandboxes` would give
a new cell of its org (the org's own `pt-celld` ahead of the global one), under
the same id. Its preview URLs, their tokens, its Worker and its env stay. It
lands where its Worker's live cells run, else on its own last host. The answer
names `template_id` and `previous_template_id`. It refuses a running cell
(`sandbox_not_stopped`), anything that is not a cell (501), and a cell below the
template's minimum shape (`below_template_minimum`: a cell cannot be resized).

**Swapping the global `pt-celld` under live cells.** The schema allows one live
global row per name (`templates_global_name_live_idx`), and a tenant cannot
build its own `pt-celld` beside a global one (the build answers with the global
row, `existing: true`). So the global runner is replaced in place:

1. `DELETE /v1/templates/<old id>` as admin. Cells do not count as users of a
   template (`SANDBOX_PINS_TEMPLATE_AGAINST_DELETE`, templatePins.ts): they keep
   running on their own disks, and any fresh boot takes the current runner.
   A microVM on it still refuses the delete. The retention sweep still counts
   cells, so nothing automatic ever does this.
2. Build the new one from the spec: `POST /v1/templates/from-spec` with
   `global: true`, as admin. Until it is ready, new cells have no runner.
3. Stop and recreate each cell (above). A cell lost with its host in the
   meantime is recreated from the new runner by the reconciler.

## Would the L1/L2 CAS cache make cell spawns faster? No.

Measured on dev 2026-09-07. A spawn is FLAT in the size of the cell:

| Cell | First touch after its isolate was thrown away |
| --- | --- |
| Never existed | 107 ms |
| 4 messages | 136 ms |
| 100 messages | 91 ms |

A cell holding twenty-five times more state restores no slower than an empty
one, so the cost is FIXED PER SPAWN and not per byte. In-node, with no network
in the sample at all, the same spawn is 85 ms p50, 21 ms at its floor and
1000-1644 ms at p99 — a distribution with a long tail and a hard floor, which is
what one round trip to object storage looks like.

That fixed cost is the ownership step: celld takes a compare-and-swap lease on
the bucket so exactly one node owns a cell (celld.dev: "nodes coordinate purely
through compare-and-swap leases on the bucket"). It is mutable, it is
authoritative, and it is the whole reason a cell can move between hosts safely.

The regional L2 cache cannot serve it. By its own specification
(docs/internal/regional-l2-cas-cache.md) L2 stores "only immutable data that a
host can verify by SHA-256", is explicitly not authoritative, and must not store
mutable manifests. A lease answered from a cache is not a lease. The same
applies to the durable write on the other side: a commit that a cache
acknowledged is not durable, and that write is 154 ms (measured 2026-09-07,
warm cell: entering it 2 ms, a SQLite read 3 ms, one durable write 154 ms).

So the ladder that makes a microVM resume fast — L1, then L2, then Object
Storage — has nothing to hit here, because the bytes were never the problem.

What WOULD move these numbers, in order of how cheap they are:

1. **Do not spawn.** `CELLD_IDLE_EVICT_S` is 300 s on the template, so an
   actively used session never pays this at all. The cost is a returning
   session's, once.
2. **Pin a cell to a host.** A microVM's owner is a control-plane fact, not a
   bucket CAS. Platinum HAS the control plane celld deliberately does without.
   A cell that always returns to the host that owns it could make ownership
   local, which is the only way to delete the round trip rather than hide it.
3. **A regional authoritative log for leases and LTX commits.** Not L2 — a
   different tier, mutable and authoritative, close to the host. This is the
   real fix for the 154 ms write as well, and the only one that helps both
   sides.

## I deployed a new worker and the cells still run the old one

On celld 0.6 they do not, for long: every node polls `deploy/current.json`
every `CELLD_DEPLOY_POLL_S` (30 s) and adopts a new version in place — requests
in flight finish on the old deployment, new ones use the new one, Durable
Objects move at safe points. Allow 30 s.

If a cell still serves the old bundle after a minute:

- **Is it a v0.3.0 cell?** Cells created on the old template run the old
  binary until recreated, and 0.3.0 loaded a deployment only at process start
  (that was this section's whole subject before the upgrade). Check the
  template the sandbox was created from.
- **Was the pointer moved?** `pt worker get <name>` shows the active version;
  `celld deploy` moves both `deploy/<script>/current.json` and
  `deploy/current.json`, and a deploy of a *service target* moves the latter
  too — deploy the main app last.
- **How to tell which version a cell is serving** without guessing: request a
  path only the new script handles. A stale deployment looks like a
  wrong-shaped response rather than a 404 (a default export usually forwards
  unknown paths onward), which is how this was first found.
