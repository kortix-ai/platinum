# pt-celld — a durable-cell sandbox

Runs [celld](https://github.com/denoland/celld) (self-hosted Cloudflare Durable Objects)
inside one Platinum microVM. The microVM is the **tenant** boundary; the V8 isolates
inside it are one tenant's own cells, which already trust each other. celld's docs are
explicit that it is *"not safe for hostile multi-tenant use"* — so **never put two orgs
on one celld node.**

Verified end-to-end on dev, 2026-08-27, against celld v0.3.0.

## Use it

```bash
curl -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H 'content-type: application/json' \
  -d "{\"image\": $(cat pt-celld.spec.json),
       \"exposed_ports\": [8080],
       \"envVars\": {
         \"CELLD_BUCKET\":   \"s3://YOUR-BUCKET/orgs/<org_id>\",
         \"CELLD_ENDPOINT\": \"https://s3.fr-par.scw.cloud\",
         \"CELLD_REGION\":   \"fr-par\",
         \"AWS_ACCESS_KEY_ID\": \"...\",
         \"AWS_SECRET_ACCESS_KEY\": \"...\",
         \"AWS_REGION\":     \"fr-par\"
       }}"
```

Then deploy an application to the same bucket prefix — a node with no deployment exits
with `read s3://.../deploy/current.json: no such key`, which is correct, not a fault:

```bash
celld deploy . --bucket s3://YOUR-BUCKET/orgs/<org_id> \
  --endpoint https://s3.fr-par.scw.cloud --region fr-par
```

Scope the bucket prefix **per org**, and scope the credentials to that prefix. The
credentials in `envVars` give the sandbox full access to whatever they can reach.

## Measured behaviour

| | |
|---|---|
| session write (durable, fleet-acked) | 5.96 ms p50 |
| history read, warm | 2.81 ms p50 |
| hibernate → wake | 69.8 ms p50 |
| read throughput, warm cells | ~1,500 req/s, flat to conc=128 |
| failover after killing the owner | 11.8 s |
| resident cell cost | ~1.25 MiB RAM, **0 KiB host disk** |

> **Durability warning.** `CELLD_NODES=2` peers both nodes on *guest loopback*, so they
> share one failure domain. Measured: `SIGKILL` to both lost **37.2% of acknowledged
> writes** (1,070 of 2,874). A single node with bucket acks lost **0 of 34** — but writes
> at 6/s instead of 479/s. Use `CELLD_NODES=1` where losing an acked write is
> unacceptable. See [PEERING.md](PEERING.md) for the fix.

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

- **No cross-VM fleets.** `internal/l2iso` drops `pt-*` → `pt-*` unconditionally, so
  celld nodes cannot peer across microVMs. This template peers on *guest loopback*
  instead, which is why `CELLD_NODES=2` matters — a single node has no peer and falls
  back to bucket acks.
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
