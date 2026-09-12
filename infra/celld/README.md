# pt-celld — a durable-cell sandbox

Runs [celld](https://github.com/denoland/celld) (self-hosted Cloudflare Durable Objects)
inside one Platinum microVM. The microVM is the **tenant** boundary; the V8 isolates
inside it are one tenant's own cells, which already trust each other. celld's docs are
explicit that it is *"not safe for hostile multi-tenant use"* — so **never put two orgs
on one celld node.**

Verified end-to-end on dev, 2026-08-27, against celld v0.3.0.

## OFF BY DEFAULT

`flags.cell_runtime_enabled` defaults to **false**, and creating a
`runtime: 'cell'` sandbox is refused with `501 runtime_not_enabled` until an
operator turns it on for that environment.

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

**4. Only now flip `flags.cell_runtime_enabled`,** for that environment alone.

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
curl -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H 'content-type: application/json' \
  -d "{\"image\": $(cat pt-celld.spec.json), \"exposed_ports\": [8080]}"
```

**No credentials in the request.** The host mints this sandbox its own S3
identity at spawn and points `CELLD_ENDPOINT` at the on-host gateway, which
holds the provider key and applies the org's prefix to every request. See
[CREDENTIALS.md](CREDENTIALS.md) — passing raw `AWS_*` in `envVars` hands the
sandbox the whole bucket, which is what that gateway exists to stop.

Then deploy an application to the same bucket prefix — a node with no deployment exits
with `read s3://.../deploy/current.json: no such key`, which is correct, not a fault:

```bash
celld deploy . --bucket s3://YOUR-BUCKET/orgs/<org_id> \
  --endpoint https://s3.fr-par.scw.cloud --region fr-par
```

The gateway scopes the prefix per org; the guest addresses its namespace from
the root and never learns that a prefix exists.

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

## The celld version is pinned, and that is load-bearing

`pt-celld.spec.json` installs **celld v0.3.0**, verified by sha256
(`25385ab5…`) and asserted again from the binary's own `--version`. All three
fail the BUILD rather than surfacing later.

It used to install `releases/latest`, and **v0.4.0 is already published** — so
the first template build would have shipped a version nobody had verified, into
the tenant boundary, with no change in this repo.

Everything measured in these documents is version-specific, and celld is
**pre-1.0**, where none of it is API:

- the payload signature style the gateway assumes (a real hex SHA-256 per
  request, never `STREAMING-AWS4-HMAC-SHA256-PAYLOAD`);
- the exact strings the live tests grep for — `fleet acks enabled`,
  `acks ride the bucket`, `gray follower … evicted`;
- the `--advertise` and `--internal-listen` flags `celld-boot.sh` passes;
- the write-all/ack-all tier and its 400 ms eviction backstop.

A second reason to pin, specific to this design: two hosts building the
template at different times would otherwise get different celld versions, and
an org's cells on those hosts share one fleet. Different protocol versions in
one distributed log is not a risk worth taking for a convenience.

**celld says so itself.** The v0.4.0 release notes, published 2026-08-28:

> A v0.3.0 fleet must stop completely before v0.4.0 is deployed. The two
> versions cannot share a fleet because the peer tunnel protocol and large
> Workers KV value references are incompatible.

That is the exact hazard, stated by the vendor. An unpinned template makes it
reachable by ordinary operation: rebuild the template after a celld release and
cells created before and after it share one org fleet while speaking
incompatible peer-tunnel protocols. Pinning makes a template rebuild
reproducible, which is what removes it.

**Moving to a newer celld is a deliberate change**: bump the tag and the
checksum together, re-run the live suite, and re-check the strings above.
`test/boot_test.sh` fails if the pin, the checksum or the assertion is removed.

**v0.4.0 is already verified against this integration** — the full live suite
passes 10/10 against it: the conditional-write storage probe through the
gateway, the payload signature style, every degrade string the tests grep for,
the `--advertise` / `--internal-listen` flags, and the ack-tier behaviour. So
the upgrade is a version bump, not a re-engineering job.

What it is NOT is a rolling one. Because the two versions cannot share a fleet,
**every cell in an org must be stopped before any of them runs the new version**
— a host-at-a-time roll would produce exactly the mixed fleet the release notes
forbid. Plan it as a stop, upgrade, start; see RUNBOOK.md.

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

Run against Development 2026-08-30, real cells on `em-hungry-lewin`:

| | | result |
|---|---|---|
| a | inbound HTTP reaches the cell | **200 `{"n":0}`** |
| b | DO state survives ACROSS REQUESTS | **0 → 3, and 3 → 6, 6 → 9** |
| c | DO state survives STOP then START | **n=9 preserved** (`stoppedAt 17:41:30`, `startedAt 17:42:02`) |
| d | the cell can call OUT | **`{"ok":true,"status":200,"ms":49}`** to example.com, 114 ms to api-dev |

### Two things that reading (c) too fast would get wrong

**A Platinum stop/start is a PAUSE/RESUME, not a reboot.** `sandbox.stop` runs
`pauseAndSave`, which writes a memory snapshot; `sandbox.start` restores it. So
(c) proves the product-level property — a resumed session keeps its data — but
it does NOT prove the state was reconstructed from object storage. That is a
different property, and it is proven elsewhere in these documents by the
acked-write tests (200/200 survive a SIGKILL of the acking node).

**A redeploy is therefore NOT picked up by an existing cell.** celld loads a
deployment at process start, and a pause/resume never restarts the process.
Measured: after deploying version `5508bbb4` and stop/starting the sandbox, the
cell still served `226cef93` — the old script, which forwards every path to the
Counter, so `/egress` came back as a counter reading. A FRESH sandbox
cold-booted the same instant served the new one immediately.

For anyone running pi-worker on cells this is the operative fact: **shipping a
new agent bundle does not reach running sessions.** Recreate the sandbox, or
move to celld 0.4.0, whose release notes list "nodes can adopt a new deployment
without restarting" as a new feature — which is itself confirmation that 0.3.0
does not.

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
  allowlist the control plane fills from `src/peerGroups.ts` (same org, both
  `runtime='cell'`, both running, same host). Proven at 1,051 writes/s with zero
  ack-tier degradation and zero loss across an owner kill.
- **Guest egress concurrency.** ~300 cells uploading LTX segments at once exhausted the
  guest's egress path (`Generic S3 error … retry_timeout:30s`). One connection is fast
  (0.57 ms TCP); concurrency is the limit.
- **Code rollout needs a restart.** A running node keeps serving its old deployment after
  `celld deploy`; data survives the restart, but the process must be recycled.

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
