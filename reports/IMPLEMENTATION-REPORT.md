# Unified Volumes — implementation report

Branch `codex/unified-volumes` · worktree `/Users/allenabraham999/pt-unified-volumes`
Base `origin/main` @ `e724b5a5` · 60 commits · 169 files · +61,272 / −222

**This is not production-ready, and no part of this report claims it is.** Section 9
lists every guarantee that remains unimplemented or unverified.

---

## 1. What was built

One customer-facing **Volume**. A customer supplies a name and a capacity in GiB;
everything else — which engine serves it, which host it lands on, whether it is
pinned — is an internal property they neither choose nor see.

| Layer | What changed |
|---|---|
| Product API | `kind`, `placement`, `capacity`, `consistency`, `durability` on every volume; `GET /v1/volumes/limits` |
| Capacity policy | `limits.volume_capacity_max_gib` (default **5**), persisted, admin-editable, server-enforced, audited |
| Durability | `POST /v1/volumes/:id/barriers`, `GET /…/barriers/:id`, `GET /…/sync` |
| Dashboard | one create form (name + capacity), no type picker; legacy badging; file panel; plain-language placement |
| Admin | capacity settings panel writing through the existing audited config route |
| Storage nodes | registry, `stok_` enrollment, plan approval, heartbeat, topology, placement, drain, stale watch |
| Storage agent | GET-only read accelerator, fail-open, generation+ETag cache validity |
| Installer | device **and** directory mode, secret-free, two-phase |
| Metadata backup | authoritative dump + checksum + read-back verification, freshness watch |
| Benchmark | durability-rung harness that refuses mismatched comparisons |

## 2. The architecture decision, and why it reversed

The brief's preferred design was Lix for synchronisation and durable persistence.
It was investigated, then rejected on evidence (`reports/lix-readiness.md`), and a
replacement was proposed (`ADR-001`), red-teamed, blue-teamed, and **also rejected**
(`ADR-002`).

Three verified facts decided it:

1. **A total loss of the storage node loses nothing today.** Metadata is on Scaleway
   *managed* Postgres; objects are on Scaleway S3. Neither is on any host.
2. **Every acknowledged write is already synchronously S3-durable**, because the
   mount runs with `--writeback` off. `close()` implies S3 acceptance.
3. **Compute-host caches are already bounded** at 4 GiB per host.

ADR-001 would have moved the object tier onto one non-replicated box and acked on
local fsync. That downgrades an acknowledged write from `s3-durable` to
*staged-on-one-machine* and **creates a single point of permanent data loss that
does not exist today**. It buys latency by spending durability.

Measured floor for that trade, on the storage node's own disk: a 4 KiB write
returns in **59 µs** unsynced and **~3.7 ms** fsynced — a **765× gap between
"written" and "durably written" on the same device.** Substituting the first for
the second is exactly how an async local ack is made to look fast against a
synchronous remote durable write.

**Decision: keep S3 authoritative, change nothing in the data plane.** A storage
node is at most a disposable read accelerator holding no authoritative state.

Also corrected: an earlier claim that JuiceFS cannot be NFS-exported was **wrong**
— a mount can be exported by kernel nfsd. It was re-evaluated first-class and
rejected for a different reason: a hard mount turns node loss into a fleet-wide
D-state hang that wedges every guest on the host, where the object path has no
D-state anywhere. It is retained as a benchmark upper bound.

## 3. Where bytes live

```
sandbox guest
  └─ mount -t virtiofs ptsv-<hash>      per-attachment virtiofsd
       └─ bind-mount of /orgs/<org>/volumes/<vol>/live
            └─ host-wide JuiceFS FUSE mount   (4 GiB bounded cache)
                 ├─ metadata → Scaleway MANAGED Postgres  (verify-full TLS)
                 └─ objects  → Scaleway S3
```
A **local** volume instead is a sparse ext4 image attached as virtio-blk `/dev/vdX`,
and it pins its sandbox to one host.

## 4. The contract, as the product states it

`durable: on-close` · `buffered: not-observable` · `replicated: **unavailable**`

`replicated` is reported as a *state*, never as `0` and never omitted. A barrier
receipt names what it covers, what it excludes (page-cache bytes; anything closed
after `accepted_at`), and what it does **not** imply — including, verbatim, that
*a database data directory on a shared volume is not made crash-safe by this
receipt*.

The barrier performs **no host round trip and reads no bytes back**. It attests
over machine-reported state and says so in `covers.verified_by`. Timeouts,
unreachable hosts and binding mismatches settle to `uncertain` — never `failed`,
never `settled`.

**Measured, not asserted:** two hosts appending to one file lost **71 of 200
writes (35.5%) with 2 torn lines**. The same test with one file per writer lost
nothing. Advisory locks do not cross virtio-fs. The documentation is accurate and
the product must keep refusing to imply otherwise.

## 5. Evidence

| Artifact | What it proves |
|---|---|
| `evidence/acceptance-two-host.md` | 13 cases on real hardware, both hosts |
| `evidence/barrier-live.md` | barrier settled over 3 live RW attachments |
| `evidence/storage-node-enrollment.md` | phase 1 works; phase 2 blocked and why |
| `evidence/fio-midday-baseline.md` | the 765× durable-vs-written gap |
| `evidence/k6-api-read-ladder.md` | 1/4/16/32 VU ladder, 0% errors |
| `reports/ADR-00{1,2}`, `RED-TEAM-001`, `BLUE-TEAM-001` | the decision and its adversarial review |
| `verify/juicefs-meta-restore/` | a metadata restore actually executed |

## 6. Results

**Two-host acceptance — 13/13.** Volume survives sandbox deletion with an identical
SHA-256; cross-host visibility ~2 s; cross-host attach of a pinned volume refused
`409`; placement follows a pinned volume automatically.

**k6 read path** — peak ~4,721 req/s at 16 VUs; at 32 VUs throughput falls to
4,230 while p99 goes 10 ms → 31 ms. That is the sustainable-capacity knee.

| VUs | p50 | p95 | p99 | req/s | errors |
|---:|---:|---:|---:|---:|---:|
| 1 | 0.46 ms | 0.80 ms | 1.13 ms | 2 258 | 0% |
| 4 | 0.94 ms | 2.05 ms | 3.95 ms | 3 801 | 0% |
| 16 | 3.13 ms | 7.01 ms | 10.01 ms | 4 721 | 0% |
| 32 | 6.61 ms | 16.43 ms | 31.49 ms | 4 230 | 0% |

**Storage path**: 226 ms per cross-host open-append-close at D3, including
control-plane exec overhead — an upper bound, not an isolated storage measurement.

## 7. JuiceFS vs Lix

**The head-to-head latency table is `NOT MEASURED`, by design.** A Lix volume can
honestly claim only `close_implies: D0`, unverified; JuiceFS acknowledges at `D3`.
The harness's `assertComparable()` throws on a rung mismatch; it was probed
independently and was not bypassed.

Lix, measured on real hardware: a volume dies at **~60 MiB** regardless of file
shape on a disk with 879 GB free; one object above ~48 MiB makes a repository
**permanently unopenable**; a server-backed volume is **destroyed at 350 files**;
a locally acknowledged write was **absent from the server in 5 of 5 SIGKILL runs**;
two replicas writing one file **silently discarded one side**; `syncHealth()`
reported `running` with the server completely down. Throughput 0.11 MiB/s.

Lix's genuine strength is a real per-volume commit log — history, checkpoints,
restore-to-commit, branches, merges. That is better than anything the JuiceFS
backend offers and is the only reason to keep the branch.

**Verdict: experimental evaluation only.** The 350-file replica wedge, not
latency, is what ends it.

## 8. Defects found by running it, not by reading it

1. **The approval guard was blind.** `inventoryDeviceBlockedReason()` answered
   "not blocked" for **every device including the OS disk**, because the structured
   facts it reads were absent from the installer's payload. A schema error masked
   it; fixing that error naively would have exposed it. Next step on that path is
   `mkfs`.
2. **The control plane's own generated install command could never have worked** —
   the token read rejected input with no trailing newline, which is exactly what
   `printf '%s'` sends.
3. Three more enrollment contract breaks: `--listen-port` unknown to the installer;
   http-to-tailnet refused; `100.64.0.0/10` not matched by Python's `is_private`,
   so the only reachable address classified as public.
4. **A lost-write scare that was not one.** 137 of 200 lines looked like silent
   loss; it was the test client timing out mid-loop. A re-run with a longer timeout
   wrote 200/200. Recorded because a scary number is not a defect until it survives
   a re-run.
5. A leaked `fuse.ptlixfs` test mount left on the storage node, polluting its
   filesystem inventory. Removed.

## 8b. Defects fixed after the matrix ran

**D1 — a Local Volume attached at sandbox create could never be detached.**
The cold-boot `--disk` builder omitted the Cloud Hypervisor device id that
`detachVolume` removes by, so `remove-device` answered *"Failed to find device
corresponding to the given identifier"*. Detach returned `202 detaching` and
never settled; the volume stayed `attached` for ever, every other sandbox got
`409`, and the only escape was deleting the sandbox. The id now has one
definition shared by attach, detach and the cold-boot builder, pinned by a test.
**Verified on hardware**: detach returned `200 available`, and a different
sandbox then took the volume and read identical bytes (`255d2a90f2b151bf`).

**D3 — a live-attachment collision surfaced a raw Postgres index name out of a
`500`.** Reachable after an abrupt guest death, when the volume already reads
`available` while its attachment row is still live. It now answers the same
`409` as every other conflict on that route; the local, shared and create-time
paths already did, the JuiceFS attach did not.

**D2 — an attachment row orphaned after an abrupt VM death.** Root cause is one
line: `hosts.ts:3448`, the synthetic CH-death handler, releases the volume's
projection but never its attachment row, so a volume read `available` while
carrying a live attachment and the next attach hit the index instead of the
volume. `reconcileOrphanedVolumeAttachments()` now settles such a row on durable
evidence only — a terminally deleted sandbox, or one whose lease the control
plane has ALREADY published as free. It reads no heartbeat, so absence is never
its input; it takes the attach path's own lock order; and it enqueues no host
command, because the VM is gone. JuiceFS rows are excluded: the host still holds
their export. 10/10 tests.

**D4 — a delete parked for recovery was invisible and unrecoverable.** It parked
with no error the owner could see, no retry that worked and no operator route,
while still holding an organization volume slot; three had to be cleared by hand.
The volume now reports that it is awaiting operator attention in product words
that name no engine, and an operator resolves it by stating which outcome they
assert — the namespace is gone, or it is still there — because guessing between
those two orphans a live namespace. The slot stays held deliberately: a park
means the outcome is unknown, so freeing it would let a replacement be created
alongside a namespace that may still hold bytes. The cap bounds capacity, not
intent — so the cap error now says how many slots are held and that retrying
cannot free them. 13/13 tests.

## 8c. Test isolation

Run file-by-file, the volume, barrier and storage-node suites are **151 pass /
0 fail**. Run together in one process they report 5 failures: the storage-node
catalogue assertions see another file's state. That cross-contamination is
pre-existing — `apps/api/scripts/test-isolated.sh` exists for it — and is not
caused by this work. Quoting only the clean number would be misleading, so both
are recorded.

## 9. Not done, not verified, not claimed

**Blocking a production claim:**
- **No replica tier.** Single region, single bucket. `replicated: unavailable`.
- **Storage-node phase 2 is not implemented.** The agent serves plain HTTP with no
  TLS in its code at all, while the installer advertises https and the CP requires
  it. Behind that: no `binary_url`/`binary_sha256`, no `upstream_endpoint`, and **no
  per-node object-store credential issuance**.
- **Storage-node scaling is unproven** — add/drain/kill/recover of a *storage
  node* needs enrollment phase 2, which is blocked on the agent having no TLS.
  Withheld. (Compute-tier scaling IS proven — see `evidence/horizontal-scaling.md`:
  drain sent 4/4 new placements to the surviving host and evicted nothing, a host
  loss left the volume readable and writable from the other host, and the
  recovered host took 4/4 placements with no data loss across the cycle.)
- **A second bug at `hosts.ts:3448`, reported not fixed**: it releases the Local
  Volume lease of a sandbox the API still treats as restartable, contradicting
  the rule `reconcileTerminalLocalVolumeLeases` states. Reversing it would strand
  volumes.
- **A user-visible behaviour change from the D2 fix**: a recovered `failed-start`
  sandbox now boots WITHOUT its volume, where before it booted with a disk the
  control plane had already advertised as free. The new outcome is the consistent
  one; recovering that data now means re-attaching explicitly. Needs a doc line
  before it ships.
- **Scaleway RDB backup/PITR unverified.** Metadata RPO is 6 h on dumps alone.
- **35.5% write loss on contended append** is inherent to virtio-fs dropping
  advisory locks. Documented, not fixed.

**Present but limited:**
- The file browser **cannot work without a running sandbox** on shared volumes
  (`409 juicefs_direct_file_api_unavailable`).
- Checkpoints and branches are unavailable on this rig (`juicefs_snapshot_v=0`,
  `juicefs_git_v=0`).
- The barrier's exclusion of post-`accepted_at` writes is proven structurally, not
  yet by timed real I/O.
- The drizzle snapshot chain is broken repo-wide and predates this work.

## 10. Toward a V0

1. Make the UI refuse database-on-shared-volume outright — the 35.5% figure is a
   data-loss incident waiting to be filed.
2. Verify RDB PITR. Cheap, and it moves metadata RPO from hours to minutes.
3. Ship the sandbox-less file browser, or cut it from the V0 promise.
4. Finish storage-node phase 2 (TLS first), then demonstrate add/drain/kill/recover.

Private beta with an explicit "not for databases" contract is plausible after 1–2.
Fully public wants the replica tier.
