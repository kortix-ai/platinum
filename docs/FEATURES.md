# Platinum — Feature Map

> Reverse-engineered inventory of what the system actually does, how, and why —
> built by reading the code (not the marketing), with `file:line` anchors.
> Generated 2026-05-29. Treat as a map, not a spec: verify a `file:line` before
> relying on it for a change. Items in **Known gaps / dead paths** are flagged
> as suspect, not confirmed-correct.

## 1. Shape of the system

Four binaries, Postgres as the queue, filesystem clones as the storage layer,
`systemd-run --scope` as per-VM isolation.

```
client SDK ─▶ Control plane (Bun+Hono+Drizzle, apps/api)  ◀── dashboard/admin
                  │  writes host_commands rows (Postgres = the queue)
                  ▼
            Host agent (Go, root, hosts/host-agent) — polls commands, runs the hypervisor
                  │  one microVM per sandbox
                  ▼
            In-VM agent (Go, :18047) — exec / files / snapshot-prep
                  ▲
Edge proxy (Bun, apps/edge) ─ HMAC preview URLs, auto-resume ─▶ guest ports
```

The control plane never calls hosts directly for lifecycle: it **enqueues a row**
in `host_commands`; the host-agent **long-polls** (`/internal/hosts/:id/commands/poll`),
runs it, and **completes** it (`/commands/complete`) with an atomic sandbox-state
update. The reconciler heals any drift from lost messages.

---

## 2. Control plane — sandbox lifecycle & state machine

State machine: `provisioning → running → stopping → stopped → archiving → archived → deleted`,
with `failed-start` / `lost` / `migrating` / `resuming` branches. (`apps/api/src/api/sandboxes.ts`)

| Feature | Endpoint | How / Why |
|---|---|---|
| **Warm-claim create** | `POST /v1/sandboxes` | Fast path: atomic `UPDATE` re-owns a pre-booted pool VM (`tryWarmClaim`, sandboxes.ts:602). Skipped when `gpus>0` or `skipWarmPool`. ~sub-200 ms. |
| **Cold-boot create** | `POST /v1/sandboxes` | Fallback: `schedule()` host pick → enqueue `sandbox.create`; env injected via pre-boot overlay `/etc/pt-env`; guest CID allocated. |
| **Inline image build** | `POST /v1/sandboxes {image}` | Declarative spec hashed to `inline-<hash>` template; dedupes identical specs; waits on build (templates.ts). |
| **from-image / from-snapshot / from-spec** | `POST /v1/sandboxes/from-*` | Alternate create entrypoints. |
| **wait_for_state** | `?wait_for_state=running&wait_timeout_ms=` | Server holds the response until target state or timeout (cap 60 s) — removes client poll loop (`maybeWait`, sandboxes.ts:265). |
| **Inline expose-on-create** | create body `expose:[{port}]` | Returns pre-exposed URLs in the create response (one RTT). |
| **exec** | `POST /:id/exec` | Proxies to invm-agent inside the guest. Returns `{result:{stdout,stderr,exit_code,...}, error}`. Tracks in-flight execs (`hasInFlightExec`) so the reaper won't kill a busy guest. Env injection + `ENV_KEY_RE` validation; timeout ≤ 5 min. |
| **run-code** | `POST /:id/run-code` | `{code, lang?, timeout_ms?}` → `python3 -c` / `node -e` / `bash -c`. Returns flat `{stdout,stderr,exit_code,duration_ms,lang}`. |
| **fork** | `POST /:id/fork` | snapshot + clone (warm-restore on the same host). |
| **snapshot / list** | `POST /:id/snapshot`, `GET /:id/snapshots` | pause+snapshot; Ed25519-signed manifest row inserted on completion. |
| **pause/stop, resume/start** | `POST /:id/{pause,stop,resume,start}` | pause/stop = alias; resume/start = alias. Stop does pause+save (+ optional S3 stop-snap). |
| **archive / restore-from-backup** | `POST /:id/archive`, `/:id/restore-from-backup` | tar+zstd jail → S3; restore re-materializes. |
| **backup** | `POST /:id/backup` | Continuous backup; orthogonal `backupState`/`lastBackupAt` columns (sandbox stays running). |
| **migrate** | `POST /:id/migrate` | Cross-host move; fast path (S3 CAS) or rsync fallback. See §6. |
| **delete** | `DELETE /:id` | Soft-delete tombstone + capacity release + final billing fragment. |
| **files** | `GET/PUT/DELETE /:id/files`, `/files/{list,stat,mkdir,find,grep,replace,watch}` | small file ops (`?path=`). watch = SSE; find/grep server-side. |
| **expose / unexpose / revoke** | `POST /:id/expose`, `DELETE /:id/expose/:port`, `POST /:id/expose/revoke` | Mints HMAC URL; revoke bumps a per-port generation counter. Returns `{url,port,sandbox_id,token,public}`. |
| **Raw TCP expose** | `POST /:id/expose {port, protocol:'tcp'}` | Allocates a public port from `PT_TCP_PORT_RANGE` (default 20000-29999) on the region's CP; `tcpIngress.ts` listens (reusePort) and pipes each connection over a signed `x-pt-tcp` WebSocket to the host edge, which dials the guest (`tcpTunnel.ts`). Always public. Returns `{url:'tcp://host:public_port', host, public_port, protocol}`. `direct: true` also opens `public_port` on the sandbox's own host (`apps/edge/src/directTcp.ts`, bindings from `POST /internal/hosts/:id/tcp-bindings`) and returns `direct_host` / `direct_url`: one hop, no CP in the byte path. |
| **ssh-keys / egress-policy** | `POST /:id/ssh-keys`, `/:id/egress-policy` | Inject keys; per-sandbox nft egress rules. |
| **managed processes** | `POST/GET /:id/processes`, `GET/DELETE /:id/processes/:handle`, `/logs`, `/stdin`, `/signal`, `/resize`, `/stream` | Processes that outlive the request, owned by the guest agent's registry. Offset-addressed logs (base64 on the wire), SSE tail, PTY + resize, `?wait_ms=` server-side wait. 409 `managed_procs_unsupported` on a pre-`proc_*` guest. Rate limits: `stdin`/`resize`/`signal` draw from the per-org process-I/O budget (`PT_ORG_PROC_IO_RATE` 200/s, burst 400), not the 20/s org write budget, plus the per-sandbox guest-RPC bucket shared with `/exec` (`PT_SBX_RPC_RATE` 50/s, burst 100); every 429 carries `code: rate_limited`, `bucket` and `Retry-After`. |
| **terminal** | `GET /:id/terminal` (WS) | PTY over the guest RPC PTY upgrade. |
| **metrics / state / heartbeat** | `GET /:id/metrics`, `/:id/state`, host-only heartbeat | Per-sandbox CPU/RAM/disk; host capacity. |

---

## 3. Scheduling, warm pool & capacity

**Scheduler** (`scheduler.ts`): weighted-random over free RAM × `(100 − cpu_used_pct)`,
with a +template-locality boost (scheduler.ts:142) — a pure "highest free %" sort
channelled every burst into one host. Two-layer cap:
- **`PT_CPU_OVERCOMMIT`** (default **5**) — ticket ceiling; host-agent reports `cpu_total = physical × 5` (main.go:2351). *(Was 20×; lowered after prod measured ~18% real CPU/sandbox.)*
- **`PT_HOST_CPU_REFUSE_PCT`** (default 85) — real-CPU failsafe; refuses placement when heartbeat `cpu_used_pct` exceeds it. Missing metric ⇒ treated as saturated (fail-closed).
- Family pin (scheduler.ts:106), GPU bin-pack (`gpu_total − gpu_allocated`), region filter, guest-CID allocation with collision retry, `scheduleOnHost` (pinned) for pool builders.

**Warm pool** (`warmPool.ts`): build a snapshot template **once per host**, refill by
`restore_clone` (~50–100 ms vs ~1.1 s cold; memory-dedup shares pages across clones).
- `POOL_CONFIGS`: `pt-base` (1c/256M, size 25), `my-template` (4c/8G, size 6).
- Maintenance loop every 2 s; atomic claim (`FOR UPDATE SKIP LOCKED`, random order); per-host snapshot tracking; failure backoff `[10s,30s,2m,5m]`; optional `readyHttp` probe + `postClaimExec`/`postClaimReady` (the app bounces its supervisor after restore).
- Pool VMs live under `org_pool_warm_internal` (excluded from listings + billing).

**Reconciler** (`reconciler.ts`) — 10 s cycle, runs every background job:

| Job | Interval | Note |
|---|---|---|
| Phantom-running reaper | 10 s (user VMs every ~50 s) | tri-state `pingInvm`; reaps only on 3× consecutive `guest-dead`, never `host-unreachable`; in-flight exec ⇒ alive. **Fail-closed verified correct.** |
| Host-lost / recovered | 10 s | mark `lost` after 5 min silence; auto-revert on heartbeat |
| Provisioning/snapshot-builder row propagation | 10 s | drives sandbox state from terminal command status (recovers lost completions) |
| Orphan / stuck `host_commands` | 10 s | pending>10 min w/ deleted sandbox; in_progress past visibility timeout → re-enqueue or fail |
| Auto-lifecycle | 10 s | `auto_stop_minutes` / `auto_archive_days` / `auto_delete_days` |
| In-VM disk pressure | 10 s | `PT_VM_DISK_WARN_PCT`/`CRIT_PCT` (85/95); self-heals `/tmp` at critical |
| Host disk-pressure archive | 10 s | `PT_HOST_DISK_PRESSURE_PCT` (85); archive oldest stopped VM |
| Auto-drain on error spike | 10 s | `PT_HOST_HEALTH_AUTO_DRAIN_ERRORS` (10) |
| Continuous backup scheduling | 10 s | per-sandbox `backup_interval_min` |
| Host-loss failover | 10 s | lost>10 min + `backup_s3_key` ⇒ restore on new host; **stale-backup gate** refuses if backup older than `interval × PT_BACKUP_STALE_MULTIPLIER` (1.5) |
| Capacity recompute | 10 s | sums live sandboxes → heals leaked `*_allocated` |
| TTL purges | ~5 min (every 30th) | host_commands 7 d, soft-deleted sandboxes 30 d, failed-start `PT_FAILED_START_TTL_HOURS` (24) |

Other loops: warm-pool maintenance 2 s, billing sampler 60 s, webhook retry 30 s.

---

## 4. Hosts / cluster / providers / GPU

- **Registration**: `install.sh` self-registers via a one-time **bootstrap token** (`htok_…`); early `phase=installing` ping shows the host in the dashboard immediately; CP mints a `host:*`-scoped `pt_live_…` key (→ admin role) on first `/register`.
- **Heartbeat** (5 s) carries: `cpu_used_pct`/`steal`/`load`, capacity, template presence, CAS chunk inventory, snapshot templates, per-category disk usage, per-sandbox disk stats, warmed templates, installed version, `s3Configured`.
- **Host states**: `installing→verifying→ready | draining | quarantined | gone | lost`. `lost` auto-reverts on heartbeat; `draining`/`quarantined` are sticky.
- **Host events**: structured timeline (`failed_start`, `ch_died`, `phantom_reap`, `disk_pressure_archive`, `warm_pool_fail`, `host_lost/recovered`), 7-day retention.
- **Snapshot-compatibility family**: `<vendor>-<microarch>-<region>` (family.go) — `/restore` requires a CPUID subset; CP refuses cross-family migration up front (migration.ts:42).
- **Providers**: `cloud_providers` holds AES-256-GCM-encrypted creds; `provision-host` decrypts in-process, mints a bootstrap token, forks `infra/scripts/providers/{aws,scaleway,hetzner}.sh`. **No terminate API** (delete the cloud instance manually; host falls off as `lost`).
- **GPU (EXPERIMENTAL)**: off by default via the admin-managed org `gpuEnabled` grant (no global GPU switch or hosted offering). Whole-device VFIO passthrough (host-agent `gpu.go`; DEPLOY.md, GPU support). A released device is reset, with the result checked, before anyone else can claim it; one that cannot be reset is quarantined and leaves the capacity. CP gates `gpus>0` on org `gpuEnabled` + `gpu_total - gpu_allocated`; what needs a memory image answers `409 gpu_unsupported`.

---

## 5. Templates

- **Templates**: states `building→ready|failed|deprecated`; admin-global (no limits) vs org-scoped (`ORG_MAX_SIZE_MB` 8 GB, `ORG_MAX_TEMPLATES` 10). Floating-tag rejection (`latest`/`lts`/…). Build via `/from-image` (Docker), `/from-spec` (declarative), or direct register. Chunked CAS distribution (`manifestS3Key`) makes them location-independent; legacy host-pinned templates keep `hostId`. `readyCmd` lets the template signal readiness.

---

## 6. Migration (cross-host)

State: `running → migrating → starting → running` (migration.ts).
- **Fast path** (`haveS3Refs && tgtS3Capable`): source already uploaded rootfs+memory CAS manifests on stop; target pulls chunks in parallel (local cache makes shared/zero chunks free). Family-scoped **warm replica** push pre-populates ≤2 family peers' caches; `sandbox_replicas` tracks `(sandbox, host, snap_version)` so `/resume` picks a peer with the matching version.
- **Slow path** (rsync over ssh, 10-min timeout) when no S3 refs. Same-box uses a filesystem clone.
- Emits a summary line (`via=fast|rsync`, fetch_ms, bytes).

---

## 7. Auth / orgs / billing / webhooks / audit / crypto

- **Auth modes**: better-auth session cookie; API key `pt_live_<8>_<32>` (sha256 at rest, scopes); `ADMIN_TOKEN` (ops bypass); host bootstrap token. `PT_PRODUCTION=1` refuses dev-default `ADMIN_TOKEN`/`EDGE_HMAC_SECRET`/`DATABASE_URL` (4 sites). API-key `lastUsedAt` throttled (60 s); admin-token audit throttled per (IP,route).
- **Orgs**: multi-org membership (owner/admin/member), invites (7-day), org switch, auto personal-org on signup, per-org `gpuEnabled`, internal pool org. Signup gated by `PT_SIGNUP_MODE` + domain allowlist.
- **Admin gate**: `/_admin/*` + `/internal/admin/*` behind `PT_ADMIN_IP_ALLOWLIST` + role; every hit audited.
- **Billing**: metered CPU-seconds + RAM-MB-seconds via `sandbox.create`/`sandbox.uptime` (60 s sampler)/`sandbox.delete`; host lifetime cost from `price_per_hour_cents`. `GET /v1/billing/usage` (org), admin spend. *(Storage GB-hour: schema ready, no active emitter — stub.)*
- **Webhooks**: events `sandbox.created/state_updated/deleted`, `template.state_updated` (`snapshot.*` reserved, not emitted); body is an envelope `{event, org_id, ts, delivery_id, data}` (`ts` per attempt, `delivery_id` stable across retries, also in `x-pt-delivery-id`); HMAC-SHA256 (`x-pt-signature`, body-only, so `ts` and `delivery_id` are signed); signing secret AES-256-GCM at rest, bound to its webhook id and org once `flags.webhook_secret_aad` is on; retries 30 s/2 m/10 m/1 h/6 h → `dead_letter`; manual retry endpoint.
- **Org secrets** (`/v1/secrets`): org-scoped credential the guest never holds — no env var, no file, no placeholder in the VM (`transform-only`). Value sealed with AES-256-GCM under a keyring whose AAD binds org/secret/gen AND the routing decision (`allow`, `headers`, `on_echo`), so editing the allowlist is a generation bump + rewrap. `allow` is EXACT hostnames (wildcards refused); `headers` names the request headers the host egress proxy `Set`s the value into, on :443 only (a rule carrying a secret on :80 → `426`; a rule of ordinary static values still applies on :80). The guarantee is "never provisioned into the guest", not "the sandbox can never read it" — an allowlisted host that echoes the value back discloses it, so the allowlist is the boundary and `on_echo` scrubbing is a tripwire. A binding (`sandbox_secret_bindings`) is what arms a sandbox; rotation keeps the binding + placeholder stable. Values are returned by NO endpoint at any scope. Scopes `secrets:read|write|use`; mutations require an owner/admin or an exact service-key id in `PT_SECRET_MANAGER_API_KEY_IDS`; service keys also need write **and** use. Cap: 32 allow hosts, 16 header names, 16 bindings/sandbox, 4096-byte value.
- **Placeholder mode** (`mode: "placeholder"` on create, immutable): the binding's alias becomes an env var holding the binding's `pt_secret_…` placeholder, written into `env_vars` in the bind's own transaction and kept in sync by every bind/unbind/replace/delete (`orgSecrets/placeholderEnv.ts`), so every boot and exec path delivers it. The policy carries a `substitute` header-name grant per exact host and no placeholder; the host proxy (`substituteGuestRequest`) swaps a guest-written placeholder in those headers only, Basic auth included, toward the binding's own hosts, :443 with SNI = Host, once per request; anything it does not resolve goes out verbatim. Stored value is the bare credential (`value_has_scheme` refuses `Bearer …`); `mode` is bound into the value's AAD; headers default to `authorization`,`x-api-key`. Needs host `secretsV` ≥ 3; header mode still needs only 2.
- **Attach at create** (`POST /v1/sandboxes` `secrets:`, ≤16): resolves and binds inside the create transaction, and the egress each credential needs (its hostnames + the header it lands in) is derived and applied to the interface BEFORE first boot — so the box is never up with the destination reachable and the credential absent. An unresolvable entry fails the create. Read/replace/detach per sandbox with `GET|PUT /v1/sandboxes/:id/secrets` and `DELETE /v1/sandboxes/:id/secrets/:alias`; the GET returns descriptors only (no value, no placeholder) plus an `armed|arming|unavailable` verdict per binding, and the PUT is a declarative set-replace whose diff on (secret, alias, header) makes re-sending an unchanged set a genuine no-op. `alias` is the binding key (`env_name` is the same field under its original spelling; both accepted, both returned, always equal).
- **Crypto**: HMAC preview tokens `{s,p,g,x}` (generation gate + revocation); Ed25519 snapshot signing (`PT_SIG_PRIVATE_KEY`, `kid = sha256(pub)[:16]`, retired-key rotation, `PT_SIG_REQUIRED`), public key at `/.well-known/aec-snapshot-key.json`.

---

## 8. Host agent — VM runtime, networking, isolation

- **Command loop**: long-poll `commands/poll?max=4` (the control plane claims up to `hosts.poll_claim_max` instead, when set) → dispatch → `commands/complete`; `watchCHExit` publishes synthetic `failed-start` on unexpected VM death.
- **VM launch** (`launchCH`): `--seccomp true`, shared-memory + THP (`shared=on` is what snapshot/restore needs; the memory is not marked mergeable, so there is no KSM dedup), network interface, guest transport, `--device …iommu=on` per GPU.
- **Per-VM cgroup** (`cgroup.go`, via `systemd-run --scope` in `pt-vms.slice`): `CPUWeight=cpu×100`, `CPUQuota=cpu×100%`, `MemoryMax=ramMb×2+256`, `MemoryHigh=−64`, `TasksMax=1024`; unique unit name avoids systemd deactivation-lag collisions; falls back to bare exec if the slice isn't loaded.
- **Networking**: `pt-br0` (10.42.0.0/16); IP+MAC encode each other (recover on restore); idempotent network-interface setup; nft masquerade; per-sandbox egress chain inserted atop `forward` (matches `ip saddr`).
- **Guest RPC proxy** (`:18048`): TLS + optional mTLS + Bearer + sandbox-id allowlist; single-RPC, streamed read_file (≤256 MB), and PTY upgrade. Lets the CP run on a separate box.
- **Startup flow**: CID collision check → template preflight → rootfs clone → inject env into overlay (avoids the ~1 KB kernel-cmdline limit) → network interface → GPU claim → VM start → fix up the guest socket.
- **Self-heal**: `sweepOrphanCH` (60 s), `sweepOrphanTaps` (5 min), `sweepUnusedTemplateRootfs` (1 h, `PT_TEMPLATE_EVICT_AFTER_HOURS` 72), `recoverRunningVMs` on boot (survives host-agent restart; `KillMode=process`). `ksm.go` turns KSM on and raises its scan rate, but no guest RAM is marked mergeable (Cloud Hypervisor v52 rejects `mergeable` with `shared=on`), so it merges no guest memory.

---

## 9. Host agent — storage, snapshots, S3

- **CAS**: 1 MiB SHA-256 chunks + JSON manifest; chunk identity keys off **raw** plaintext SHA (so compression/version never multiplies chunk count). Local cache `/var/platinum/data/cas-chunks/<sha[:2]>/<sha>`.
- **zstd v2 codec** (`codec.go`): 4-byte magic `0xCA5F0002`, auto-detect v1/v2, hash-stable; `PT_CAS_COMPRESS=zstd` on producers (readers always handle both). ~4.5× on guest memory dumps.
- **Materialize**: idempotent (size + manifest-ETag sidecar); singleflight per template; parallelism 64 (`PT_CAS_PARALLELISM`); 256 MiB disk-space safety margin; filesystem clone (~0 ms).
- **Upload**: HEAD-dedup; per-sandbox pause→S3 mutex (kills rapid stop/resume races); manifest signed by CP.
- **Snapshots**: `snapshotVM` (pause→snapshot→resume, domain-separated manifest hash); `snapshotTemplate` (pool builder, clones the rootfs-template); `prepGuestForSnapshot` (sync+drop_caches+zero free RAM → more mergeable zero pages); a browser template's snapshot (`keepPageCache`) only syncs, so its image keeps Chromium's files in the guest page cache.
- **Restore**: **on-demand memory restore** lazy-faults memory → resume in ~700–900 ms vs ~9 s memcpy; `waitForUFFDPrefault` drains before pause (pausing mid-fault crashed the VM). Restore-mode history flip-flopped 5× in git log; the real culprit was the reaper, now fixed by tri-state `pingInvm`. Copy-mode restore is the fallback.
- **S3 stop-snap** (`PT_STOP_SNAP_S3`): async upload of rootfs+memory CAS after pause; `SnapRefs` only persisted if fully uploaded; cross-host fetch unpacks sidecar then materializes in parallel. `snap_version` bumped on upload; family-peer warm-chunk dispatch (≤2 peers).
- **Chunk warmer** (`warmer.go`): drains CP-pushed warm targets; parallelism 2; throttled by `PT_WARMER_CPU_LIMIT_PCT` (70).

---

## 10. Edge proxy (`apps/edge`)

- **HMAC verify**: parse `<payload>.<sig>`, check revocation set + expiry + sandbox + port + generation. Revocations via startup `SELECT` + `LISTEN pt_token_revoked` + 5-min safety poll.
- **CP-signed route hint** (`x-pt-route` + `x-pt-route-sig`): lets the CP gateway pass the route inline so firewalled hosts skip the Postgres lookup; falls back to local DB query.
- **Subdomain routing**: `<port>-<shortId>.sbx.<dom>` (regex parse, 200 ms route cache).
- **Auto-resume**: inbound HTTP to a stopped/archived exposed port fires `/resume` and polls until running (`AUTO_RESUME_MS` 30 s). Only after the port and token checks pass (`previewGate.ts`), and only when the sandbox's `auto_resume` is true; the CP refuses the host key's `/resume` with 403 `auto_resume_disabled` otherwise.
- **Token inputs**: `?t=`, `x-pt-token`, `x-pt-preview-token` (preview header), and `x-daytona-preview-token` (what the Daytona SDKs send). Public exposures skip the token. Bad token → 50 ms delay then 404.
- **Raw-TCP HTTP forward**: hand-parses HTTP/1.1 to accept >16 KiB headers (Bun `fetch` rejects them); `PT_EDGE_MAX_HEADERS_BYTES` (1 MiB). WebSocket upgrade with pre-open buffering (≤4 MiB).

---

## 11. In-VM agent (`hosts/invm-agent`)

- **Host-channel-only** `:18047` (no TCP — off the L2 bridge by design); loads the guest transport modules via `init_module(2)` (no guest modprobe needed); runs as PID 1.
- **Ops**: `exec` (+PTY), `read/write/list/stat/mkdir/delete` files, `disk_stats` (statfs), `free_temp_space` (conservative `/tmp` cleanup >24 h, never touches `/workspace`), `prep_snapshot` (scrub + sync + drop_caches + MADV_DONTNEED for memory-dedup), `reconfigure_net` (post-restore IP swap — **replies before** flushing the iface, since the flush kills the connection).
- **Managed processes**: `proc_start/list/logs/stdin/signal/kill/resize/wait` — a registry of processes owned by the agent rather than by a socket, so they outlive the RPC (unlike `exec`, which SIGKILLs its process group on return). Per-stream 256 KiB ring buffers (`PT_PROC_BUF_BYTES`), 64 live procs (`PT_PROC_MAX`), exited records retained 600 s (`PT_PROC_RETAIN_SEC`). Logs are base64 and offset-addressed by ABSOLUTE byte count, with an explicit `*_dropped` hole count — no U+FFFD mangling, and a reconnect resumes exactly. Survives pause/resume for free (the registry is guest memory, which the memory snapshot captures).
- **Live upgrade**: `agent_upgrade` verifies SHA-256 + ELF + `--version`, `rename(2)`s into place and `execve`s itself — same PID, same children, same fds, so it is safe at PID 1 and managed processes (and their buffers) survive the handover. In-flight RPCs on other connections are lost. `agent_info` reports `agent_version` + `caps` and doubles as the capability probe (an old agent answers `unknown op: agent_info`). See `docs/internal/guest-proc-protocol.md`.

---

## 12. SDKs / CLI / MCP

- **sdk-ts**: typed `Platinum` client; `Sandbox` methods (exec/sh/runCode/files/expose/fork/snapshot/pause/resume/archive/backup/delete); declarative `Template`/Image builder; `PlatinumError`.
- **sdk-py**: httpx client, `Sandbox`, `ExecResult.check()`.
- **secrets surface** (all three clients): `client.secrets.{create,list,get,update,rotate,delete,bind,unbind}` in TS, Python sync and `platinum.aio`; `pt secret create|list|get|rotate|rm|bind|unbind`. Every response is projected onto known metadata fields in the client, so no method or command can surface a value even if one were returned; wildcard `allow` entries are refused before the request. The CLI has **no `--value` flag** by design (shell history / `ps` / CI logs) — the value comes from a hidden prompt or stdin.
- **cli** (`pt …`): health, sandbox create/get/exec/sh/expose/delete, template list.
- **mcp** (`packages/mcp`, v0.3.0): JSON-RPC stdio server, **17 task-shaped tools** in four permission groups. read (`sandbox_list`, `template_list`, `fs_read`, `fs_list`, `fs_search`, `fs_stat`); exec (`run_command`, `run_code`); write (`fs_write`, `fs_mkdir`, `fs_delete`); manage (`sandbox_create`, `sandbox_delete`, `sandbox_expose`, `sandbox_unexpose`, `sandbox_revoke_exposure`, `sandbox_set_egress`). A fresh `pt mcp init` grants `read,exec,write` (11 tools); `manage` is opt-in. `sandbox_id` is optional on every exec/fs tool (exec reuse-or-creates the ephemeral default box, fs tools reuse-only). Every call routes through `@platinum-dev/sdk`; there are no git, session, fork, pause/resume, or metrics tools. Fails loudly if `PT_TOKEN` unset.

---

## 13. Environment-variable reference (selected)

| Var | Default | Where |
|---|---|---|
| `PT_PRODUCTION` | — | fail-closed secret refusal |
| `PT_CPU_OVERCOMMIT` | 5 | host-agent ticket multiplier |
| `PT_HOST_CPU_REFUSE_PCT` | 85 | scheduler real-CPU gate |
| `PT_HOST_DISK_PRESSURE_PCT` / `PT_VM_DISK_WARN_PCT` / `_CRIT_PCT` | 85 / 85 / 95 | reconciler |
| `PT_BACKUP_STALE_MULTIPLIER` / `PT_RESTORE_MAX_ATTEMPTS` | 1.5 / 3 | failover |
| `PT_FAILED_START_TTL_HOURS` / `PT_HOST_EVENTS_RETENTION_DAYS` | 24 / 7 | purges |
| `PT_AUDIT_RETENTION_DAYS` | 90 | org audit rows purge (0 = keep forever; org-less platform rows always kept) |
| `PT_HOST_HEALTH_AUTO_DRAIN_ERRORS` | 10 | auto-drain |
| `PT_REQUIRE_CGROUP_ISOLATION` | off | CP cordons a host whose heartbeat reports `cgroupIsolation.vmSlice=false` (no `systemd-run` / `pt-vms.slice`). Blocks new placement only; existing pinned sandboxes still start and resume. Clears on the next healthy heartbeat |
| `PT_CAS_COMPRESS` / `PT_CAS_PARALLELISM` | off / 64 | CAS |
| `PT_STOP_SNAP_S3` | on (if S3) | cross-host resume |
| `PT_WARMER_CPU_LIMIT_PCT` / `PT_TEMPLATE_EVICT_AFTER_HOURS` | 70 / 72 | host-agent |
| `PT_VM_NET_MBPS` / `PT_VM_DISK_MBPS` / `PT_VM_DISK_IOPS` / `PT_VM_DISK_BURST_S` | off / off / off / 1 | host-agent: per-sandbox Cloud Hypervisor token buckets (fleet profile 500 / 200 / 10000). NIC Mb/s each way; each guest disk MB/s and IOPS. `PT_VM_DISK_BURST_S=N` makes each disk bucket N seconds deep and refill over N seconds: the sustained rate is unchanged, a quiet disk can spend N seconds of it at device speed; see `vm_ratelimit.go`. An org's own `vmDiskMBps` / `vmDiskIOPS` / `vmNetMbps` (limits.org_overrides) replace them for its sandboxes; see `vm_disklimits.go` |
| `PT_CH_PRIVDROP` | off | host-agent: `1` execs every cloud-hypervisor through `setpriv --no-new-privs` with no capabilities; see `ch_privdrop.go` |
| `PT_CH_UID` | off | host-agent: a user name (installers create `platinum-vmm`) every cloud-hypervisor runs as instead of uid 0; see `ch_uid.go` |
| `PT_CH_UID_PER_VM` | off | host-agent: `1` runs every cloud-hypervisor as its own uid from `1610612736:65536` (gid = uid), its jail `0700` and owned by it, restore sources read through per-uid ACL entries; layered on the two above, unset falls back to them for the next launch; needs `infra/scripts/ensure-ch-uid-range.sh`; a host offers GPUs only with it; see `ch_pervm_uid.go` |
| `PT_BUILD_USERNS` | off | host-agent: `1` runs `template-from-docker.sh`'s package-install chroot in its own user and PID namespace (`--userns`); needs `infra/scripts/ensure-build-userns.sh`; see `build_userns.go` |
| `PT_BUILD_ROOTLESS` | off | host-agent: `1` runs spec, context and git builds' `podman build` rootless as `pt-builder` (`infra/scripts/pt-builder-podman.sh`, wrapper `--rootless`); needs `infra/scripts/ensure-build-rootless.sh`; see `build_rootless.go` |
| `PT_BUILD_VM` | off | host-agent: `1` runs every template build in a VM made for it, and no other way; the first such host switches its region; see `build_vm_room.go` and `docs/runbooks/build-vms.md` |
| `EDGE_HMAC_SECRET` / `EDGE_HINT_SECRET` / `AUTO_RESUME_MS` | — / — / 30000 | edge |
| `PT_SIG_PRIVATE_KEY` / `PT_SIG_REQUIRED` / `PT_SIG_RETIRED_KEYS` | — / prod=1 | snapshot signing |
| `PT_ADMIN_IP_ALLOWLIST` / `PT_SIGNUP_MODE` | — / open | auth |
| `PT_S3_*`, `PT_VSOCK_RPC_*`, `GPU_PCIS`, `PT_GPU_SCRUB_CMD`, `IP_OFFSET`, `IP_SLICE_SIZE` | — | host-agent |

---

## 14. Known gaps / dead paths (flagged, not auto-fixed)

These are **suspect**, surfaced by the audit — each needs a human decision.

1. **MCP dead tools**: resolved 2026-07-21. The server was rebuilt around 17 task-shaped tools (§12) that all route through `@platinum-dev/sdk`; the old `git_clone`, `session_create`, and `session_exec` tools (which targeted routes that never existed) are gone. No MCP tool now calls a missing endpoint.
2. **`git.md`** documents a full `/git/*` HTTP API that doesn't exist (banner already added; run git via `exec`).
3. **Webhook replay**: resolved. The signed body carries `ts` (per attempt) and `delivery_id` (stable across retries), and docs/webhooks.md tells receivers to refuse a stale `ts` and a seen id. Platinum cannot enforce it: a receiver that skips those checks still accepts a replay inside its own window.
4. **Webhook retry off-by-one**: code comment says "initial + 4 retries" but the loop delivers 6 attempts.
5. **Storage billing** (`storage.gb_hour`): schema + pricing exist, no emitter — never billed.
6. **`startSessionGc` no-op** (auth.ts) — legacy stub kept for caller compatibility.
7. **No host terminate API** (providers.ts) — intentional; manual cloud-instance deletion.
8. **"restoring forever"** edge case (reconciler.ts:169) — a restore that fails host-side once has no automatic remediation path; operator must intervene.
9. **Egress IP-spoof**: per-sandbox egress matches `ip saddr`, not the network interface, so a malicious guest can spoof its source IP to bypass the policy (egress.go) — anti-spoof hardening tracked separately.
10. **`restoreClone` passes `prefault=off`** while `loadAndResume` omits the flag (snapshot.go:542 vs pause.go:249) — worth confirming both clone paths agree on memory-fault behavior.
11. **`pt-base`**: resolved 2026-06-10 — a global `pt-base` (python:3.12-slim, 1c/512M/2G) is registered on prod via the from-image builder; the quickstart flow (create → run-code → delete) is verified against it.
12. **sshd hardening** is not baked into the guest build — guest sshd posture is whatever the base image ships (see SECURITY.md gaps).
