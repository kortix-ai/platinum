# Cross-VM peering for cell runners — a verified proposal

**Not implemented.** This is a design with its network rules proven in isolation. It exists
because peering is the single change that makes a cell runtime both fast and durable, and
because the thing blocking it is our own policy rather than anything in celld.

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

## What implementing it still needs

1. `peerPairs` set + `c_peer` counter in `internal/l2iso`, plus golden-fixture updates —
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
