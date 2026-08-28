# Cross-VM peering for cell runners

**Datapath implemented and proven on real microVMs. The transport above it is not stable
yet.** Peering is the single change that makes a cell runtime both fast and durable, and the
thing blocking it was our own policy rather than anything in celld — but proving it end to
end surfaced a defect in celld's ack tier that has to be settled before this ships. See
"Proven on real microVMs" below for both halves.

## Why this matters — measured, not argued

celld acknowledges a durable write when every member of its follower ensemble holds the
segment on disk (`CELLD_DURABILITY=fleet`, the default). With no peer it falls back to
proving the write through the bucket. On dev, same app, same 6-second burst, then
`SIGKILL`:

| topology | write rate | acked | survived | lost |
|---|---:|---:|---:|---:|
| 2 nodes, **same VM** | 479/s | 2,874 | 1,804 | **1,070 — 37.2%** |
| 1 node, bucket acks | 6/s | 34 | 34 | 0 |

Two nodes inside one microVM go 80× faster and lose 37% of *acknowledged* writes when the
VM dies, because the two "replicas" share one failure domain entirely. celld documents
RPO=0 "except on hard process termination" — but in that topology, both members dying at
once is the ordinary failure, not the exception.

Peering across microVMs is the only arrangement that is fast **and** durable.

## What blocks it today

`internal/l2iso` installs two unconditional drops, and the source is explicit that they
are not conditional:

```
bridge pt_l2_v1 xtenant   iifname "pt-*"   oifname "pt-*"   counter c_xtenant        drop
inet platinum_filter pt_xtenant  iifname "pt-br0" oifname "pt-br0" counter c_xtenant_routed drop
```

Guest-to-guest traffic is dropped outright, so celld's peer transport has no path.
`/var/platinum/data/wireguard` is not an escape hatch — `infra/01-bootstrap.sh` creates the
directory and installs the package, and nothing else in the tree touches it.

## The proposal

Both drops are a single rule in a chain whose policy is `accept`. nft evaluates rules in
order, so an explicit allow placed **before** the drop wins, and the drop stays exactly as
it is for everything else.

```nft
add set   bridge pt_l2_v1 peer_pairs { type ifname . ifname ; }
add counter bridge pt_l2_v1 c_peer
add rule  bridge pt_l2_v1 xtenant iifname . oifname @peer_pairs counter name c_peer accept
add rule  bridge pt_l2_v1 xtenant iifname "pt-*" oifname "pt-*" counter name c_xtenant drop
```

and the routed twin:

```nft
add set   inet platinum_filter peer_ips { type ipv4_addr . ipv4_addr ; }
add rule  inet platinum_filter pt_xtenant ip saddr . ip daddr @peer_ips counter name c_peer_routed accept
add rule  inet platinum_filter pt_xtenant iifname "pt-br0" oifname "pt-br0" counter name c_xtenant_routed drop
```

The set holds **explicit ordered TAP pairs**, both directions, and only for sandboxes that
are cell runners belonging to the same org.

## Why this keeps the existing safety properties

- **Empty set is today's behaviour, exactly.** Nothing is permitted until a pair is added,
  so the default remains deny and the change is inert until used.
- **Fail-closed on the same terms.** The drop rule is untouched. `L2Ruleset()` stays
  idempotent-`add` throughout, so re-applying on a host full of running guests still never
  blackholes a VM.
- **No wildcards.** A pair is two named interfaces. There is no "same org" predicate in the
  datapath to get wrong — the control plane decides membership and writes explicit
  elements, the way `tap_ip` and `tap_mac` already work.
- **Instantly revocable**, and both counters stay, so `c_peer` vs `c_xtenant` shows exactly
  how much traffic each verdict carried.
- **Anti-spoof is unaffected.** It sits on the prerouting hook at priority -300 and still
  binds every frame to its TAP's IP and MAC, so a paired guest cannot impersonate a third.

## Verification already done

`nft --check -f` on **pt-host-ams-1** (nftables v1.0.9, a real production host — check mode
applies nothing): ruleset valid.

Behaviour proven in three throwaway network namespaces with a real bridge and two veth
"guests" at 10.42.1.1 and 10.42.1.2:

```
1. no rules at all             0% packet loss
2. drop installed, set EMPTY   100% packet loss   <- today's behaviour preserved
3. pair added to allowlist     0% packet loss     <- peering works
4. pair removed again          100% packet loss   <- revocable
counters: c_xtenant 7 packets dropped, c_peer 10 packets accepted
```

Namespaces deleted; nothing was applied to any real bridge.


## Proven on real microVMs, 2026-08-28 — and the defect it exposed

Two sandboxes on the dev host, the peer pair seeded by hand exactly as this design
describes, celld in each advertising its **guest IP** rather than loopback:

```
before seeding   VM1 -> VM2   OSError 113 No route to host
after seeding    VM1 -> VM2   TCP connected 0.4 ms, HTTP 881 bytes across the boundary

VM1: log ensemble open; fleet acks enabled epoch=1 members={"xb"}
VM2: log ensemble open; fleet acks enabled epoch=2 members={"xa"}
```

A real mutual ensemble across two microVMs. Cross-VM fleet-acked write:
**5.09 ms p50, 4.09 ms min** — the same class as same-VM peering but across an actual
failure-domain boundary, which is the entire point.

**But it flaps under sustained write load:**

```
WARN log ensemble degraded; acks ride the bucket  epoch=5  why="member append failed"
INFO log ensemble open; fleet acks enabled        epoch=5
```

That flap is the 879 ms p90 in the same run: a degrade drops the tier to bucket acks
(~165 ms) and the write that tripped it also eats its own timeout.

### Root cause, from the source

`logic/log_tier.rs` — the fleet ack is **write-all, ack-all, no quorum**:

```rust
pub fn ack_fleet_allowed(view, ends, next) -> bool {
    !view.ensemble.is_empty()
        && view.ensemble.iter().all(|m| ends.get(m).is_some_and(|end| *end >= next))
}
```

Every member must have appended past the offset. One slow append degrades the tier.
`celld/node_log.rs` bounds that append by the eviction backstop, not the generic client
timeout, and `logic/log_evict.rs` sets the defaults:

```rust
budget_ms: 25          // normal append budget
backstop_ms: 400       // hard deadline; the POST timeout is backstop + 100 = 500 ms
sustain_ms: 2_000
```

So an append that takes longer than ~500 ms marks the follower failed. Over a bridge with
0.4 ms RTT that should never happen on the wire — but the follower is **also serving its
own cells**, and when its writes are bucket-acked at ~165 ms its append handler queues
behind them. The two nodes' load is coupled through the ack path.

### What this means

Fleet acking is a **latency optimisation that disappears under stress**, not a durability
tier to depend on. More members makes it strictly worse, not better — write-all means every
extra member is another chance to be slow.

The knobs exist and are the obvious first thing to try:

```
CELLD_LOG_EVICT_BACKSTOP_MS   default 400   raise to give a cross-VM append headroom
CELLD_LOG_EVICT_BUDGET_MS     default  25
CELLD_LOG_EVICT_SUSTAIN_MS    default 2000
```

**Not yet tested.** Re-running the cross-VM test with a raised backstop is the next
experiment, and until it shows a stable ensemble under load, do not promise both fast and
durable.

### Also not yet proven

Failover across the VM boundary. The owner was SIGKILLed after 1,472 acked writes and the
surviving peer did not serve the cell within the window given. Untested, not disproven.

## What implementing it still needs

0. **Settle the flap first.** Re-run the cross-VM test with `CELLD_LOG_EVICT_BACKSTOP_MS`
   raised and confirm the ensemble holds under sustained load. Nothing below is worth
   building against an ack tier that silently degrades.
1. ~~`peerPairs` set + `c_peer` counter in `internal/l2iso`, plus golden-fixture updates~~ —
   **done**, commits 717966da and ec42b86f: the sets, the ordered allow, the counters, and
   `ReconcilePeers`. The remainder of this list is unchanged. Originally:
   the same shape as `tap_ip`/`tap_mac`, reconciled from running VMs the way `ensureAntispoof`
   already does.
2. A control-plane source of truth for which sandboxes may peer: same org, both
   `runtime = 'cell'`, both `state = 'running'`. Nothing else.
3. Reconciliation on the existing 60s anti-spoof tick, so a stopped or migrated peer has
   its element withdrawn.
4. Telling celld about its peers — `--advertise` with the peer's guest IP rather than
   loopback, which is what `CELLD_NODES`/`CELLD_BASE_PORT` in `celld-boot.sh` would grow into.

Until that exists, run cell sandboxes with **`CELLD_NODES=1`** if losing an acknowledged
write is unacceptable, and treat `2` as a deliberate trade of durability for latency.
