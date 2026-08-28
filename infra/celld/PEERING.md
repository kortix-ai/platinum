# Cross-VM peering for cell runners

**Datapath implemented and proven on real microVMs, and stable under load.** Peering is the single change that makes a cell runtime both fast and durable, and the
thing blocking it was our own policy rather than anything in celld. Proven end to end:
1,051 writes/s with zero ack-tier degradation, and **zero data loss across an owner kill**
with the peer serving the cell 13 s later.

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

### It is stable under load — my first report was wrong

A first run showed `WARN log ensemble degraded; acks ride the bucket why="member append
failed"` and an 879 ms p90, and I wrote that up as a load-induced flap. **It does not
reproduce.** A clean same-session A/B on 2026-08-28, both nodes started from a quiet host
with the DEFAULT backstop:

```
 8 writers x 25s, 1 cell    22,800 writes  p50  8.47ms p90 11.48ms p99 16.23ms  degrades 0
48 writers x 40s, 40 cells  42,036 writes  p50 45.78ms p90 59.93ms p99 76.64ms  degrades 0
                            0 errors, 1,051 writes/s sustained, max 109.79 ms
```

Both VMs afterwards: `degrades=0 reopens=1 epoch=1` — the ensemble formed once and never
churned. The earlier failure reached **epoch=5** with several reconfigurations, because I
had started the second node ~40 s after the first on a host still carrying celld state from
a previous experiment. The degrade was **formation and reconfiguration churn, not sustained
load.** Start both nodes cleanly and the tier holds.

That also means the backstop tuning below was never needed. Keeping it documented because
it is the right first knob if a real load-induced degrade ever does appear.

### How the ack tier actually behaves

`logic/log_tier.rs` — write-all, ack-all, no quorum:

```rust
pub fn ack_fleet_allowed(view, ends, next) -> bool {
    !view.ensemble.is_empty()
        && view.ensemble.iter().all(|m| ends.get(m).is_some_and(|end| *end >= next))
}
```

Every member must have appended past the offset, so one slow append degrades the tier.
`celld/node_log.rs` bounds that append by the eviction backstop rather than the generic
client timeout, and `logic/log_evict.rs` defaults it:

```rust
budget_ms: 25          // normal append budget
backstop_ms: 400       // hard deadline; POST timeout is backstop + 100 = 500 ms
sustain_ms: 2_000
```

Consequence worth knowing even though it did not bite: **more ensemble members is strictly
worse, not better.** Write-all means every extra member is another chance to be slow. The
most stable fleet-ack configuration is the smallest one — a single follower.

`CELLD_LOG_EVICT_BACKSTOP_MS`, `CELLD_LOG_EVICT_BUDGET_MS` and `CELLD_LOG_EVICT_SUSTAIN_MS`
are the knobs if it ever does.

### Failover across the VM boundary — proven, zero loss

The question this whole design exists to answer. Virgin prefix, both nodes clean at
`epoch=1`, burst written through VM2, then `SIGKILL` on VM2's node:

```
acked 2283 writes; owner sees count=2283 max=2283
SIGKILL VM2's celld
read the SAME cell from VM1:  RECOVERED after 13s: count=2283 max=2283
```

**2,283 of 2,283 acknowledged writes survived**, served by the surviving peer 13 s later.
Against the same test on a same-VM pair, which lost 37.2%:

| topology | acked | survived | lost | recovery |
|---|---:|---:|---:|---:|
| 2 nodes, same VM | 2,874 | 1,804 | **37.2%** | — |
| 1 node, bucket acks | 34 | 34 | 0% | — |
| **2 nodes, cross-VM** | **2,283** | **2,283** | **0%** | **13 s** |

Cross-VM peering delivers what it was built for: fast **and** durable, in one configuration.

### Operational rule: never reuse a poisoned prefix

Every "degrade" observed during this work traced to one cause, and it is neither load nor
timing nor connectivity:

```
prefix that had seen a failed formation   VM1: "gray follower evicted", epoch=2
virgin prefix, same VMs, same sequence    both clean, epoch=1, degrades=0
```

Connectivity was verified fine in both directions first (0.2–0.4 ms, both ports), which is
what forced the prefix to be the suspect. **A celld bucket prefix carries ensemble history:
once a formation fails there, later nodes evict each other on it.** Scope each org to its
own prefix, and if a formation ever fails, clear that prefix's `log/` records rather than
restarting into them.

This retired two earlier theories of mine in turn — "it flaps under sustained load" and
"it is a simultaneous-start race". Both were wrong; a staggered start on a poisoned prefix
degrades identically, and a clean prefix survives 1,051 writes/s with zero degrades.

## What implementing it still needs

0. ~~Settle the flap first.~~ **Done** — it does not reproduce, and cross-VM failover is
   proven with zero loss. The datapath and the transport above it are both settled; what
   is left below is control-plane plumbing.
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
