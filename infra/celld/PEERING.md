# Cross-VM peering for cell runners

**Implemented and proven, with one limit stated up front.** Peering is the change
that makes a cell runtime both fast and durable, and the thing blocking it was
our own policy rather than anything in celld.

- **Losing a microVM costs nothing.** 200 of 200 acknowledged writes survived a
  `SIGKILL` of the node that acked them, at 1,051 writes/s with zero ack-tier
  degradation.
- **Losing the HOST costs 1.5–16%.** Peering is same-host by construction — a
  bridge spans one machine — so both members die together and what survives is
  whatever reached the bucket. Five measurements, further down.

An earlier version of this paragraph said "zero data loss across an owner kill"
and stopped there. That is true of the failure peering addresses and silent
about the one it does not, which is the reading a summary invites.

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
are cell runners belonging to the same org and serving the same Worker (the same celld
fleet — see below).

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

### Failover across the VM boundary — the FIRST measurement, on the dev host

Kept because it is the original evidence and its conditions differ from the
later one. This is a hand-seeded pair on real microVMs on the dev host; the
200/200 figure further down is the same property re-measured with the CONTROL
PLANE's own peer groups and the agent's own reconcile, in network namespaces.
Two runs of one property, not two competing claims — and they agree.

Virgin prefix, both nodes clean at `epoch=1`, burst written through VM2, then
`SIGKILL` on VM2's node:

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

### CORRECTION: "gray follower evicted" means UNREACHABLE, not poisoned

An earlier version of this document said:

> **A celld bucket prefix carries ensemble history: once a formation fails
> there, later nodes evict each other on it.**

That was wrong about the mechanism, and the reasoning behind it was
circumstantial — I changed the prefix, the symptom went away, and I wrote down
the change rather than the cause.

Measured directly on 2026-08-28, in two network namespaces with the peer port
provably blocked by nftables (`TestNoEnsembleWithoutThePeerAllowlist`):

```
INFO  log ensemble open; fleet acks enabled epoch=1 members={"live-b"}
WARN  log ensemble degraded; acks ride the bucket epoch=1
      why="gray follower live-b evicted"
```

Two facts, and the second is the one that was missing:

1. **Ensemble membership comes from the BUCKET.** A node opens an ensemble and
   names its peers before it has spoken to any of them. `fleet acks enabled` is
   not evidence that a peer is reachable — it appears identically when the path
   is blocked outright.
2. **The ack tier then degrades when a named member cannot be REACHED.** That is
   what "gray follower evicted" is: not a poisoned prefix, not a formation race —
   an advertised address nobody can dial.

A stale prefix *does* cause it, which is why changing the prefix appeared to fix
it: a prefix that has seen a failed formation holds a DEAD node's advertised
address, and a live node then tries to reach a peer that is not there. So the
remedy was right and the explanation was wrong, and the general rule is larger
than the one I wrote:

> **The fleet ack tier degrades whenever an ensemble member's advertised address
> cannot be reached** — a dead node's address left in the prefix, a node
> advertising `127.0.0.1` to a peer in another microVM, or a missing peer
> allowlist entry. All three produce the same line.

Which is also why `celld-boot.sh` advertising loopback was not a cosmetic
detail: it is one of the three, and it looks exactly like the other two.

Scope each org to its own prefix, and clear a prefix's `log/` records after a
failed formation — still correct advice, now for a stated reason.

### What this means for reading a celld log

`fleet acks enabled` is the claim; `acks ride the bucket` is the outcome. Only
the second one tells you whether peering is working, and it arrives seconds
later. Anything that watches for the first and stops reading will report a
healthy fleet that is paying ~90 ms per durable write instead of ~4 ms.

## What implementing it still needs

Everything on this list is now done, and item 4 turned out not to be what it
said.

0. ~~Settle the flap.~~ **Done** — it does not reproduce, and cross-VM failover is
   proven with zero loss.
1. ~~`peerPairs` set + `c_peer` counter in `internal/l2iso`.~~ **Done** — 717966da,
   ec42b86f: the sets, the ordered allow, the counters, `ReconcilePeers`.
2. ~~A control-plane source of truth for which sandboxes may peer.~~ **Done** —
   `apps/api/src/peerGroups.ts`: same org, same Worker, both `runtime='cell'`,
   both running, same host. Nothing else. Delivered on the heartbeat, one
   fleet-wide read cached 10 s. SAME WORKER because a celld fleet is a bucket
   root (the org root, or `workers/<name>` under it): cells of two Workers can
   never ensemble, and grouping them org-wide also made each one's stop a 15 s
   handoff to nobody (`cell_stop.go` hands off whenever it has a peer).
3. ~~Reconciliation on the 60s tick.~~ **Done**, and the tick is the BACKSTOP
   rather than the mechanism: a torn-down TAP has its peer elements withdrawn
   inline in `releaseTapBindings`, because TAP names and guest IPs are recycled
   and a stale element does not go stale, it gets inherited.
   Grants are just as prompt. A cell's start or stop completion drops the
   CP's group cache, so the next beat carries the new group (the cache alone
   held a restarted cell's peers off for 10-15 s on dev), and the host asks
   for that beat as soon as the completion lands (`beatEarlyForCell`) instead
   of waiting 0-5 s for its tick (2.2-5.4 s measured on dev without it). And a booting VM
   that the last answer already names wakes a reconcile on the host
   (`wakePeerReconcileIfMember`): a quick stop+start between two beats leaves
   the answer unchanged, and without the wake the new TAP waited for the tick.
4. ~~Telling celld about its peers.~~ **There is nothing to tell.** See below.

### celld has no peer list, and that changes the design

`celld --help` offers `--advertise ADDR:PORT — Address peers can reach`. There
is no `--peers`, no `CELLD_PEERS`, and no discovery flag of any kind. Nodes
register their advertised address under the fleet prefix and find each other
**through the bucket** — the same bucket-as-coordinator design the conditional
writes exist for. A started node writes `fleet/peer-auth.json` there, which is
how peers authenticate to one another.

So the control plane never distributes addresses. Two things make a cross-VM
ensemble form, and the platform already provides both:

- **a shared bucket prefix** — the storage gateway derives it per org
  (CREDENTIALS.md), so two sandboxes of one org are automatically in one fleet
  and two sandboxes of different orgs can never be;
- **a network path between them** — the peer allowlist above.

What was left was purely in the guest: `celld-boot.sh` advertised `127.0.0.1`,
which no peer in another microVM can reach. It now advertises the guest's own
address and binds `--internal-listen` to `0.0.0.0`.

### The internal port is UNAUTHENTICATED, and the allowlist is what closes it

celld's own help, on `--unsafe-public-advertise`: *"Peer traffic has no built-in
TLS, and operator routes permit unauthenticated work, eviction, state
inspection."* The `--internal-listen` port is that port.

This raises the stakes on the allowlist considerably. It is **not** a
performance optimisation over a working-but-slow default — it is the only thing
standing between a guest and its neighbour's eviction endpoint. Two consequences
worth stating plainly:

- **Never widen a peer group beyond one org.** The datapath has no notion of org;
  the control plane decides membership (`peerGroups.ts`) and the agent applies it
  verbatim. That split is what keeps the decision auditable in one place.
- **`fleet/peer-auth.json` is a second layer, not the first.** It is scoped to
  the org's prefix, so a guest from another org would lack the secret even if it
  could reach the port. Defence in depth; neither layer alone.

### One node per microVM is now the default

`CELLD_NODES` defaults to **1**. Two nodes in one guest peer on loopback and
share a failure domain entirely — 37.2% of acknowledged writes lost on a
`SIGKILL` to both. The durable arrangement is a SECOND SANDBOX for the same Worker:
the CP pairs them, the host opens the path, and celld finds the peer through the
bucket. A second local node stays available as `CELLD_NODES=2` for anyone who
wants the latency and accepts what it costs.

The node id defaults to the guest address rather than `cell-N`, because a node
id must be unique across the ORG's fleet and not merely within one guest — two
sandboxes both calling themselves `cell-0` would evict each other exactly as two
local nodes did.

### Proven live, on a real kernel

Not on a dev host — in a privileged container with real nftables, two network
namespaces, real celld v0.3.0 and the real Scaleway bucket, driven by the
SHIPPING code from `internal/l2iso` rather than by hand-written rules.

```
TestL2PeeringOnARealKernel
  baseline, no rules        ns1 -> ns2 REACHABLE
  empty peer set            ns1 -> ns2 DROPPED      <- today's fleet behaviour
  peer elements installed   ns1 -> ns2 ALLOWED
  peer elements withdrawn   ns1 -> ns2 DROPPED again

TestCelldEnsembleFormsAcrossTheBoundary   (CP peered them)
  ns1 -> ns2:8090 reachable = true
  fleet acks HELD for >25s, no degrade

TestNoEnsembleWithoutThePeerAllowlist     (CP peered nothing)
  ns1 -> ns2:8090 reachable = false
  ensemble opens from the bucket, then DEGRADES to bucket acks
```

Both celld nodes reached object storage ONLY through the on-host gateway — a
default route to the bridge address and no NAT, exactly as a sandbox has — and
the application was deployed through it too. The gateway's source binding
refused the deploy until it was run from inside the guest namespace whose
credential it used, which is the binding doing its job.

The pair is what makes either half mean anything: with the allowlist the fleet
tier holds, without it the same two nodes fall back to the bucket.

### And the claim all of it exists for

```
TestAckedWriteSurvivesLosingItsNode

  [host-agent] l2iso: peers reconciled over 1 group(s) (+2/-0 pairs, +2/-0 ips)
  agent's own setPeerGroups + reconcilePeerSets opened the path on a real kernel
  fleet acks holding on both nodes
  acked 200 writes through node A
  SIGKILL node A
  200/200 acknowledged writes survived — survivor reports {"n":200}
```

The writes went through a real Durable Object doing `blockConcurrencyWhile`
around a SQLite read-modify-write, and the survivor was asked over HTTP like any
client would.

This one also closes the last seam. The peer elements were not installed by the
test: they came from **`setPeerGroups` + `reconcilePeerSets`**, the two functions
the heartbeat actually calls, fed the wire shape the control plane actually
produces, shelling out to a real `nft`. Those two had only ever run against a
recorder.

### The complete failure table, and the half that is NOT good news

| what dies | acked | survived | lost | |
|---|---:|---:|---:|---|
| two nodes in ONE microVM (loopback peering) | 2,874 | 1,804 | **37.2%** | one failure domain |
| one node, bucket acks only | 34 | 34 | 0% | but 6 writes/s |
| **one microVM of a cross-VM pair** | 200 | 200 | **0%** | what peering buys |
| **the whole host** (both microVMs) | 200 | 168–197 | **1.5–16%** | 5 samples |

The last row is the one to read twice. `peerGroupsForHost` groups by `host_id`,
so two peered cells are two microVMs on ONE machine — deliberately, because a
bridge is the only path the allowlist can open. **Peering protects against
losing a microVM or a process. It does not protect against losing the box.**

When the box goes, what is left is whatever reached the bucket, and that is
neither small nor stable:

```
5 runs, 200 fleet-acked writes each, SIGKILL to BOTH nodes
  lost 6 (3.0%)  lost 30 (15.0%)  lost 3 (1.5%)  lost 32 (16.0%)  lost 32 (16.0%)
```

The variance is the finding rather than noise: a fleet ack returns as soon as
the PEER has the write on disk, and the bucket is behind by whatever has not
been uploaded yet, so where the kill lands in the LTX segment cycle decides the
number.

So the honest one-line summary of this design is: **an acknowledged write
survives losing a microVM, and up to ~16% of them do not survive losing the
host.** Anything stronger needs peers on DIFFERENT hosts, which this allowlist
cannot reach — a bridge spans one machine — and is therefore a different piece
of work rather than a tuning parameter.

### What is still unproven

The dev HOST specifically: real microVMs, the CP's own heartbeat, and the
agent's own 60s tick, rather than the same code driven from a test.

## A caveat on every measurement above, and what it cost

Until 2026-08-29 the live tests never deleted their bucket prefixes. Each run
inherited the previous run's fleet state, so every ensemble in every result
above formed **WARM** — against a prefix that already held `fleet/peer-auth.json`
and a node registry.

That is not what a real cell does on first boot, and it hid a test bug. The
ensemble check scanned the WHOLE node log for the degrade line, so a transient
`gray follower` during formation counted the same as a tier that never
recovered. Warm prefixes rarely produce that transient; cold ones routinely do.
The moment cleanup was added, `TestCelldEnsembleFormsAcrossTheBoundary` failed
on a line printed 20 seconds before the window it claims to measure — while the
tier it was measuring had held fleet acks for the full 25 s.

The two tests ask different questions and now use different windows: unpeered
asks "does it degrade at all" and reads the whole log, because with no path to
the peer the degrade IS the formation. Peered asks "does it stay up", and only
what happens after the ensemble opens can answer that.

**Re-measured cold, after the fix, all of it holds.** 200/200 acknowledged
writes still survived a SIGKILL of the acking node on a prefix that started
empty, fleet acks still held >25 s across the namespace boundary, and the
unpeered case still degrades to bucket acks. Nothing above needs revising —
but it was measured on a warm prefix when it was first written, and that was
not stated, because it was not known.

### And the leftovers

380 objects across 14 abandoned prefixes, sitting in `orgs/` — the namespace
production cells will occupy. Removed, and `liveOrg` now mints the prefix and
registers its deletion in the same call, so there is no way to get one without
also arranging for it to go away. The same rule the host interfaces already
followed, applied to the bucket: a live test hands back what it borrowed.

## The agent's own ceiling, which is not the control plane's

`peerGroups.ts` caps membership at 8, and a host's groups by what they cost the agent: an element budget of 4096 (half the agent's 8192, costed 2·n·(n−1)) and 512 groups, shared round-robin across orgs. That cap is a POLICY
decision about what peering should mean. It is not a limit on what this host
will spend, and the agent does not get to assume the CP applied it — a
regression there, or a CP newer than the agent, arrives as a number.

Peer elements grow n², measured:

| members | elements | build time |
|---:|---:|---:|
| 8 (the CP's cap) | 112 | 25 µs |
| 64 | 8,064 | 2.6 ms |
| 256 | 130,560 | 53 ms |
| 1024 | 2,095,104 | 928 ms |

The last figure is the time to BUILD the list, before `nft` has seen a byte of
it. And the loop that spends it is the same one that maintains ANTI-SPOOF for
every sandbox on the host. So an implausible peer group does not merely break
peering for one org — it stalls source validation for every other tenant on the
box, cell or not. That blast radius is why there is a ceiling here rather than
trust in the sender.

`maxPeerElemsPerHost = 8192` is 2x the CP's element budget (4096), so a
legitimate widening of policy will not trip it.

Two details that matter:

- **Cost is counted after resolution.** A group naming 4,096 sandboxes that
  live on other hosts costs this host nothing, and is not dropped on the
  strength of its own claim.
- **Truncation drops WHOLE GROUPS.** Half a group is an allowlist nobody
  designed, and celld reacts to a peer it cannot reach by reconfiguring its
  ensemble. Dropping the group entirely puts that org on bucket acks — slower,
  correct, and the state every org is in today.

It logs loudly, every beat it stays true. An allowlist that silently authorises
less than it was told to is the kind of thing that gets diagnosed as "celld is
slow" for a week.

## The control plane's read had nothing to stand on

`peerGroupsForHost` runs FLEET-WIDE every 10 seconds:

```sql
WHERE deleted_at IS NULL AND state='running' AND runtime='cell' AND host_id IS NOT NULL
```

No index covered `runtime`. Measured on 200,000 sandboxes with 20,000 live and
**zero cells — which is every fleet today** — Postgres fell back to
`sandboxes_created_idx`, walked all 20,000 live rows, filtered every one of them
out, and returned nothing:

| | buffers | time |
|---|---:|---:|
| before | 2,855 | 8.419 ms |
| after (`sbx_cell_peers_idx`) | 1 | **0.011 ms** |
| after, with 400 real cells | 293 | 0.114 ms |

765x, and the index is 40 kB against a 21 MB table because it is partial on all
three predicates — it is EMPTY until a cell actually runs.

It ships as `apps/api/migrations/2026-08-29-cell-peer-group-index.sql`, NOT as a
drizzle migration. `sandboxes` is a hot table, and `src/db/lint-migrations.ts`
refuses a plain `CREATE INDEX` on one inside the transactional migrator: the
build holds a lock that blocks writers for its whole duration, and
`CONCURRENTLY` is illegal inside a transaction. That directory is applied by
psql outside any transaction. **Apply it after `db:migrate` and before the
deploy that turns the cell runtime on** — until then the read still returns
correct rows, just slowly.

For scale, `sbx_template_id_idx` exists in this schema because a comparable
query at 2,405 buffers / 7.96 ms was **54% of all DB time** in production. This
one was worse, ran every 10 seconds, and returned no rows at all. The caching in
`peerGroups.ts` bounded how OFTEN it ran; it could not make the scan cheaper.

## What "fleet acks held" has to mean, and what it meant instead

The boundary test asserts the property this whole feature exists for: with the
allowlist in place, celld's ack tier stays on FLEET acks rather than falling
back to the bucket. Two things about how it measured that were wrong, and the
bucket cleanup above is what exposed them.

### It only ever probed one direction

`liveCanReach` went ns1 -> ns2 and nothing else. The peer datapath is a set of
ORDERED pairs — `DesiredPeerElems` emits (a,b) and (b,a) separately, precisely
because each direction is authorised on its own — so a one-way probe cannot
tell a peered path from a half-peered one.

It mattered because the node that failed was the other one: node B evicted node
A as a `gray follower`, while the test cheerfully logged
`ns1 -> ns2:8090 reachable = true`. The direction that failed was the one
nothing looked at.

Now probed both ways, and the answer is unambiguous: **the path is open in both
directions in every run**. The allowlist and the datapath are correct. Whatever
the ack tier was doing, it was not the fence.

### It called a formation transient a collapse

The degrade check scanned the whole log for `acks ride the bucket`. On a cold
prefix a node that briefly cannot reach a peer it has not finished announcing
itself to logs exactly that line, and then recovers. Warm prefixes — which is
what every earlier measurement ran on — rarely produce it.

Narrowing the scan to "after the ensemble opened" was not enough either: the
transient happens shortly AFTER both nodes report fleet acks enabled.

The question the test actually wants answered is whether the tier is UP, so
that is what it asks now: after the sustained hold, **the last thing each node
said about its ack tier must be that it is on**. A transient that recovered
leaves the enable last; a tier that genuinely collapsed leaves the degrade last.
A recovery is still reported, as a NOTE, because a transient that starts
happening every run is worth seeing before it becomes a collapse.

### Measured

With the corrected assertion, the default 25 s hold, and the same predecessor
test that used to precede the failures: **6 runs, 6 passes**. Under the old
assertion the same arrangement failed roughly one run in three.

So the honest statement is narrower than "the tier is flaky" and narrower than
"nothing was wrong": the tier takes a recoverable transient on a cold prefix,
the datapath is symmetric and correct, and the test was reporting the transient
as a durability failure. `PT_CELL_HOLD_S` extends the observation window if this
ever needs characterising again.

## The node id was unique per host, and the fleet is per org

`celld-boot.sh` derives its node id from the guest address, and said doing so
made fleet-wide uniqueness "automatic". It did not, and the comment saying so
sat directly above the paragraph explaining why a collision is expensive.

Guest addresses are unique per **host**. `allocIP` is a per-agent, in-process
pool over `10.42.0.0/16`, and `ipOffset` defaults to `0` — so every host starts
at `10.42.1.1` and hands out the same addresses in the same order. The first
cell on host A and the first cell on host B are both `10.42.1.1`.

The celld fleet registry is per **org**, in the shared bucket prefix, and spans
every host. So one org's two cells, placed on two hosts by an ordinary
scheduling decision, both register node `10-42-1-1-0`.

The boot script names the consequence itself, two paragraphs up: nodes with a
colliding id evict each other as gray followers, fleet acks collapse to bucket
acks, and every durable write goes from **~4 ms to ~165 ms** — with only a WARN
in the log. That is the 36x regression, reached without any misconfiguration at
all. Note the shape: this is NOT the same failure as an unreachable advertised
address, though it produces the same `gray follower` line — which is precisely
why that line needed the correction recorded earlier in this file.

The host now sets `CELLD_NODE_PREFIX` from the **sandbox id**, which the control
plane guarantees unique over exactly the scope the registry spans
(`cellNodePrefix`, sanitised to `[A-Za-z0-9-]` and bounded, because the value
becomes a node id and lands in bucket keys and log lines). The guest-address
fallback stays for running the script outside Platinum, where there is one host
and the collision cannot arise.

`test/boot_test.sh` had a case named "node id derives from the guest address, so
two sandboxes cannot collide" — asserting the very guarantee that does not hold.
It now proves the real property instead: two hosts handing out the SAME guest
address still produce distinct node ids.

## A fleet is per ORG. Peering is per HOST. That mismatch is fine, and here is why

**Correction (2026-10-20): it is fine for ACKS, not for REQUESTS.** Everything
below measures the log tier, which re-forms around an unreachable member. But
celld also forwards every Durable Object, KV, D1, queue and workflow call to the
node that OWNS it, at its advertised guest address, and a node on another host
cannot reach that address at all. On dev, `verify/workers-parity/fleet.sh` put
a Worker's third cell on a second host: it failed every KV, D1 and DO check with
`owner unreachable`, and queue messages sent through it were never delivered.
So the control plane now keeps a Worker's live cells on ONE host
(`apps/api/src/workerFleetHost.ts`): the first is placed freely, every later one
where the others run, and a full host refuses the create instead of splitting
the Worker. The fleet in the measurements below is a fleet the CP no longer
builds.


celld discovers fleet members by listing `orgs/<org>/nodes/` — measured from a
live run, and there is no host component in that prefix. The peer allowlist only
ever opens paths between sandboxes **on one host**, because a bridge drop is the
only thing it can lift. So an org whose cells the scheduler places on two hosts
gets ONE fleet whose members cannot all reach each other.

That looked like it might be fatal. `TestNoEnsembleWithoutThePeerAllowlist`
already shows what an unreachable member does when it is the ONLY peer: the
ensemble opens from the bucket and degrades to bucket acks, ~4 ms becoming
~165 ms. If an unreachable member dragged down the reachable ones too, cross-VM
peering would only pay off when an org's cells happened to land together — and
nothing makes them land together.

**Measured, three nodes, one org: it does not.** A and B peered on this host, C
registered in the same fleet and deliberately unreachable, standing in for a
cell on another host:

```
A: ensemble open  epoch=1  members={"xh-b","xh-c"}
A: DEGRADED       epoch=1  why="gray follower xh-c evicted"
A: ensemble open  epoch=2  members={"xh-b"}          <- fleet acks, held

B: ensemble open  epoch=3  members={"xh-a","xh-c"}
B: DEGRADED       epoch=3  why="gray follower xh-c evicted"
B: ensemble open  epoch=4  members={"xh-a"}          <- fleet acks, held

C: ensemble open  epoch=1  members={"xh-a","xh-b"}
C: DEGRADED       epoch=1  why="correlated member stall; suspecting ourselves"
```

celld **re-forms**. It evicts the member it cannot reach, opens a new epoch with
the ones it can, and fleet acks continue between them. The isolated node falls
back to bucket acks for itself, which is correct — it has no peer.

### That was one run. Here is the measurement.

The paragraph above was written from a single passing run and stated more than
one run supports — a later run showed node A evicting the peer it CAN reach,
forming with the one it cannot, and ending on bucket acks. So it was measured
properly: six clean runs, requiring the peered pair to be up TOGETHER and hold
for 30 s inside a 150 s window, which an oscillation cannot satisfy.

**6 of 6 converge**, and the transitions show the same shape every time:

```
A: open epoch=1 members={"xh-b","xh-c"}
A: DEGRADED     why="gray follower xh-c evicted"
A: open epoch=2 members={"xh-b"}              <- converged, held

B: open epoch=1 members={"xh-a","xh-c"}
B: DEGRADED     why="gray follower xh-c evicted"
B: open epoch=2 members={"xh-a"}              <- converged, held

C: open ... members={"xh-a"} -> evicted -> members={"xh-b"} -> evicted -> ...
```

So: **the peered pair converges on each other and holds fleet acks. The
unreachable node never settles and stays on bucket acks** — which is right, a
cell with no reachable peer is exactly what bucket acks are for.

Evicting the unreachable member is not a fault on the way to this, it IS the
mechanism. `logic/log_tier.rs` is write-all/ack-all: an ensemble containing a
member that cannot append can never satisfy `ack_fleet_allowed`, so the
eviction backstop removing it is what lets the rest form a working ensemble.

**And the run that failed is explained by the same file.** Write-all means one
slow append degrades the tier, and the backstop is 400 ms. That run was inside a
full suite, with CPU contention from the tests before it; node A evicted its
REACHABLE peer because B's append missed the budget, then tried C, then evicted
C. Under load, evictions get more frequent and convergence takes longer — the
test judged too early to see it recover.

What that leaves, stated exactly:

- Two cells peered ON ONE HOST hold fleet acks. Measured many times over.
- An org's cells MAY span hosts. The co-located ones converge and hold; a lone
  cell elsewhere runs on bucket acks. 6/6.
- Convergence is not instant and is slower under load. Anything judging the tier
  must allow for that, or it measures scheduling noise.
- Not established: behaviour with many hosts or larger ensembles. Given
  write-all, more members is strictly worse, so that is the direction to be
  careful in.

### And it explains the transient

The degrade-then-reopen above is the SAME shape as the transient that made the
boundary test flap: open with everyone, evict who cannot be reached, reopen at a
new epoch. It is not a fault, it is formation — which is exactly why that test
now asks whether the tier is up at the END rather than whether it ever dipped.

Note also a second degrade reason, distinct from `gray follower … evicted`:
`correlated member stall; suspecting ourselves`, which is what a node says when
it is the one that cannot reach anybody. Three causes now produce a degrade, and
they mean different things — see the correction earlier in this file.
