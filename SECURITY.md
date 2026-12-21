# SECURITY.md — Platinum threat model + posture

This is the v1 threat model. Plain language, no checklist theater. Each section says *what we're worried about*, *what we do about it*, and *what we don't do yet*.

## Trust boundaries

```
┌────────────────────────────────────────────────────────────────┐
│                  Internet                                       │
│                  ↑ ↓                                            │
│      ┌──────────────────────────┐                              │
│      │ Edge proxy (Bun) :80     │  HMAC tokens, default-private │
│      └──────────┬───────────────┘                              │
│                 │                                               │
│      ┌──────────▼───────────────┐                              │
│      │ Control plane (Bun) :3000│  Bearer tokens, org scoping   │
│      └──────────┬───────────────┘                              │
│                 │                                               │
│ ┌───────────────▼─────────────┐                                │
│ │ Postgres + host_commands    │                                │
│ └───────────────┬─────────────┘                                │
│                 │                                               │
│ ┌───────────────▼─────────────┐                                │
│ │ Host agent (Go), root       │  spawns CH, manages TAPs       │
│ └───────────────┬─────────────┘                                │
│                 │                                               │
│ ┌───────────────▼─────────────────────────────────────────┐   │
│ │ Cloud Hypervisor microVM (one per sandbox)              │   │
│ │  - control RPC: AF_VSOCK :18047 only (NO TCP listener)  │   │
│ │    host dials CH's vsock unix socket with CONNECT 18047 │   │
│ │  - sshd on :22 (for users who exposed SSH explicitly)   │   │
│ │  - user code in :anywhere                                │   │
│ └─────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────┘
```

Trust levels (highest to lowest):
1. **Host kernel + KVM**: trusted (we control the bare metal).
2. **Control plane + host agent**: trusted (we run them, root-equivalent).
3. **Edge proxy**: trusted but minimal-privilege (only DB-read, no shell).
4. **Per-org user (API caller)**: untrusted; can do anything within their org's sandboxes.
5. **Code running inside a sandbox**: hostile (could be LLM-generated).

## What we defend against

### 1. Sandbox escape (guest → host)

**Threat**: malicious code inside a sandbox tries to break out and access the host or other tenants' sandboxes.

**Posture**:
- **KVM hardware isolation**. Each sandbox is a microVM with its own kernel — not a Docker namespace. The standard KVM threat model applies (CVE-history is real but bounded). Far stronger than shared-kernel containers.
- CH runs with `--seccomp true`. Subset of allowed syscalls.
- Host kernel: **lockdown=integrity**, **SMT off** (no hyperthread side channels), **KSPP sysctls**.
- Host agent runs as root (needed for `ip tuntap`). **By default the per-VM CH process is root too, with the full capability set**: `systemd-run --scope` adds cgroup limits, not privilege limits, so a guest that escapes the VMM holds every capability on the host.
- **Opt-in privilege drop**: `PT_CH_PRIVDROP=1` in `/etc/platinum/host.env` plus an agent restart execs every CH launch (boot, resume, restore, clone) through `setpriv --no-new-privs` with an empty capability bounding, inheritable and ambient set. A launch with GPUs keeps none either: it gets an `RLIMIT_MEMLOCK` that covers its own guest RAM, and an ACL entry on the VFIO nodes of the devices it was assigned, removed before those devices are reset. A host offers GPUs only with `PT_CH_UID_PER_VM=1`, so that no other VM's hypervisor runs as the uid the entry names. CH needs nothing more: the agent pre-creates each TAP with no owner and already up, and every device and file CH opens is root-owned with owner bits that allow the access. The readiness self-test refuses a host whose `setpriv` cannot run that drop.

**Gaps**:
- CH runs in a per-VM cgroup scope (resource limits only), in the host's mount, network and PID namespaces, with no Landlock. It stays uid 0 with `PT_CH_PRIVDROP=1` alone, so an escaped VMM can still read and write root-owned files (the agent binary, `/etc/platinum/host.env`) and signal other root processes. `PT_CH_UID=platinum-vmm` moves it off uid 0 but runs every VM as that one user, which owns every jail. `PT_CH_UID_PER_VM=1` gives each launch its own uid and a `0700` jail owned by it, so one escaped VMM cannot open another sandbox's jail; it still holds the `platinum` group (to traverse `/var/platinum`), so data outside the jails that is world- or group-readable (template images, volumes) stays readable to it.
- No SEV-SNP / Intel TDX yet (CH supports Intel TDX; we haven't enabled it).

### 2. Cross-tenant traffic on the bridge

**Threat**: org A's sandbox sends packets to org B's sandbox over the pt-br0 bridge.

Every sandbox on a host shares one flat `10.42.0.0/16` on `pt-br0`, so guest-to-guest
traffic is switched by the bridge and never reaches the IP forward hook. `br_netfilter`
is not loaded on any host, so no `inet`-family rule sees a bridged frame at all. An
`inet` forward drop alone is therefore not isolation. Two layers, both installed and
re-verified by the host agent (not by an installer script, so they exist on every host
regardless of how it was built):

**Posture**:
- `table bridge pt_l2_v1`, a **forward-hook drop for pt-\* → pt-\* frames**. This is the
  layer that actually kills the switched path; it fires without `br_netfilter`.
- `chain inet platinum_filter pt_xtenant` at forward priority `-20`, which drops the
  **routed** path a guest can still reach with `ip route add <neighbour>/32 via 10.42.0.1`.
  That frame carries the gateway MAC, is routed by the host and re-emitted, so no bridge
  hook ever sees it. Priority `-20` runs ahead of every other chain in that table.
- **Per-TAP anti-spoof**: `tap_ip` / `tap_mac` sets bind each TAP to the IP and MAC the
  allocator gave it, dropping forged source addresses, forged ARP and forged MACs at the
  bridge's prerouting hook. This is what makes the `ip saddr` match the per-sandbox egress
  chains rely on trustworthy.
- Both cross-tenant drops **gate schedulability**: a host that cannot install them
  refuses to go ready. Anti-spoof deliberately does not, so a restart can never blackhole
  a running guest.
- Per-sandbox egress policy (nftables chain per TAP) plus an always-on metadata /
  link-local guard chain. Outbound NAT only via the host's `eth0`.
- **DNS under default-deny** (`hosts/host-agent/cmd/host-agent/egressdns.go`): every
  `:53` packet (UDP and TCP, any destination) of a sandbox whose policy denies by
  default is redirected to the host resolver on `10.42.0.1:18053`. It answers an A query
  only for a name the domain allow-list admits, with public addresses only (or ones inside
  an explicit address allow), and REFUSES every other name, so DNS carries no data out
  (no tunnelling). The proxy dials an allow-listed name only at public addresses, from the
  same 30 s cache. A policy that is not default-deny restricts no name, so its DNS is not
  redirected.
- **Fail closed**: a restrictive policy is refused (the start fails, a live
  `POST /network` answers `500 network_apply_failed`) when anti-spoof does not enforce
  for the sandbox's TAP (`PT_L2_ISOLATION=audit`, or the anti-spoof sets could not be
  applied), when nft refuses the chain, or when the proxy or the host resolver cannot
  listen. A live re-apply that fails part way leaves the chain dropping everything.
- **Guest-to-host input** (`chain inet platinum_filter pt_guest_in`, input priority `-10`,
  `internal/l2iso/guestinput.go`): anything a guest sends to one of the HOST's own
  addresses is dropped unless it is on a fixed allowlist: established/related replies,
  ICMP echo (the post-restore RX keepalive), ICMPv6 echo and neighbour discovery, the
  egress proxy port only for REDIRECTed connections, the cell S3 gateway, and the public
  edge (`:80`, `:443`, the direct TCP range) on the host's public addresses only (never
  RFC 1918, CGNAT/tailnet, loopback, link-local, ULA). IPv6 router solicitation and MLD
  listener reports are accepted too, so audit mode counts only real hits. Nothing else on the host (node exporter, sshd, the agent's RPC, a database
  bound to a private address) is reachable from a sandbox. It gates schedulability like
  the cross-tenant drops, and `netPolicyV >= 3` advertises it.

**Gaps**:
- **A guest can still reach a co-resident sandbox through the edge proxy.** The host's
  input chain accepts `:80` from the bridge and the edge proxy resolves preview routes
  from Postgres, so a guest that presents another tenant's signed preview `Host` header
  reaches that sandbox's exposed port. The traffic is host-originated, so no bridge or
  forward hook sees it. Preview URLs are internet-public, so this grants no privilege a
  remote attacker lacks — but "neighbours are unreachable" is not literally true. The
  guest input chain keeps this path (via the host's public address) on purpose and closes
  everything else on the host.
  The edge's peer gate (`EDGE_PEER_GATE`, `apps/edge/src/peerGate.ts`) closes it when
  enforced. It judges the connection's peer address before any route lookup: loopback and
  `EDGE_TRUSTED_PEERS` (the lane's control-plane addresses) pass, and a request from a
  guest comes from neither. Modes: unset, `off` or `0` (the default) serves every peer, so the
  path above is open; `audit` serves every peer and logs each untrusted one; `enforce` refuses
  untrusted peers with a 404 `peer-not-trusted`. `enforce` with no usable trusted address
  runs as `audit`, and a value that is not one of the three also runs as `audit`. It is set
  per host in the edge environment (OPS.md, "Turning on `EDGE_PEER_GATE`"). Direct TCP listeners are not gated.
- Anti-spoof is **IPv4 only**. Guest-to-guest IPv6 is covered (the bridge drop is
  ethertype-agnostic), but a guest can still forge an IPv6 link-local source toward the
  host.
- A `pt-*` bridge port with no binding (a VM the agent could not re-adopt after a
  restart) is **exempt** from anti-spoof (set `antispoof_exempt`); every bound TAP stays
  checked, and org secrets are withheld from the host until no port is exempt. The
  exempt guest can forge a source address, including a neighbour's. The whole chain is
  emptied only when the set apply itself fails; then new restrictive policies are
  refused, but a restrictive sandbox already running stays spoofable until the next
  60 s cycle re-arms. A restart into `PT_L2_ISOLATION=audit` leaves running restrictive
  sandboxes with their rules but spoofable.
- Anti-spoof binds the MAC, so a guest that rewrites its own `eth0` MAC or bridges nested
  containers straight onto `eth0` (macvlan) loses connectivity. Such a setup could not
  work anyway: the masquerade only matches `ip saddr 10.42.0.0/16`.
- No rate limiting on outbound bandwidth per sandbox.

**Operating it**: `PT_L2_ISOLATION=audit` in `/etc/platinum/host.env` plus an agent
restart downgrades the anti-spoof rules to counters. It does **not** turn the
cross-tenant drops off, and it does not bypass the schedulability gate. Read the named
counters (`c_xtenant`, `c_xtenant_routed`, `c_spoof_ip`, `c_spoof_arp`, `c_spoof_mac`)
before enforcing. Rolling the agent binary back leaves the nftables state behind with
nothing maintaining the sets, which would blackhole every sandbox spawned afterwards, so
a rollback must also run `nft delete table bridge pt_l2_v1` and
`nft delete chain inet platinum_filter pt_xtenant`. Verify a host with
`infra/scripts/verify-l2-isolation.sh`.

The guest input chain is configured from `/etc/platinum/host.env` (the agent's
environment, so a change takes effect on the next agent restart):
`PT_GUEST_HOST_TCP_PORTS=7470,5000` lets guests open deliberate host-local services (a
colocated CI cache, a registry mirror; default empty), and `PT_GUEST_INPUT=audit` is the
break-glass that downgrades the drop to the `c_guest_in` counter (there is no "off", and it
does not bypass the gate). A rollback to an agent that predates the chain leaves it
installed and still enforcing, just no longer reconciled; remove it with
`nft delete chain inet platinum_filter pt_guest_in` (then
`nft delete counter inet platinum_filter c_guest_in`).

### 3. Public exposure leakage

**Threat**: a user-exposed port leaks credentials or sensitive data to anyone who guesses the URL.

**Posture**:
- **Default-private**: every `expose` returns an HMAC-signed token (`?t=...`). Edge proxy rejects requests without a valid token with a 404.
- HMAC tokens scope: `(sandbox_id, port, expiry)`. Rotating the secret invalidates everything.
- nip.io URLs are predictable (port + sandbox_id). Token is the only secret.
- WebSocket upgrade goes through the same auth path.

**Gaps**:
- Revocation: `POST /:id/expose/revoke` adds one token to a revocation list (matched as an exact string); revoking a port and exposing it again bumps its generation, which retires every older token. Only canonical base64url verifies (`apps/edge/src/previewToken.ts`), so a revoked token cannot come back re-spelled.
- Tokens currently have a long default TTL (1 day). Should be a per-org policy.
- No TLS yet (edge proxy is HTTP only). Need a Caddy/nginx fronting layer with Let's Encrypt for production.

### 4. SSH compromise

**Threat**: stolen ssh key gives an attacker shell inside a sandbox.

**Posture**:
- Keys injected at create time via `ssh_keys[]`; rotated via POST /:id/ssh-keys.
- sshd is only reachable on a sandbox once the user explicitly exposes :22 (the guest sits behind the bridge-isolated, outbound-NAT-only `pt-br0`).

**Gaps**:
- sshd hardening (disable password auth, key-only, root-with-key-only, host keys baked at build time) is **not enforced by the repo's image build** — the guest's sshd posture is whatever the base template image ships. Harden it in your own template build.
- We don't enforce a minimum key strength.
- No 2FA / U2F.
- No SSH session audit (who logged in when).

### 5. Control-plane compromise

**Threat**: someone steals the admin token.

**Posture**:
- API keys hashed in DB (`api_keys.token_hash` is sha256, raw token never stored).
- All write paths audit to `audit_events`, now with actor attribution
  (`actor_user_id`/`actor_type`), outcome (`status`) and client `source`; a
  safety-net middleware logs any mutating `/v1/*` request whose handler forgot
  to audit, and better-auth sign-in/impersonation events are captured too.
  Org-scoped rows are retained `PT_AUDIT_RETENTION_DAYS` (default 90); org-less
  platform forensics rows (admin access, config changes, admin-token use) are
  kept indefinitely. Org owners/admins can read their org's trail at
  `GET /v1/audit` (+ the dashboard Audit tab).
- HMAC secret for edge-proxy tokens is separate from admin auth.

**Posture (cont)**:
- ADMIN_TOKEN/EDGE_HMAC_SECRET defaults are dev-only — the control plane refuses to start with the default value when `PT_PRODUCTION=1` is set.
- In-VM agent listens on AF_VSOCK only (no TCP on the bridge), so a compromised peer on `pt-br0` cannot reach `/exec` `/files` `/run-code` directly.

**Gaps**:
- No mTLS between host-agent and control-plane (they're on the same box for now).
- No audit log immutability (it's just a Postgres table — admin can DELETE rows).

### 6. Resource exhaustion (one tenant DoS's the rest)

**Threat**: org A creates 10000 sandboxes, fills the host, blocks org B.

**Posture**:
- Scheduler tracks `cpu_allocated`, `ram_allocated_mb`, `disk_allocated_gb` per host. Returns 503 `no capacity` when exhausted.
- Admission control at the API edge (see OPS.md → Admission control): a pre-auth token bucket ahead of every route, per-org write buckets, a per-org/per-IP spawn bucket, and concurrency lanes on the auth path that shed as `503` rather than queueing on the DB pool. The control loops (reconciler, leader lease, host probe) hold a reserved connection pool, so request volume cannot delay heartbeat processing into marking hosts `lost`.
- Guest RAM is not shared or deduplicated between sandboxes. Each guest's memory is its own `shared=on` mapping (required for snapshot/restore) and is never marked mergeable, so the host's KSM merges none of it.
- Reconciler frees zombie sandboxes within 5 minutes.

**Gaps**:
- **No per-org quota** (see GAPS.md N6). Today an org can in principle eat the whole host.
- The per-IP request buckets are a courtesy limiter, not a DoS control: the client IP cannot be forged through a forwarded header (only our own proxy layers and Cloudflare are trusted), but an attacker who owns many addresses can rotate the bucket key. The auth concurrency lanes and the reserved control-loop DB pool are what actually hold. Limits are also per-process, so a multi-CP deployment is N times looser.
- No bandwidth/disk-IO quota inside the sandbox.

### 7. Image supply chain and template builds

**Threat**: a malicious base image, or a hostile Dockerfile `RUN` step, attacks the host it is built on or a sandbox running next to it.

**Posture**:
- Any organization can build a template through the API: from an image, a declarative spec, an uploaded build context, or a repository URL (`apps/api/src/api/templates.ts`). A template is scoped to its organization; `global` is admin-only.
- Builds that run a Dockerfile (spec, build context, repository) use **rootful podman with `--network=host`**: the root host agent runs `podman build --network=host` (`hosts/host-agent/cmd/host-agent/templates.go`), so `RUN` steps run as root in the container and in the **host's network namespace**. Host networking avoids a netavark per-build-bridge race that failed builds.
- Builds are placed on **general-pool hosts** (`hosts.pool = 'general'` in the build-host pick, `apps/api/src/api/templates.ts`), the same hosts that run customer sandboxes.
- A **build egress guard** (`chain inet platinum_filter pt_build_out` on the output hook, `hosts/host-agent/internal/l2iso/buildguard.go`) matches sockets in the build slice (systemd's `pt-builds.slice`, cgroup `pt.slice/pt-builds.slice`, where every build process runs: `podman build` and its `RUN` steps, `template-from-docker.sh` and its package-install chroot, `git clone`, `podman pull`) and drops build traffic to every host-local address unless the socket receiving it belongs to the same build: in the slice and in the sender's own cgroup one level below it, a `RUN` step's `--cgroup-parent` leaf or a command's `systemd-run` scope (a build's own `127.0.0.1` server, never a concurrent build's; `pt_build_in` on the input hook decides at the first packet against the sender recorded in the `pt_build_peer` set and carries the verdict in the conntrack mark), IPv4 link-local (`169.254.0.0/16`, including cloud metadata), RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, which covers co-resident guests on `10.42.0.0/16`), CGNAT (`100.64.0.0/10`), and IPv6 loopback, ULA (`fc00::/7`), link-local (`fe80::/10`) and the metadata embeddings. DNS to the host's stub resolver and public egress stay open, so package installs work. `PT_BUILD_EGRESS` unset means enforce; `audit` only counts (`c_build_egr`).
- Built images live on the host disk under `/var/platinum/data/templates/<name>/` with restrictive perms.
- **Opt-in user namespace for the wrapper's chroot**: every build path, plain from-image included, ends in `template-from-docker.sh`, which chroots into the rootfs and runs the image's own `/bin/sh` and package manager there. `PT_BUILD_USERNS=1` in `/etc/platinum/host.env` runs that chroot as root of a user namespace mapped onto an unprivileged host range (`root:2147483647:4194304` in `/etc/subuid` and `/etc/subgid`, one 65536-id slot per concurrent build), in its own PID namespace, through an idmapped bind of the rootfs, so on-disk ownership is unchanged. `/sys` is read-only and `/dev` stays synthetic; network and cgroup are unchanged. A host without the range refuses the build instead of falling back to root.
- **Opt-in rootless `podman build`**: `PT_BUILD_ROOTLESS=1` in `/etc/platinum/host.env` runs the spec, build-context and repository builds' `podman build` as the unprivileged system user `pt-builder` through `infra/scripts/pt-builder-podman.sh` (rootless podman, `setpriv`, no PAM session), with its own image store on the data volume bind-mounted at `/var/lib/pt-builder` (`/var/platinum` stays closed to it) and its config root-owned in `/etc/pt-builder`. A `RUN` step is root of a user namespace whose host ids are `pt-builder`'s uid and `pt-builder:1073741824:268435456`. Rootless storage keeps container ids in the layers, and `template-from-docker.sh --rootless` exports from that store, so the rootfs is identical in owner, group, mode and type to a rootful build's (Dev, 2026-10-29). `--network=host` is kept, and each build runs in its own leaf `pt.slice/pt-builds.slice/r-<n>`, under the cgroup the egress guard matches, so the guard pairs it only with its own listeners, as it does a rootful build's `--cgroup-parent` leaf. `infra/scripts/ensure-build-rootless.sh` provisions it; a host without it refuses the build. From-image builds run no `RUN` step and stay rootful.

- **Build children get an allowlisted environment** (`hosts/host-agent/cmd/host-agent/buildenv.go`), never the agent's own (`/etc/platinum/host.env`: the fleet S3 key, the vsock token); the image's own binaries run under `env -i`. Every host-side write into an extracted rootfs resolves the path in-root first (absolute links restart at the rootfs, `..` stops there), and heredoc bodies are created `O_EXCL|O_NOFOLLOW`.

**Gaps**:
- With `PT_BUILD_ROOTLESS` unset, Dockerfile `RUN` steps (spec, build context, repository) still run as root in rootful podman in the host network namespace, on a host that runs other tenants' sandboxes. The guard filters where build traffic may go; it is not a container-escape boundary. With `PT_BUILD_USERNS` unset the wrapper's chroot is host root too, in the host PID namespace with its `/proc` mounted.
- With `PT_BUILD_ROOTLESS=1`, every tenant's build shares `pt-builder` and its store: a `RUN` step that escapes its container is `pt-builder` and can alter the cached layers a later build reuses (cross-tenant cache poisoning on that host). It stays in the host network namespace, so it can bind ports from 1024 up and reach the host's abstract unix sockets.
- A user-namespaced rootful `podman build` is not shipped: on podman 4.9.3 (Dev, 2026-10-29) a build with `--userns-uid-map` committed layers owned by the host-shifted ids and file capabilities in the namespaced (v3) form, which would break ownership and capabilities in the guest.
- `/var/platinum` is 0755 on part of the fleet, and sandbox disks and template rootfs files under it are 0644, so any local uid can read them there, including the host uid of an escaped user-namespaced build.
- The build guard does **not** gate schedulability. Installing it is best-effort (logged and reported in the heartbeat), so a host that fails to install it keeps taking builds. It is a no-op on hosts without `pt-builds.slice`.
- No image signature verification (cosign/sigstore).
- No content addressing (see GAPS.md N5).
- Users can't verify which template version their sandbox was built from.

### 8. Same-site previews and the dashboard session

**Threat**: a tenant's preview page (`*.sbx.platinum.dev`) runs in a visitor's browser. It is **same-site** with `api.platinum.dev` (both under `platinum.dev`, which is not on the Public Suffix List), so the browser attaches the `SameSite=Lax` session cookie to the requests it sends to the API.

**Posture**:
- `/v1` and `/internal` refuse a state-changing, cookie-authenticated request whose Origin is a preview, is `null` (an opaque origin: `referrerPolicy: 'no-referrer'`, a sandboxed iframe), or that the browser marks `Sec-Fetch-Site: same-site|cross-site` from a non-first-party origin (`apps/api/src/auth/previewCsrf.ts`). The dashboard reaches the API through its own origin's rewrite, so it is `same-origin`.
- The terminal WebSocket upgrade refuses a cookie-authenticated handshake from a preview or an opaque origin (WebSockets are outside CORS).
- Both proxy hops drop `Set-Cookie: pt.*` from guest responses.

**Gaps**:
- A preview's script can still set `document.cookie` for `Domain=.platinum.dev` (login CSRF when the visitor has no session) and `Domain=.sbx.platinum.dev` (cookie fixation into other tenants' previews). The fix is serving previews from their own registrable domain, or the sandbox domain on the PSL, and a host-only `__Host-` API session cookie.

### Audit 2026-11-11: known open items

Fixed in the same change: the PTXP link's rename/symlink/case bypasses and its fail-open policy file, the bearer over plain http, `Origin: null` CSRF, terminal WebSocket hijack from a preview, OAuth `*` minting API keys and changing membership, `provision-host` shipping `ADMIN_TOKEN` to hosts, the inference proxy forwarding the session cookie, `scratch_from` escaping a `sandbox:<id>` key, cross-org template-name lookups, GitHub App installation binding by a spoofed id, preview-token re-spelling, ptxp releases published from a commit not on `prod`, and four template-build paths from a tenant to host root: heredoc bodies written through a planted symlink, `template-from-docker.sh` writing through an image's own symlinks (`/sbin -> /etc/cron.hourly`), build children inheriting the agent's environment (fleet S3 key, vsock token), and scratch-disk `e2fsck`/`resize2fs` parsing a guest-written image outside the guestfs jail.

Still open, by priority:
- **PTXP releases are not signed.** The updater and `install.sh` check a SHA256 served from the same place as the archive. Sign releases (minisign/cosign) with a key in a protected Environment and verify against a public key compiled in.
- **The PTXP link defaults** (`exec`, `localhost`, write under `~`) let any process in a box act as the user on their computer. This is the founder's 2026-11-04 decision; with `exec` off, writes still need an allowlist of folders rather than a denylist to be a boundary.
- **Admin surface**: the admin IP allowlist covers `/internal/admin/*` but not `/v1/admin` (`clusterRoute`, `cacheNodesAdminRoute`), and takes the client IP from the leftmost `X-Forwarded-For`.
- **Host bootstrap**: `/install.sh` hands a bootstrap-token holder `EDGE_HMAC_SECRET`, fleet S3 keys and (without `PT_EDGE_DATABASE_URL`) the CP's `DATABASE_URL`; the token is reusable until `/register` and accepted as `?token=`.
- **`PT_SECRETS_KEY` rotation** re-seals webhook secrets only; app secret env, app git tokens, GitHub PATs and cloud-provider credentials stay under the old key.
- **Org roles**: any member can list and revoke every org API key and manage webhooks.
- **Fleet trust**: one CP→host bearer (`PT_VSOCK_PROXY_TOKEN`) and one shared, unconstrained trust bundle; root on one host can impersonate others to the CP.
- **Guest → private networks**: the guard chain blocks metadata, link-local and loopback only. The egress proxy dials as the host; it refuses loopback, link-local, CGNAT and the sandbox bridge, and an allow-listed name's non-public answers, but not the host's own public addresses.

## Cryptographic primitives in use

| Where | Primitive | Purpose |
|---|---|---|
| Edge HMAC tokens | HMAC-SHA-256 | Per-port URL signing |
| API keys | sha256 | Token-at-rest hashing |
| Snapshot manifests | Ed25519 | Signs the (sandbox, template, …) tuple; `/restore` rejects unsigned/invalid in prod |
| sshd inside VM | RSA-2048 / Ed25519 / ECDSA | Host keys + user keys |
| TLS to public users | none yet | TODO: Let's Encrypt + Caddy in front |

## Reporting

Open a security issue at `kortix/platinum` with the prefix `SECURITY:`. We'll respond within 48 h.

## Reporting a vulnerability

Report security issues privately through GitHub: the repository's **Security** tab, **Report a vulnerability** (https://github.com/kortix-ai/platinum/security/advisories/new). Please don't open a public issue. Include what you found, how to reproduce it, and the version or commit you tested.
