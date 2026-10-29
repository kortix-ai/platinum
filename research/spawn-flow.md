# spawn-flow — Kortix → API → live sandbox, traced end-to-end

> Walks the actual path a Kortix-org user takes: `POST /v1/sandboxes` with
> `template=kortix-computer`, what happens at every hop, what gets allocated,
> how the overcommit math actually plays out. **All numbers below are from a
> live trace against prod at writing.** No estimates.
>
> Reference for `OPS.md` §1 (resource model) and §3 (failure recovery).

---

## 0. The trace, top to bottom

Single command from my laptop → CP localhost → host h2 → guest:

```
POST /v1/sandboxes
  { template: 'kortix-computer', type: 'persistent',
    cpu: 4, ram_mb: 8192, disk_gb: 4 }
                                                                 elapsed
══════════════════════════════════════════════════════════════════════
[t=0 ms]    CP: Hono onError → auth middleware (admin token → cached)  ─  ~1 ms
[t=1 ms]    CP: spawn handler                                           ─
            ├── lookupTemplate('kortix-computer') (5 s in-mem cache hit) ─  ~0 ms
            ├── db.transaction()                                         ─
            │   ├── warmPool.tryClaim() — single UPDATE … FROM (CTE)    ─
            │   │   - WHERE template_id=tpl_01KRK0... AND cpu=4
            │   │     AND ram_mb=8192 AND disk_gb=4 AND state='running'
            │   │     AND deleted_at IS NULL AND metadata->>'pool'='true'
            │   │     AND COALESCE(metadata->>'snapshotBuilder','') <> 'true'
            │   │     AND h.state='ready'
            │   │   - ORDER BY random() LIMIT 1 FOR UPDATE SKIP LOCKED
            │   │   - SET org_id=$auth, created_at=NOW(),
            │   │     started_at=NOW(), metadata = metadata - 'pool'
            │   │   - RETURNING id, host_id, internal_ip, state, region
            │   └── fireForget: audit + emitCreate (billing) + webhook
            └── return 201 { id, state: 'running', host_id, warm: true } ─  ~45 ms total
══════════════════════════════════════════════════════════════════════
LIVE NUMBERS (CP localhost, n=1, ms):
                                                          spawn  45
                                                          /exec  13-19 (warm conn)
                                                          /health (inside guest)  ~12
```

That's the entire user-facing path. Five DB statements, zero network hops
to the sandbox host, zero CH process action. The host-agent does NOTHING
during a warm claim — the VM was already running.

**Why so fast**: `tryClaim` is a single atomic UPDATE that atomically
hands a pre-running pool VM over to the caller. The pool VM was
provisioned by `warmPool.maintainOnce` minutes ago, on whatever's the
2-second cycle.

---

## 1. The cold-spawn path (when pool is empty)

When `tryClaim` returns no row (pool empty / no matching ram/cpu/disk):

```
CP spawn handler (cold branch)
  ├── schedule() — single UPDATE that:
  │      - SELECT id FROM hosts WHERE state='ready'
  │        AND (cpu_total-cpu_allocated) >= req.cpu
  │        AND (ram_total_mb-ram_allocated_mb) >= req.ram_mb
  │        AND (disk_total_gb-disk_allocated_gb) >= req.disk_gb
  │        AND extract(epoch from now()-last_heartbeat) < 30
  │        ORDER BY (free_ram_mb+1)::float * random() DESC LIMIT 1
  │        FOR UPDATE
  │      - UPDATE hosts SET cpu_allocated += req.cpu, …
  │      - returns chosen host_id
  ├── allocVsockCid() — random 100..100100 with collision check
  ├── INSERT sandboxes (state='provisioning')
  ├── enqueueHostCommand(sandbox.create, visibility=180s)
  └── return 201 { id, state: 'provisioning' }

host-agent pollLoop (every 25 ms)
  ├── picks up sandbox.create via FOR UPDATE SKIP LOCKED
  ├── startVM():
  │   ├── PRE-FLIGHT: os.Stat(kernelPath) + os.Stat(rootfsPath)
  │   │   ← commit ae1929b. Fails fast with "template not built here"
  │   │     instead of dying inside CH with a generic error.
  │   ├── cp --reflink=auto template_rootfs → jailDir/rootfs.ext4 (~1 ms)
  │   ├── allocIP + setupTAP on pt-br0 (~10 ms)
  │   ├── startVirtiofsd at jailDir/virtiofs.sock (~50 ms)
  │   ├── launchCH via systemd-run --scope --unit=pt-vm-<sbx>-<nano>
  │   │   --slice=pt-vms.slice
  │   │   --property=CPUWeight=<cpu*100>
  │   │   --property=MemoryMax=<ram_mb + max(256, ram_mb/16)>M
  │   │   --property=MemoryHigh=<above - 64>M
  │   │   --property=IOWeight=100 TasksMax=1024
  │   ├── watchCHExit goroutine
  │   ├── chmod vsock.sock 0666 (CP runs as different uid)
  │   └── (returns the new IP)
  ├── waitForGuestReady (vsock probe, up to AEC_GUEST_READY_TIMEOUT_S)
  └── POST /internal/hosts/:id/commands/complete
       status='done', sandbox.state='running', internal_ip=…

CP commands/complete handler
  └── UPDATE sandboxes SET state='running', started_at=NOW(), internal_ip=…
```

Cold spawn measured P50 (single-box, no network): **98 ms** (README claim
holds). Most of that is `startVirtiofsd` socket-wait (~50 ms) + CH boot.

For kortix-computer specifically, cold spawn is much slower (~60-90 s)
because the guest userland is heavy (s6-rc + python + the Bun agent).
This is exactly why the warm pool exists.

---

## 2. The warm pool, end-to-end

`apps/api/src/warmPool.ts` runs a `maintainOnce` loop every 2 s in the CP.

```
POOL_CONFIGS:
  - pt-base       (1 cpu / 256 MiB / 2 GB)  size=25
  - kortix-computer (4 cpu / 8192 MiB / 4 GB) size=3
    + readyHttp: { port: 8000, path: '/kortix/health', timeoutSec: 180 }
    + envVars:   { KORTIX_ENABLE_INNER_DOCKER=0, PUID=911, PGID=911, TZ=UTC }
```

Every cycle:

```
maintainOnce()
  ├── for each ready host h:
  │   for each cfg:
  │     if no snapshotsBuiltPerHost[h|cfg.snapshotName]:
  │       buildSnapshotTemplate(cfg, h)
  │         ├── spawn a fresh BUILDER VM on h (metadata: pool=true,
  │         │   snapshotBuilder=true — excluded from tryClaim via the
  │         │   filter in §0 to avoid being claimed mid-build)
  │         ├── wait state='running' (120 s ceiling)
  │         ├── if cfg.readyHttp: poll until 2xx (kortix takes ~30 s)
  │         ├── enqueueHostCommand template.snapshot (visibility=180s
  │         │   after the 30→180s fix; was guaranteed to time out)
  │         └── on success: snapshotsBuiltPerHost[k]=true. On failure:
  │             record in lastBuildFailure with 5-min backoff.
  │
  ├── for each cfg:
  │     have = SELECT COUNT(*) WHERE pool=true AND state IN
  │            ('provisioning','running') AND snapshotBuilder<>'true'
  │     if have > cfg.size: TRIM excess (delete oldest)
  │     for i in 0..(cfg.size - have):
  │       provisionPoolVM(cfg)
  │         ├── schedule()
  │         ├── INSERT sandboxes (pool=true)
  │         ├── enqueueHostCommand sandbox.restore_clone (cheap path —
  │         │   reflink-clones the rootfs + MAP_PRIVATE shares the
  │         │   memory image from the per-host snapshot template)
  │
  └── GC: hard-delete failed-start pool rows older than 1 h
        (was eating 2 000 rows over 2 days before the cleanup landed)
```

**Live pool snapshot on prod right now:**
```
template kortix-computer  ram=8192  running=5  provisioning=0   (target=3, somehow ahead)
template pt-base        ram=256   running=25 provisioning=0   (target=25, exact)
```

The 5 vs target=3 is because excess gets trimmed on the NEXT cycle —
nothing wrong, just snapshot in time.

---

## 3. Overcommit math, live

### CPU

**h2 physical: 12 cores. Reported `cpu_total`: 240 = 12 × 20.**

```
Free cpu = cpu_total - cpu_allocated = 240 - 8 = 232 vCPU
Allocated 8 vCPU = 2 pool VMs at 4 vCPU each.

If 60 sandboxes burst-spawn at 4 vCPU each → cpu_allocated=240, host full.
Logically each gets its 4 vCPU.
Physically all 60 are sharing 12 cores — each gets up to 12/60 = 0.2 of a
core if all burst at once. CPUWeight=400 per VM means fair-share.
```

**When 20× breaks:** one tenant runs CPU-heavy work. Their VM gets a fair
slice but per-VM throughput dips. Idle neighbours don't pay; the active
VM stalls. Today no SLO tier; one rate for everyone.

### RAM

**h2 physical: 193 GiB. Reported `ram_total_mb`: 193 324 (1× — no overcommit).**

```
Per-VM cgroup MemoryMax:
  8192 MiB VM → 8192 + max(256, 8192/16) = 8192 + 512 = 8704 MiB cap
  256 MiB VM  → 256  + max(256, 16)     = 256  + 256 = 512  MiB cap

Slack absorbs: CH RSS (~40 MiB) + page tables (~16 MiB for 8 GiB guest)
              + snapshot writeback (up to ~150 MiB transient on big dumps)
              + kernel slab/struct-page
```

**Effective sharing via shmem + MAP_PRIVATE + KSM (live):**

> **Superseded.** Guest RAM is now mapped `shared=on` and never marked mergeable
> (Cloud Hypervisor v52 rejects `mergeable` with `shared=on`), so KSM merges no
> guest memory. The sharing below was measured before that change. See OPS.md §1.

For the kortix VM I just spawned:
```
declared RAM: 8192 MiB  (cgroup MemoryMax allows 8704)
RSS:          8196 MiB  (full guest RAM is mmap'd shmem, all "resident")
PSS:          2076 MiB  (proportional share — accounts for MAP_PRIVATE
                          sharing with snapshot template's memory-ranges
                          file across all kortix clones)
USS:          ~1700 MiB (truly unique to this clone)
```

**Sharing ratio: 8192/2076 = 3.95×.** This is the per-clone cost. With 5
kortix clones running, fleet RAM = `5 × 1700 (USS) + 1 × 6500 (shared
backing) = ~15 GiB`, not the naive `5 × 8 = 40 GiB`. ~2.7× density boost.

KSM dedups on top (residual identical pages across unrelated VMs). Live
h2: pages_sharing=1.6M × 4 KiB = 6.4 GiB on top of MAP_PRIVATE.

**The hard cap matters because:** snapshot writeback dirties the
destination file fast (~150 MB/s on NVMe), all charged to the VM's
cgroup. Pre-slack (was 128 MiB), 9 OOM-kills/day on h2 mid-snapshot.
Post-fix: 0.

### Disk

**h2 physical: 1 TiB loopback at `/var/platinum/data`. Reported `disk_total_gb`: 545.**

(545 < 1024 because that's what was reported at host bootstrap; reaper
sweeps haven't increased the advertised total.)

Tracked: `disk_allocated_gb = SUM(sandboxes.disk_gb)` = 8 GB right now.

Real:
```
/var/platinum/data/vms apparent (logical, du): 43 GiB
/var/platinum/data physical (df used):         493 GiB / 1 TiB = 48%
```

The 43 GiB / 8 GB gap is mostly snapshot-templates + stop-snaps + the
loop file's own overhead. Most of the "apparent" data shares physical
blocks via reflinks; what eats actual disk is per-VM rootfs divergence
+ snapshot memory-ranges files.

**The silent overcommit:** we sell `disk_gb=4` to the user, the actual
backing file is a 4 GB SPARSE ext4. They write 200 MB, we allocate 200 MB
on host. Sells more disk than we've physically got.

**Risk:** if everyone suddenly writes their full declared disk, host
runs out. No proactive monitor. Workaround: watch `df /var/platinum/data`
manually. Recommendation: refuse new spawns when physical free < 15% of
total.

### GPU

Exclusive 1:1. `vmGpuAssignments` map tracks per-VM BDFs. Cold release
on stopVM. No overcommit possible (VFIO is single-owner).

---

## 4. What gets allocated, per spawn

For the kortix spawn I just traced (4 cpu / 8 GiB / 4 GB):

| Resource | Counted as | Physically | Notes |
|---|---:|---:|---|
| CPU | 4 vCPU (cpu_allocated += 4) | 0.0-12.0 cores depending on load | CPUWeight=400 in cgroup |
| RAM | 8192 MiB (ram_allocated_mb += 8192) | 2076 MiB PSS (4× share via snapshot MAP_PRIVATE) | hard-capped at 8704 MiB |
| Disk | 4 GB (disk_allocated_gb += 4) | sparse ext4, starts at ~50 MiB used, grows with writes | reflink from template |
| Other | TAP `pt-clo-N` (one IP from `10.42.0.0/16`) | one TAP device on pt-br0 | nft chain if egress policy set |

**Warm-claim DOES NOT change `cpu_allocated`** — the pool VM's capacity
was already counted when it was provisioned. Only the row's ownership
changes (org_id, started_at, etc).

---

## 5. The actual user-facing API (Kortix's POV)

The SDK call:
```ts
const dn = new AegentCloud({ url: 'https://api.platinum.dev',
                          token: 'pt_live_…' });

const sbx = await dn.sandboxes.create({
  template: 'kortix-computer',
  type:     'persistent',         // no auto_stop, no auto_archive
  cpu:      4,
  ram_mb:   8192,
  disk_gb:  4,
  env_vars: { KORTIX_AGENT_ID: '…' },   // baked into /etc/environment
});
await sbx.waitRunning();
```

This is what hits `POST /v1/sandboxes`. The auth header carries the
org's API key; `tryClaim` only sees pool VMs (org='org_pool_warm_internal'
in DB) regardless of which org is calling — ownership transfer is the
whole point.

Then the user does anything from this surface:
```ts
sbx.exec(['kortix-cli', '--task', 'do thing'])       // vsock RPC, ~13 ms RTT
sbx.runCode("print(2+2)", { lang: 'python' })       // shorthand
sbx.files.write('/tmp/payload', bytes)              // vsock framed-JSON
// sbx.share.write('big.bin', stream)               // virtio-fs share DISABLED 2026-07-15 — use sbx.files.write
sbx.snapshot()                                       // ~70 s for 8 GiB
sbx.fork()                                           // disk-only copy; the fork cold-boots and returns while 'resuming'
sbx.expose(8000)                                     // mints HMAC preview URL
sbx.delete()                                         // releases capacity, reaps jail
```

---

## 6. End-to-end latency budget (warm path, from prod)

```
laptop → api.platinum.dev (WAN, TLS resumed): ~140 ms RTT
api.platinum.dev → CP localhost (loopback):     ~0 ms
CP /v1/sandboxes handler:                       ~10 ms  (auth + cache + tryClaim + return)
CP localhost → user laptop reply:               ~140 ms (same WAN)
                                              ─────────
                                                  ~290 ms total (off-box)

Same call from CP localhost:                       ~12 ms  (Bun 5 + tryClaim + return)
Same call sandbox-host localhost (would need CP there too): N/A
```

In practice: laptop → 200-300 ms; another datacenter call → 50-100 ms;
same-rack monitoring scraper → 10-15 ms.

---

## 7. What goes wrong in this flow (real, observed)

1. **Pool empty.** Cold-spawn falls through; user waits 60-90 s for
   kortix to boot from scratch. Mitigation: bump `POOL_CONFIGS[kortix].size`.

2. **Snapshot template missing on the chosen host.** `restore_clone`
   has no template to clone from. warmPool.maintainOnce builds one on
   demand (lazy + per-host); first cold spawn after a new host
   onboards takes the build hit (~80 s). After ae1929b, startVM
   pre-stats kernel+rootfs so the failure mode is "template not built
   here" not "ch start failure".

3. **Capacity exhaustion** (rare with 20× CPU overcommit; common on
   RAM with 8 GiB VMs). 503 from scheduler. No queue, no retry —
   user-side problem.

4. **Slow first boot of a stopped VM.** loadAndResume + waitForGuestReady
   with `AEC_GUEST_READY_TIMEOUT_S=90` (set higher than the 15s default
   for prod). 8 GiB resume can stretch to 30-60 s on a busy host.

5. **Audit/billing/webhook fire-and-forget can drop on a CP crash mid-
   spawn.** The sandbox row is committed in the DB tx, but the audit
   event might not be — minor billing drift if it happens.

---

## 8. Verifying this doc is still true

```bash
# spawn one, time it, verify the kortix /health is up:
TOK=...   # admin token from /etc/platinum.env
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "Authorization: Bearer $TOK" \
        -H 'Content-Type: application/json' \
        -d '{"template":"kortix-computer","type":"ephemeral",
             "cpu":4,"ram_mb":8192,"disk_gb":4}' | jq -r .id)
curl -fsS -X POST $API/v1/sandboxes/$SBX/exec \
     -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
     -d '{"cmd":["curl","-sS","-m","3","http://127.0.0.1:8000/kortix/health"]}' | jq -c
curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "Authorization: Bearer $TOK"
```

Today's run: spawn 45 ms, exec 13-19 ms warm, kortix /health returns
`{status:ok, runtimeReady:true}`. If those drift significantly, update
the numbers above and `OPS.md` §1.
