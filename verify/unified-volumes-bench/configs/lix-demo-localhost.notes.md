# `lix-demo-localhost` — what this configuration can honestly claim

This config points the API workload at the EXPERIMENTAL Lix volume backend running
on the localhost rig in `infra/lix-demo/` (control plane `:3092`, dashboard `:3093`,
`lixvold` `:3094`, database `pt_uv_lix`).

```bash
cd infra/lix-demo && ./start.sh && ./seed.sh          # bring the rig up
cd ../../verify/unified-volumes-bench
PT_API_URL=http://localhost:3092 \
PT_TOKEN="$(cat ../../infra/lix-demo/.run/api-key)" \
  ./run.sh --runid lixdemo1 --config lix-demo-localhost --workload api-files --concurrency 1
```

## The rung it claims, and why it is that low

`close_implies: D0`, **unverified**.

`lixvold` acknowledges a write once the Lix SDK has committed it to the daemon's
local store. Nothing in this harness, and nothing in the rig, has verified that
the commit is `fsync`ed to disk before that acknowledgement returns. D1 is
*node-durable*, and a rung is claimed from evidence, not from reading source. So
the claim stops at D0 and the note in the config says exactly what would raise it:
a traced `fsync` on the daemon's storage write path, or a power-cut test.

Every other rung is `unavailable` with a reason, not folded into a neighbour:

| Rung | Why not |
|---|---|
| `D0` / `D1` | no compute host polls this control plane, so no sandbox mounts the volume and no in-guest `write(2)`/`fsync(2)` can be observed at all |
| `D2` | one node, one copy, no second independent failure domain |
| `D3` | no `PT_LIX_SERVER_URL` on the rig, so nothing replicates anywhere |
| `V1` | no second sandbox on a second host to read the bytes back |
| `V2` | **measurable** — polled to first-visible-bytes through the API, exactly as every other config does it |

## The refusal still applies, and must

`report/generate.ts` refuses a head-to-head latency table across configurations
whose `close_implies` differ, or where the compared rung is not `measured` in
every configuration. This config acknowledges at `D0`; every other config in
`configs/` acknowledges at `D1` or `D3`. A table pairing them is therefore
refused, and that refusal is correct: it compares an unverified local
acknowledgement against a `fsync`ed or object-store-accepted one. Nothing here
weakens, bypasses, or special-cases `assertComparable`.

## When a lix-server is configured

D3 becomes reachable, but only through `POST /v1/volumes/:id/sync/barrier`, which
proves one named commit by reading it back on the server or answers HTTP 504
`lix_durability_unproven`. This harness has **no observer for that endpoint yet**,
so D3 would be reported `not_measured` — never inferred from V2, and never from a
replication cursor (those cursors are inbound and do not acknowledge local writes).
