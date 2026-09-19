# Failure and recovery matrix — executed on the live rig

Run 2026-09-19 against the local control plane on `:3082` (database `pt_unified_volumes`)
driving two compute hosts: `allen-metal` (`host_01M29CPNJSJM87TW9XWARFRX18`, fr-par-1) and
`em-trusting-jang` (`host_01M29CNQSN8H17FSG8H0S2857Q`, fr-par-2). Shared Volumes are JuiceFS
(`platinum-dev-juicefs`, adopted, never formatted); Local Volumes are sparse ext4 on virtio-blk.

Harness: `verify/unified-volumes-bench/failure/run-failure-matrix.sh --runid <id>`. It refuses to
start without a runid, names everything `uvfail-<runid>-*`, records every pre-existing volume and
sandbox before it starts, and re-checks them at the end. Every run in this document ended with
**FOREIGN RESOURCES UNTOUCHED**: the four sandboxes and two volumes that were on the rig before I
started were in the same state after.

Run ids behind each row: `fr21` (1, 2, 3, 3b, 4, 7, 7b, 9, 11, 13), `fr05` (5), `fr06c` (6),
`fr08` (8), `fr10b` (10), `fr10` (12).

## Results

| # | Case | Expected | Observed | Verdict |
|---|---|---|---|---|
| 1 | Sandbox stop → start | `docs/volumes.md`: "Attachments survive sandbox stops and starts" | `stopped` → `running`, `/dev/vdb on /mnt/data type ext4 (rw,relatime)`, sha256 `420c3a9b…` unchanged | **PASS** |
| 2 | Sandbox deleted, volume survives | `docs/volumes.md`: "Deleting a sandbox keeps the volume data" | volume back to `available` **1 s** after the delete returned; re-mounted in a new sandbox, sha256 identical | **PASS** |
| 3 | Last attachment removed | "After detaching, you can attach the volume to another sandbox" | detach `200 {"state":"available"}`, `attachment_count` 0, guest lost the mount, re-attached to a *different* sandbox on the same host, sha256 identical | **PASS** |
| 3b | Same detach, volume attached at sandbox **create** | identical to case 3 — the docs describe one detach | `202 detaching`, guest unmounted, volume still `attached` after 150 s, attachment row carries `ch remove-device … Failed to find device corresponding to the given identifier`, a fresh sandbox asking for the volume gets `409` | **FAIL — defect D1** |
| 4 | Detach while a writer is mid-write | "Close files … If the volume is busy, stop the processes using it and retry"; ADR: detach fences guest fds, *then* removes the backend | writer live (6032 → 11888 lines), detach `200` in 11 s, volume `available`; after re-attach seed sha256 unchanged, 31 480 lines in the interrupted file, **0 malformed**, 0 `EXT4-fs error` | **PASS** |
| 5 | `platinum-host-agent` restarted under a live attachment | ADR: "running VMs continue … bounded background recovery re-adopts only kernel- and identity-proven mounts" | agent `active` again, attachment `attached`, guest mount intact, sha256 unchanged, every sandbox on that host kept its state | **PASS** |
| 6 | Control plane killed and restarted mid-operation | operation converges, no duplicate side effect | host logged `complete LOST after retries`; volume converged to `available` after **324 s** of the control plane's own sweep; retry with the same key returned the **same id** throughout; exactly 1 volume | **PASS** (see "slow convergence" below) |
| 7 | Guest killed abruptly (SIGKILL on Cloud Hypervisor) while writing | Local Volume is POSIX ext4: fsync'd data survives, unsynced data is not promised, no corruption | sandbox → `failed-start`; after remount the fsync'd file still had sha256 `548ac43d…`; **0** of 26 800 unsynced appended lines survived; 0 malformed lines; 0 `EXT4-fs error` | **PASS** |
| 7b | Control-plane view while that VM is dead | `state` and `attachment_count` are one coherent answer | volume reads **`available` with `attachment_count` 1**; an attach on that reading returns **`500`** with a raw Postgres index name | **FAIL — defects D2 + D3** |
| 8 | Brief CP↔host connectivity loss (agent stopped ~30 s) | Postgres is the queue: enqueued work is picked up once when the host returns | attach during the outage `202`, attachment `pending` while down, `attached` on exactly **1** row after the agent returned, guest wrote to the mount; no other sandbox on the host changed state | **PASS** |
| 9 | Volume capacity reached in the guest | ENOSPC, not corruption or a hang | `dd: error writing '/mnt/data/fill.bin': No space left on device`, rc 1 at the 1 GiB boundary; a further 32 MiB write also rc 1 with the same error; filesystem stayed `rw`; canary sha256 unchanged; 0 ext4 errors | **PASS** |
| 10 | Inode quota exhaustion | a countable ceiling gives a clean error, not corruption or a hang | stopped after **1998** files against a 2000-inode quota: `touch: cannot touch '/mnt/shared/inodes/f1998': Disk quota exceeded`; `df -i` showed `2000 1960 40 98%`; canary still read back; deleting one file let a new create succeed | **PASS** |
| 11 | Duplicate create, same `Idempotency-Key` | one volume, not two | 3 creates with one key → the same id, exactly 1 volume; **no** key → `400`; a *different* key with the same name → `409` | **PASS** |
| 12 | Retried attach / detach | converges, no duplicate attachment row | 3 identical attaches → **1** attachment row; 3 identical detaches (`202`/`202`/`202`) → **0** live rows | **PASS** |
| 13 | Recovery sweep after the faults | control plane agrees with the hosts | every volume settled; every Local Volume image found on the host the control plane names and on no other; both host agents `active` | **PASS** |

## Defects

### D1 — a Local Volume attached at sandbox create can never be detached

The detach path removes the block device by the id it set on `add-disk`; the cold-boot path never
sets one. `hosts/host-agent/cmd/host-agent/volumes.go:195,202` hot-attaches with
`path=…,readonly=off,image_type=raw,id=vol_<volumeID>` and `volumes.go:352` removes it with
`ch-remote remove-device vol_<volumeID>`. The boot-time builder,
`hosts/host-agent/cmd/host-agent/main.go:6108` `diskSpec()`, emits
`path=…,readonly=off,image_type=raw,num_queues=…,queue_size=256` — **no `id=`** — so Cloud
Hypervisor assigns an internal id and `remove-device` can never match.

Reproduction (two API calls apart):

```
# works: volume attached to a RUNNING sandbox
POST /v1/volumes {"type":"local","size_gb":1,"sandbox_id":"sbx_…"}   -> auto_attach {"ok":true}
POST /v1/volumes/<vol>/detach                                        -> 200 {"state":"available"}   (7 s)

# never converges: the same volume listed on sandbox create
POST /v1/sandboxes {"volumes":[{"volume_id":"<vol>","mount_path":"/mnt/data","mode":"rw"}]}
POST /v1/volumes/<vol>/detach                                        -> 202 {"state":"detaching"}
```

After the 202 the guest has already lost the mount, but the control plane keeps the volume
`attached` indefinitely (measured 7 min by hand, 150 s in every harness run) with the attachment
row carrying:

```
ch remove-device: exit status 1: ERROR cloud_hypervisor] Fatal error:
HttpApiClient(ServerResponse(InternalServerError, Some(["Error from API",
"The device could not be removed from the VM","Error from device manager",
"Failed to find device corresponding to the given identifier"])))
```

Blast radius: the volume is stranded — guest unmounted, control plane says attached, and any
other sandbox asking for it gets `409 {"error":"volume not available","state":"attached"}`. The
only recovery found is deleting the sandbox, which releases it in ~1 s.

### D2 — after an abrupt VM death the volume reads `available` while its attachment is still live

With the VM SIGKILLed and the sandbox row still present (`failed-start`), `GET /v1/volumes/:id`
returns `state: available` **and** `attachment_count: 1`, and `volume_attachments` still holds a
live row. Measured stable for 30 s+ and it persists until the sandbox is deleted, after which the
row clears in under 6 s. `available` is the signal callers act on, and here it is wrong.

### D3 — that state returns a raw Postgres constraint name as a `500`

An attach issued on the D2 reading:

```
POST /v1/sandboxes {"volumes":[{"volume_id":"<vol>", …}]}
500 {"error":"duplicate key value violates unique constraint
     \"volume_attachments_one_live_rw_per_legacy_volume_uq\"","code":"internal"}
```

A conflict with a live attachment is a `409` elsewhere in the same route (case 3b returns exactly
that). Here the partial unique index is reached instead, and its name and the raw driver message
are handed to the API client.

### D4 — a Shared Volume delete parked for manual recovery is invisible and unrecoverable

Three of the shared-volume deletes this session ended `uncertain`. The host reported
`[juicefs] volume.juicefs_delete failed on this host: JuiceFS recovery phase remains unproven`;
after 4 attempts the control plane set `manual_required_at` with `manual_resolution =
namespace_mutation`:

```
jfop_01M2VWYATSNYN6SHVNZ3A6X1XJ | delete | uncertain | vol_01M2VWWVQ7J7XEK313EPGXBWEB | attempt 4 | namespace_mutation
jfop_01M2VWRCQF0YJBZD1SWPKB45BH | delete | uncertain | vol_01M2VWPSZRB9F68521VJAVQETZ | attempt 4 | namespace_mutation
jfop_01M2VWRCNVDWRD5Z7QD733N6V3 | delete | uncertain | vol_01M2VWPSQNS9FQRE7Q6QTYEK8T | attempt 4 | namespace_mutation
```

Parking an ambiguous delete rather than guessing is the documented design. What the owner sees is
not:

- `GET /v1/volumes/:id` → `{"state":"deleting","deletion_error":null,"deletion_completed_at":null}`.
  No error, no manual-recovery signal, forever.
- retrying the delete → `409 {"code":"juicefs_volume_lifecycle_busy"}`.
- the admin JuiceFS surfaces (`apps/api/src/api/admin.ts:631,676`) are read-only; no endpoint
  resolves a parked operation.
- each parked volume keeps consuming the org's JuiceFS volume slot. After three, creating a fourth
  returns `409 {"error":"organization has reached its 5 JuiceFS volume limit"}`.

**Three such volumes are still on the rig.** No endpoint would remove them. All three are mine
and I did not hand-edit the rig database to clear them:

```
uvfail-fr09-c11vol      vol_01M2VWPSQNS9FQRE7Q6QTYEK8T   deleting
uvfail-fr09-c12shared   vol_01M2VWPSZRB9F68521VJAVQETZ   deleting
uvfail-fr10-c12shared   vol_01M2VWWVQ7J7XEK313EPGXBWEB   deleting
```

## Slow convergence after a control-plane outage (case 6, not filed as a defect)

Stopping the control plane for ~10 s between a JuiceFS create's dispatch receipt and the host's
completion loses the completion: `allen-metal` logs
`complete LOST after retries cmd=… op=volume.juicefs_create: Post "http://…:3082/internal/…/commands/complete"`.
Nothing is lost or duplicated — the control plane's own sweep finishes the operation and the
retry with the same `Idempotency-Key` returns the same volume id the whole time — but recovery
took **337 s** and **324 s** on two runs. A caller polling a create has no way to tell that
`pending` now means "wait five more minutes"; that is a documentation and observability gap, not
a correctness one.

## Things that looked like defects and were not

- **Case 9 first read as "no ENOSPC at all"**: `dd … | tail -3; echo rc=$?` captured `tail`'s exit
  status, so a fill that really did hit `No space left on device` reported `rc=0`. Harness bug.
  Separately, `echo after > /mnt/data/after.txt` succeeding on a 100%-full ext4 is not a bug
  either — the guest is root and ext4 reserves 5% for it.
- **Case 10 first read as "the inode quota did not bind"**: the probe used `: > file`, and `:` is a
  POSIX *special builtin*, so the redirection failure made the guest's `dash` exit outright and
  swallowed the whole script's stdout. The quota had bound at 1998/2000 the entire time. Harness bug.
- **Case 7's first attempt refused to kill anything**: `pgrep -f` matched the ssh command carrying
  the pattern as well as the VM, so the "exactly one process" gate fired. Correct refusal, wrong
  count — the selector now requires `/usr/local/bin/cloud-hypervisor` as argv[0] and re-reads
  `/proc/<pid>/cmdline` before signalling.
- **Case 3's first attempt returned `409 volume on different host`**: a Local Volume is host-pinned
  and there is no way to pin a *sandbox* to a host through the public API. The harness now creates
  three sandboxes (two hosts, so two must share one by pigeonhole) and places the volume beside one
  of the pair.

## Not run, and why

- **Host reboot or power loss on a compute host.** Both hosts carry sandboxes belonging to another
  workload. A reboot is not reversible within this run's blast-radius budget. Case 8 gets the
  CP↔host partition with a `systemctl stop` that is guaranteed to reverse.
- **iptables/firewall partition between control plane and host.** Same outage shape as case 8 with a
  worse failure mode if the rule outlives the run. Not attempted.
- **JuiceFS metadata (Scaleway managed Postgres) or S3 outage.** Shared by the whole dev rig and not
  reversible from here.
- **Storage host `midday-hot-storage` fault injection.** It is idle and sits in no code path these
  volumes use; nothing this run created is on it.
- **Isolating D4's trigger.** The three parked deletes were all dispatched to `em-trusting-jang`,
  and the two clearest cases were deletes issued in the same second. Concurrency is the obvious
  hypothesis and I could not test it: confirming it needs four shared volumes at once, and the
  parked rows themselves had consumed three of the org's five slots. The defect blocks its own
  reproduction.
- **Detach under a live writer on a *Shared* Volume.** Case 4 covers a Local Volume only. The
  shared equivalent needs an extra JuiceFS slot that the D4 rows were holding.
- **Volume snapshot create/restore under fault.** Outside the matrix as briefed; not attempted.
- **Multi-host concurrent-writer corruption.** Already measured in
  `evidence/acceptance-two-host.md` (35.5% write loss on a shared file, matching the advertised
  `shared_file_writes: "unsafe"`); not repeated here.

## Observation, unverified

`allen-metal:/var/platinum/data/volumes` holds `vol_01M2S9A2VNWEWK6H7A0ZPA4SSY.ext4` (5 GiB) and
three `*.restoring.manifest-{etag,sha256}` stubs dated 2026-09-18 whose volume ids are not in this
control plane's database. They may simply belong to an earlier rig database rather than being
orphans. I did not touch them and did not investigate further.

---

# D1 — FIXED AND VERIFIED ON HARDWARE (2026-09-19)

**Defect.** A Local Volume listed in `POST /v1/sandboxes` could never be detached.
The cold-boot `--disk` builder (`main.go:6108 diskSpec`) emitted no `id=`, while
`attachVolume` sets `id=vol_<volumeID>` and `detachVolume` removes by exactly that
id. `ch-remote remove-device` therefore answered *"Failed to find device
corresponding to the given identifier"*. Detach returned `202 detaching`, the guest
unmounted, the device stayed plugged, and the control plane held the volume
`attached` indefinitely. Any other sandbox asking for it got `409 volume not
available`. The only recovery was deleting the sandbox.

**Fix.** `chVolumeDeviceID()` in `volumes.go` is now the single definition of the
device id; attach, detach and the cold-boot builder all call it. A regression test
pins that it is built exactly once and that the cold-boot loop stamps it on every
volume it appends.

**Verified on `em-trusting-jang` with the rebuilt agent deployed:**

```
volume  vol_01M2VZFZDBFRZFR6W1XHZ1H17Z   (1 GiB, local)
sandbox sbx_01M2VZGJ9624NM40C6YBM47V4H   volume listed AT CREATE — the broken path

in guest   /dev/vdb on /mnt/d1 type ext4 (rw,relatime)
wrote      /mnt/d1/proof.txt              sha256 255d2a90f2b151bf

DETACH  ->  {"state":"available"}   http 200      (previously: 202, then never settled)
volume  ->  state available, attachment_count 0

re-attached to a NEW sandbox sbx_01M2VZHHX3W5GQ73Q22GF8KYM2
read back  hello-d1                       sha256 255d2a90f2b151bf   IDENTICAL
```

Detach is now synchronous and the volume is genuinely released — proven by a
different sandbox taking it and reading the same bytes.

**D2, D3 and D4 remain open** and are unfixed; see their entries above.

---

# D2 — FIXED (2026-09-19)

**Root cause.** `apps/api/src/api/hosts.ts:3448`, the synthetic CH-death handler.
When the agent reports the `cloud-hypervisor` process gone it releases the Local
Volume's **projection**:

```ts
await db.update(volumes).set({ attachedTo: null, state: 'available' })
  .where(eq(volumes.attachedTo, u.sandboxId)).catch(() => {});
```

It never touches `volume_attachments`. That single write is the whole of D2:
`state: available` alongside `attachment_count: 1`. The delete path
(`hosts.ts:4081`) settles both, which is why deleting the sandbox cleared it.

**Fix.** `reconcileOrphanedVolumeAttachments()` settles such a row on durable
evidence only — a terminally deleted sandbox, or one whose lease the control
plane has **already** published as free. Where the lease is still held it matches
nothing, which is what keeps stop→start (case 1) working. It reads no heartbeat,
so absence is never its input; it takes the attach path's own lock order so a
concurrent attach serialises rather than deadlocks; and it enqueues no host
command, because the VM is gone. JuiceFS rows are excluded: the host still holds
their export and `dispatchDeletedSandboxJuicefsDetaches` drives their real detach.

10/10 tests, including one that holds a `FOR UPDATE` on the volume in a second
connection and proves the reconcile blocks on it, and that a rival attach raises
`23505` **before** the pass and succeeds **after** it.

## Two things this uncovered, left deliberately unchanged

**A second bug at the same line.** `hosts.ts:3448` releases the Local Volume lease
of a sandbox the API still treats as *recoverable* (`failed-start` is restartable
via `/start` and `/resize`), which directly contradicts
`reconcileTerminalLocalVolumeLeases`'s stated rule that such a sandbox keeps its
image. Reversing it would strand volumes and is well outside the matrix's scope.
**Reported, not fixed.**

**A user-visible behaviour change.** After the reconcile settles a `failed-start`
sandbox's attachment, a later `/start` boots that sandbox **without** the volume.
Before this change it would have booted *with* the disk while the control plane
advertised the volume as `available` — the double-writer window D2 describes. The
new outcome is the consistent one, but recovering that sandbox's data now means
re-attaching the volume explicitly. This belongs in the docs before it ships.
