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
