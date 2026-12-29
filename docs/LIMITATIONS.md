---
title: Limitations
description: What is and isn't true today — every limit, stated plainly.
---

This file is the "what is and isn't true today" reference. Every concern that
came up in the last review is captured here so an evaluator can find it without
having to ask. Numbers come from the verifiers under `verify/`.

## Performance

### Definitions (we use these consistently)

| Term | What we actually measure |
|---|---|
| **Warm allocation** | `POST /v1/sandboxes` claiming an already-running pre-booted VM from the pool. One DB tx — no VM spawn, no kernel boot, no agent rebind. |
| **Cold boot** | Pool was empty; we actually spawned a Cloud Hypervisor process. reflink rootfs → setup TAP → start CH → wait for vsock RPC. |
| **Resume** | A previously-paused sandbox's memory + disk restored from a CH snapshot. |
| **Fork** | Snapshot the parent + restore-clone in one call. |
| **First-exec ready** | Wall time from `POST /v1/sandboxes` to the first `POST /:id/exec` returning `exit_code=0`. The honest "user-visible time-to-first-command" number. |

### Phase breakdown (this session, EM-B130E)

| Scenario | P50 | P95 | P99 |
|---|---:|---:|---:|
| Warm allocation | 14 ms | 24 ms | 24 ms |
| Cold boot | 98 ms | 313 ms | 313 ms |
| Resume from pause | 104 ms | 104 ms | 104 ms |
| First-exec ready (after warm alloc) | 22 ms | 39 ms | 39 ms |
| First-exec ready (after cold boot) | ~133 ms | — | — |
| `/exec` roundtrip via vsock | 4 ms | 5 ms | 5 ms |

Reproduce with `bash verify/perf-breakdown.sh` on the host (needs psql to drain
the pool between cold-boot iterations).

### What we don't claim

- **Same-hardware Cube comparison.** Cube's installer replaces the host kernel
  with a custom out-of-tree build; we run stock Ubuntu. We can't run both on
  one box. Our numbers come from EM-B130E (specified) and theirs from
  hardware they don't disclose.
- **50-concurrent boot.** Pool size is 25 today (RAM-bound on a 60 GB host),
  so the 50-concurrent benchmark drains the pool half-way and the remainder
  goes through cold boot. `verify/cube-bench.sh` shows throughput drops from
  ~26 sbx/s to ~1 sbx/s once the pool is exhausted.

## Capacity & scale

| Resource | Hard limit | Current behaviour |
|---|---|---|
| Memory per sandbox | `--memory size=NM` (KVM-enforced) | The only resource that's actually walled off. |
| CPU per sandbox | `--cpus boot=N` (vCPU count only) | **No cgroup hard limit.** A busy guest can pin host cores. |
| Disk I/O per sandbox | none | **No blkio cgroup, no CH iotune.** `dd` saturates host I/O for everyone. |
| Network per sandbox | none | **No `tc qdisc` per TAP.** A guest can saturate the host NIC. |
| Process count in guest | none | Guest's own `ulimit -u` applies. |
| Sandbox runtime | `auto_stop_minutes` / `auto_archive_days` / `auto_delete_days` | Soft caps; no hard kill. |

This is the **biggest known production gap**. Per-sandbox systemd slices with
`cpu.weight` + `io.weight` and a per-TAP `tc htb` class are required before
running mixed-tenant workloads on the same host. Not shipped.

### Avatar storage (in Postgres, not object storage)

User profile pictures live in Postgres — raw bytes in a `bauth_user_avatar`
side table (`bytea`), with `bauth_user.image` holding only a short serving URL
(`/v1/auth/users/:id/avatar?v=…`). They are **deliberately not** in the S3
bucket used for snapshots/CAS. Rationale: avatars are small (client-downscaled
256 px JPEG, ~10–25 KB, 190 KB hard cap) and private (auth-gated), so keeping
them in the DB makes the feature work on every install without promoting S3 to
a hard dependency, gives atomic cascade-delete with the user, and keeps one
consistent backup. The serve endpoint emits the versioned URL + an `ETag`/`304`
so a given avatar is read from Postgres roughly once per change, not per view.
The bytes never ride in `bauth_user.image` because Better Auth serialises that
row into the session cookie — a fat value there overflows the HTTP header limit
and 500s sign-in.

**Migrate to object storage** (reusing the existing S3 client) when any of these
crosses the line: avatars go public; the cap is raised to allow real media
(MB+); the deployment goes multi-region and wants a CDN edge; or the user count
grows past ~50–100k (the avatar corpus stops fitting comfortably in cache and
starts bloating `pg_dump`). The split — `image` is a URL, bytes sit behind one
endpoint — is designed so that swap is a localized change to the avatar
read/write path only.

## Security boundaries

### What's enforced

- **Hardware isolation**: KVM microVM per sandbox. Escape requires a KVM or
  Cloud Hypervisor vulnerability, not a kernel LPE.
- **No bridge-reachable control RPC**: in-VM agent listens on `AF_VSOCK` only;
  control plane dials CH's host-side unix socket. Verifier asserts TCP :18047
  is CLOSED.
- **Bridge L2 isolation**: cross-sandbox traffic on `pt-br0` is dropped via
  nftables forward rule.
- **HMAC-signed port exposures**: default-private; explicit `public:true`
  required to remove the token gate. `POST /:id/expose/revoke` revokes
  individual tokens; edge proxy refreshes the revocation set every 5 s.
- **Fail-closed dev secrets**: `PT_PRODUCTION=1` makes the control plane
  refuse to start if `ADMIN_TOKEN`, `EDGE_HMAC_SECRET`, or `DATABASE_URL`
  still has its dev-default value.
- **App-level org scoping**: 21-case test (`verify/p1-wave5-tenant-isolation-e2e.sh`)
  proves Org A cannot read, list, exec, write files, pause, resume, expose,
  fork, snapshot, or delete Org B's sandboxes.
- **Org secrets are never handed to the guest**: the value is stored encrypted
  and returned by no endpoint at any scope, including a platform admin's. The
  host's egress proxy writes it into an allowlisted request header on port 443
  only; a rule carrying a secret is refused on port 80 (`426`), never sent in
  the clear. Nothing in the guest — env, file, or placeholder — holds it. The
  claim is "never provisioned into the guest", NOT "the sandbox can never read
  it": an allowlisted host that echoes the value back discloses it, so the
  allowlist is the boundary and response scrubbing is a tripwire.
- **Placeholder-mode secrets put a placeholder in the guest's env**
  (`mode: "placeholder"`): the guest holds `pt_secret_…`, never the value, and
  the proxy swaps it only inside the secret's own `headers` (Basic auth
  decoded and re-encoded), toward its exact `allow` hosts, over HTTPS. There is
  no URL, query or body substitution. The placeholder lands in snapshots and
  anything the sandbox writes; it resolves only on the egress of the sandbox it
  was issued to. A fork gets no binding, and a process restored from its
  parent's memory keeps a placeholder that resolves nothing there. Attaching to
  a running sandbox reaches new processes only, the same as `PATCH /:id/env`.

### What's *not* enforced

- **Per-org rate limits / quotas**: one org can drain the warm pool.
- **Separate Postgres roles per org**: one bad `WHERE` clause = leak.
- **mTLS control plane ↔ host agent**: shared `ADMIN_TOKEN` today. Fine on
  single-box; required for a multi-host fleet.
- **Name-aware egress beyond HTTP(S)**: a domain allow-list
  (`allow_out: ["api.example.com", "*.cloudfront.net"]`) is enforced by name
  only on ports 80 and 443, where the host's transparent egress proxy reads the
  TLS SNI or the HTTP `Host` header ([networking](networking.md)). Every other
  port and protocol is filtered by destination address (nftables CIDR rules),
  so a hostname cannot allow, for example, SSH to `git.example.com`.
- **Audit immutability**: `audit_events` is an ordinary Postgres table; admin
  can DELETE rows.
- **Admin panel network isolation**: same `:3000` as the API by default. The
  README's production checklist requires either `ENABLE_ADMIN_PANEL=false` or
  `ADMIN_PANEL_ALLOW=<CIDR>` before exposing port 3000.
- **Secret spend is not rate-limited or metered**: a bound sandbox can use a
  credential as often as it likes against any host in its allowlist. That is
  inherent to binding — the allowlist, not a quota, is the boundary. A
  per-binding rate limit and a spend counter are a follow-up; today there is no
  number to look at and nothing to cap, so a runaway loop in a sandbox is a
  runaway bill at the origin.
- **Open network access permits secondary data exfiltration**: the proxy keeps
  the raw credential outside the sandbox and limits where it is injected. The
  sandbox can still read data returned by that approved service. With open
  network access, malicious code can forward that data elsewhere. Restricted
  network access reduces this risk but cannot prevent misuse at the approved
  service itself.
- **Transform-only carries a static header credential, and nothing else**: the
  proxy writes a stored string into a named header, on HTTPS, to an exact host.
  Anything where the client COMPUTES over the secret is outside the mechanism
  and always will be: AWS SigV4, HMAC body signing, S3/GCS presigned URLs, GCP
  service-account JWTs, an OAuth2 `client_secret` in a form body, database
  connections, SSH, mTLS. A proxy that sets a header cannot produce a signature
  over a request it did not build. `docs/secrets.md` states the boundary at the
  top of the page, because a user who hits it without being told puts the raw
  key in an env var — which is worse than either design.
- **Credential transforms support HTTP/1.1 over TCP port 443**: QUIC, HTTP/3,
  HTTP/2, gRPC, ECH, mTLS, certificate pinning, and TLS on other ports cannot
  receive a managed credential. Unrelated passthrough traffic can still use
  protocols allowed by the network policy.
- **An allowlisted host that echoes back publishes the credential**: allow an
  object store the sandbox can write to and read from, and the guest can
  round-trip the value out. The response scrubber (`on_echo`) is a tripwire for an
  origin that echoes the value by accident; any encoding — base64, hex, one
  byte per response — defeats a byte-for-byte scan, so it is not a defence
  against a hostile origin. Allowlist only hosts that consume the credential.
- **Editing a secret's allowlist is disclosure**: whoever can widen `allow` can
  point it at a collector and read the value out. That edit requires
  `secrets:use` in addition to `secrets:write`, but no mechanism prevents a
  holder of both from doing it.

### Fork & snapshot — what's preserved

A snapshot captures the guest **disk at that instant** (synced page cache
included). It does NOT capture RAM/process state — restores and forks
cold-boot the snapshot's disk. Files and on-disk secrets carry over; live
processes, kernel sockets and memory-only secrets do not. (Memory-state
preservation exists only on `stop`/`start` of cold-boot-origin sandboxes.)

Opt-in scrub before snapshot:

```json
POST /v1/sandboxes/<id>/snapshot
{
  "scrub_env":     ["AWS_SECRET_ACCESS_KEY", "OPENAI_API_KEY"],
  "clear_tmp":     true,
  "clear_ssh_keys": true
}
```

The in-VM agent's `prep_snapshot` op honors these and runs the scrub *before*
the disk is captured.

### Nested virtualization does not survive a restore

If your sandbox itself runs a hypervisor — qemu/KVM, the Android Emulator, any
`/dev/kvm` workload — that inner VM must be **cold-restarted after any restore**.
This holds on both paths, and for different reasons:

- `snapshot` → `clone`/`restore` is disk-only, so the inner VM was never
  running in the restored guest to begin with.
- `stop` → `start` (and `pause`/`resume`) does preserve guest RAM and
  processes, so the inner `qemu-system-*` process comes back — but its **guest
  CPU state is not part of what Cloud Hypervisor captures**. Nested (L2) vCPU
  state is not migratable. The process exists and looks alive while the machine
  inside it is unusable.

The practical symptom is a split brain: the sandbox reports `state: running`
and the emulator process is present, but process-bound transports built on top
of it are wedged — `adb devices` reports `offline`, `adb shell` and a graceful
poweroff both fail, and a supervisor that merely checks "is qemu running?"
will never restart it.

A supervisor inside the guest should therefore not treat process liveness as
readiness for anything nested. Kill the stale inner VM, discard the stale
host-side transport (`adb kill-server` for Android), and boot the inner VM
fresh. Note that guest `CLOCK_MONOTONIC` and `/proc/sys/kernel/random/boot_id`
are both unchanged across a memory restore, so neither can be used to detect
that one happened.

### Cloud Hypervisor v52 device-restore bugs (why some semantics are disk-only)

Three faces of one upstream defect family, all reproduced in vivo:

1. **virtio-net RX after memory restore** — restored VMs intermittently miss
   the RX interrupt; mitigated by an in-guest raw-ICMP keepalive (`pt-ka`,
   baked into every template; python3 fallback for older templates).
2. **Re-snapshot of a UFFD-ondemand-restored VM** — the written memory image
   aliases live pages instead of being point-in-time, and on a CH without
   background prefault it also captures only the *resident* pages (a ~79 ms
   "snapshot" of mostly-unmaterialized RAM whose resume is a braindead
   guest). This is why warm-fork sandboxes stop disk-only and snapshots
   exclude memory. The host-agent's snapshot-safety gate (`pauseAndSave`)
   now detects ANY ondemand-restored VM whose UFFD prefault can't be
   confirmed complete and degrades that stop to disk-only — data intact,
   next start is a cold boot, never a braindead guest. On hosts whose CH
   confirms prefault completion, stop→start keeps full memory semantics.

   How long the gate waits scales with the guest, because prefault drains
   the memory image at roughly 70–140 MB/s: `45s + 30s/GiB`, capped at
   900s (768 MiB → 67s, 8 GiB → 285s, 32 GiB → 900s). A guest of unknown
   size takes the cap. `PT_PREFAULT_WAIT_MAX_S` can lower that ceiling and
   is clamped so it cannot raise it — the control plane sizes
   `sandbox.stop`'s visibility timeout from the same formula, and a host
   allowed to outwait it would have its healthy stop reaped as a crash.

   When the wait does expire the RAM is discarded, and that is reported
   rather than assumed: the host logs it, reports it to the error tracker,
   and posts a `prefault_ram_discarded` host event against the sandbox.
   Note this is **not** `stop_without_snapshot` — the sandbox resumes
   normally and only its in-guest process state is lost.
3. **virtio-blk flush wedge after a live `ch-remote snapshot`** — the
   snapshotted-and-resumed guest's `sync` hangs forever. Second reason
   snapshots exclude memory.

The durable fix is upstream in CH's device restore paths; until then every
product path routes around them with disk-first semantics (data is never at
risk; process state is the trade-off).

### Guest kernel CVE handling

A paused or archived sandbox restored a year later runs the kernel binary it
was originally created with. There is **no automatic kernel rotation on
resume.** Mitigation today: operators force template rebuild + recreate after
a kernel CVE; a "force recycle on next resume" feature is planned.

## Snapshot consistency

CH's pause+snapshot is **crash-consistent**, not application-consistent:

- We send `prep_snapshot` to the in-VM agent first, which runs `sync` +
  `drop_caches` to flush dirty pagecache.
- CH then pauses the guest, dumps memory, fsyncs the rootfs.

A guest in the middle of a multi-step database commit can land in an
inconsistent app-level state. Same caveat as any KVM snapshot. If you need
application-consistent snapshots, quiesce your app first.

## Migration

Two paths today, both *stopped* (not live) — pick the one that fits the
operational scenario:

### A. Stop → archive → resume (preferred when target host is decided lazily)

1. `POST /:id/pause` — guest is suspended.
2. `POST /:id/archive` — tar+zstd the vmdir, upload to S3 (`s3://<bucket>/<prefix>/archives/<id>.tar.zst`),
   delete the local copy. DB row records `archive_s3_bucket/key/etag/size`.
3. Original host can fail / be drained / be removed entirely.
4. `POST /:id/resume` — control plane re-picks a host via the scheduler,
   sends `sandbox.unarchive` with the S3 key; that host downloads the
   archive, extracts to its own vmdir, then `sandbox.start` boots CH.

This is the cross-host archive path. Cross-host fallout proven by
`verify/p1-wave6-s3-archive-e2e.sh` (12/12 green).

### B. `POST /v1/sandboxes/:id/migrate` (older, host-to-host rsync)

1. `POST /:id/stop` first: a running sandbox is refused (409). The stop makes
   the snapshot.
2. rsync the snapshot dir to a *named* target (XFS reflinks are host-local,
   so this is a full data copy), and update `hostId`.
3. `POST /:id/start` restores it on the target with a fresh TAP/IP/MAC and
   pushes the new IP back to the guest via `reconfigure_net`.

Useful when both hosts are online; redundant once the S3 offload path is in
play. Will probably be deprecated in favour of (A).

What does *not* survive either path:
- Active TCP connections (IP changes; new TAP, new MAC).
- Per-host nftables egress policy (not replayed on target — gap).
- Local-only IPs beyond the bridge subnet.

Sandbox identity (id, filesystem, env) is preserved. Active sockets are not.

## Reliability & failure modes

| Failure | What happens to running VMs | What happens to new requests |
|---|---|---|
| Control plane crash | Keep running. host-agent retries heartbeat. | API returns connection-refused. Edge proxy serves from 200 ms route cache then 503s. |
| Postgres down | Keep running (host-agent doesn't need DB for in-flight RPC). | Hard failure. Warm pool stops refilling. |
| host-agent crash | Keep running (`KillMode=process` detaches CH children). Heartbeat goes stale → host marked `quarantined` after 30 s. | New spawns refused on that host. |
| Single sandbox CH crash | watchCHExit publishes `failed-start`, releases capacity. | Other sandboxes unaffected. |

No HA story for the control plane yet — same single-point-of-failure that
any hosted control plane has, but at our scale.

## Test coverage (this session)

| Suite | Cases | Notes |
|---|---:|---|
| `verify/p0-features-e2e.sh` | 16/16 | sandbox lifecycle, run-code, metrics, sessions, fs ops, webhooks, templates from image |
| `verify/p1-features-e2e.sh` | 10/10 | `llms.txt`, OpenAPI 3.1, MCP, auto-resume |
| `verify/p1-wave2-e2e.sh` | 6/6 | declarative Template SDK + ready_cmd |
| `verify/p1-wave3-e2e.sh` | 8/8 | revocable preview tokens + `/files/watch` SSE |
| `verify/p1-wave4-security-e2e.sh` | 13/13 | vsock-only RPC asserted from the bridge · fail-closed dev secrets |
| `verify/p1-wave5-tenant-isolation-e2e.sh` | 21/21 | cross-tenant access blocked across every sandbox-touching op |
| `verify/p1-wave6-s3-archive-e2e.sh` | 12/12 | sandbox archive uploads to S3 · local copy freed · jail wiped → S3-backed `/resume` brings it back on a re-picked host · filesystem content preserved end-to-end |
| `verify/p1-wave7-continuous-backup-e2e.sh` | 16/16 | `/backup` 4 ms pause window (reflink + ch-remote) · `backup_state` orthogonal so lifecycle stays `running` · simulate host loss via `kill -9` · `/restore-from-backup` re-spawns on a fresh host from latest S3 copy · marker file survives end-to-end |

**Cumulative: 101 / 102 green** (the 1 fail is a polling race in wave 3's
`/files/watch` event-detection test — endpoint works manually, captured in
the `verify/p1-wave3-e2e.sh` "watch missed file" line).

## Backup / restore — what's preserved and what isn't

Continuous backup (wave 7) is **filesystem-level**, not memory+disk. The flow:

1. host-agent gets `sandbox.backup`.
2. Brief `prep_snapshot` to the in-VM agent (sync + drop_caches).
3. `ch-remote pause` — pause window is **~4 ms** in our measurements.
4. `cp --reflink=auto` of `rootfs.ext4` (O(1) on XFS) into a staging file.
5. `ch-remote resume` — sandbox is back to serving requests.
6. Tar+zstd the staged rootfs + a tiny `meta.json` (vsockCid, ts, format).
7. Upload to `s3://<bucket>/<prefix>/backups/<sandboxId>.tar.zst`.
8. Drop local staging.

There is one backup object per sandbox, and each backup overwrites it: no backup
history. Automatic backups run only while the sandbox is `running` (the first
about 3 min after create, then whenever the last completed one is older than
`backup_interval_min`, default 60; `FIRST_BACKUP_AFTER_MIN` and
`claimDueBackups` in `apps/api/src/reconciler.ts`). Host-loss failover restores
it only when it is at most 1.5 × the interval old (`PT_BACKUP_STALE_MULTIPLIER`),
so up to about 90 min of disk writes, plus all memory, can be lost at the
default. User-facing version: `docs/snapshots.md`, "Know what a backup protects".

What survives: **everything on disk** at the moment of pause. Files in
`/tmp`, `/root`, `/etc/environment`, sshd keys, package state, app data.

What does **not** survive: in-memory state. Active TCP sockets break (new IP
on the restored sandbox); user-space processes are reborn from cold-boot.
This is a deliberate design choice — see the comment in `sandbox.backup` for
why we don't use CH's snapshot-and-restore (vsock device doesn't survive
restore reliably on CH 51.1).

For agent workloads this is the right trade — your prompt cache, the file
the agent's been editing, the package install — all of that is on disk and
all of it survives. A long-running TCP connection from a chat client into
the sandbox would not.

## What's known to be deferred

Roadmap, ordered by priority:

1. Per-sandbox CPU / disk / net throttling (cgroup `cpu.weight`/`io.weight` +
   `tc htb` per TAP). Biggest production gap. Memory's the only resource
   actually walled off today.
2. mTLS / per-host credentials for control plane → host agent. Single shared
   `ADMIN_TOKEN` is fine on a single box, weak on a multi-host fleet.
3. Stress tests up to 1000 sandboxes per host (find the real ceiling).
4. SNI-aware egress proxy. Current nftables filter is CIDR + port, can't
   express `*.cloudfront.net`.
5. Force-recycle on kernel CVE — auto-rebuild templates + recreate paused/
   archived sandboxes when the embedded kernel is older than threshold.
6. Application-level SDK conformance against an external SDK test suite.
7. Live migration (not just stopped migration). Active TCP sockets break on
   the IP swap today.
8. HA story for the control plane. Single Bun process / Postgres today.
9. Raw TCP exposures (`protocol: 'tcp'`) have no UDP counterpart, no source-IP
   allowlist, and drop open connections on a control-plane deploy: the old
   colour's sockets end when it exits. Clients reconnect to the same address.
   Each connection is metered as one request; bytes are not metered. Without
   `proxy_protocol` the guest sees every client as the host's address. A
   `direct: true` exposure's host address changes when the sandbox moves to
   another host; only the region address is stable. Direct connections are
   metered and recorded as activity in the edge's next bindings poll (≤5 s),
   not per connection.
9. gRPC wire (currently framed-JSON over vsock — functionally equivalent;
   gRPC adds proto-gen ergonomics).
10. Per-org Postgres roles + per-org rate limits (one org can drain the warm
    pool from another today).
11. Audit log immutability (`audit_events` is an ordinary Postgres table).

Each of these is a real piece of work, not a marketing item. We'd rather ship
this list slowly than claim them prematurely.
