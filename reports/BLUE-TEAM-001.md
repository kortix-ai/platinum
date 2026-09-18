# BLUE-TEAM-001: reliability, security, tenant-isolation and operability review of ADR-001

Reviewer role: blue team (make it safe, isolated, operable, honest; not reject it).
Inputs: `reports/ARCH-CONTEXT.md`, `reports/ADR-001-architecture.md`, `reports/lix-readiness.md`, the
`pt-unified-volumes` worktree at `e724b5a5` (read-only), and the project memory notes named inline.
Scope addendum from the coordinator (2026-09-19): also review the **NFS-export shape** (storage node
mounts JuiceFS, exports over NFSv4 to compute hosts, virtio-fs re-export into guests) and add a
required **complete-loss recovery** section. Every latency/throughput number in the ADR is treated as
**unverified**; no recommendation below depends on one.

Severity marks: **MFB** = MUST-FIX-BEFORE-BUILD, **MFP** = MUST-FIX-BEFORE-PROD, **SF** = SHOULD-FIX.

---

## 0. Findings that change the plan (read these first)

| # | Sev | Finding | Evidence |
|---|---|---|---|
| 0.1 | MFB | **The CP's JuiceFS layer is single-filesystem by construction.** `juicefs_filesystem_bootstraps.namespace` is CHECK-constrained to the literal `'development'` and the string is hard-coded **127 times across 17 non-test CP files**. "Two cells (`legacy`, `cell-a`)" is not a `volumes.cell_id` column; it is threading a namespace through the bootstrap, enrollment, recovery-epoch, quota-recovery and host-capability code, plus relaxing a CHECK. Size it as such. | `apps/api/src/db/schema.ts:1394` (`namespace = 'development'` CHECK), `:1375`; `apps/api/src/juicefsHostCapability.ts:27`; `grep -c "'development'"` |
| 0.2 | MFB | **Port `:18048` is already taken.** The ADR puts the loopback object forwarder on `127.0.0.1:18048`; that is the host's vsock-RPC proxy port, firewalled to the CP and probed by `hostHealth.ts`. Pick an unused port (and never a wildcard bind). | `apps/api/src/hostHealth.ts:3,181,406-412`, `apps/api/src/invmAgent.ts:38`, `apps/api/src/scheduler.ts:189` |
| 0.3 | MFB | **"Cell" is already a product noun in this repo.** `hosts/host-agent/cmd/host-agent/cell_s3_gateway.go` / `cell_s3_forward.go` and `infra/celld/` are the Workers "cell runtime" (org-prefixed S3 gateway on the bridge address). ADR names (`volume_cells`, `X-Pt-Cell-Epoch`, `cell.degraded`) will collide in code search, alerts and on-call vocabulary. Rename the storage unit (e.g. `storage_cells` / `X-Pt-Store-Epoch` / `store.cell_degraded`). | `cell_s3_gateway.go:1-30`, `infra/celld/CREDENTIALS.md` |
| 0.4 | MFB | **The CP must not dial the storage node.** Barrier step 2 ("the CP reads `shipped_through` and `head_seq` from the cell's store agent") and "CP runs `juicefs fsck`" require CP-initiated connections to a node that is, by requirement, private-network only. The prod CP is not on the private network, and the rig CP is a Mac over Tailscale. Platinum's node pattern is node→CP heartbeat only; the cache node never accepts a CP call. Carry `head_seq`/`shipped_through`/`epoch` on the 5 s heartbeat and let the barrier poll the CP's own row; run fsck as a host command on a compute host. | `apps/api/src/api/cacheNodes.ts:1900-1931` (heartbeat is the only channel), `apps/api/src/cacheConfinement.ts:5-17` |
| 0.5 | MFB | **ADR state V2 `visible-to-api` is false today.** The `/v1/volumes/:id/files*` routes return `409 juicefs_direct_file_api_unavailable` for every JuiceFS volume, deliberately ("no direct object API may bypass per-volume mount confinement"). Either strike V2 or budget a host-mediated files API. | `apps/api/src/api/volumes.ts:3202-3206`; `apps/web/lib/storage-vocabulary.ts:52` |
| 0.6 | MFP | **No JuiceFS metadata backup exists in the repo.** The ADR relies on "`--backup-meta` dumps (hourly) are just objects and get shipped". `grep -rn "backup-meta\|juicefs dump\|juicefs load"` over `infra/`, `apps/api/src`, `hosts/` returns nothing. Whether CE's default hourly dump is happening on the rig is unknown; nothing verifies or restores it. See section 5. | grep result; `infra/scripts/juicefs-mount.sh:47-53` passes no `--backup-meta` |
| 0.7 | MFB | **Barrier "trivially satisfied under write-through" is wrong for pre-flip writes.** Objects acked by the store *before* the cell entered degraded write-through are still only node-durable. A barrier must still wait for `shipped_through >= target_seq` for those, or fail if the node is gone; only writes made after the flip are S3-acked. | ADR §3.2 step 3, §5.4 |
| 0.8 | MFB | **`hosts.juicefsConfigFingerprint` "becomes a set" and `hostSupportsJuicefs` "checks the volume's cell" are wire-version changes.** `hostSupportsJuicefs` requires **equality** on `JUICEFS_VOLUME_WIRE_VERSION`; the file itself warns that bumping it makes every not-yet-rolled host ineligible mid-rollout. Add a new column + a new independent wire constant (the `JUICEFS_USAGE_BATCH_WIRE_VERSION` precedent), never retype or bump. | `apps/api/src/juicefsHostCapability.ts:15-25`; `apps/api/src/db/schema.ts:358` |
| 0.9 | MFB | **The object endpoint is part of the host's filesystem identity.** The bootstrap fingerprint hashes `endpoint`, `bucket`, `prefix`; the CP stores it in `juicefs_filesystem_bootstraps.config_fingerprint` and refuses hosts that differ. `juicefs config --bucket http://127.0.0.1:<port>/...` (or a per-host `--bucket` override) changes that identity fleet-wide or per host, and the CP will de-schedule whichever side it does not expect. The re-point needs an explicit, CP-driven identity generation, not a mount-script edit. | `infra/scripts/juicefs-identity.sh:96-104`; `apps/api/src/juicefsHostCapability.ts:41-60`; `infra/scripts/juicefs-bootstrap.sh:150-165` (`verify_config`) |
| 0.10 | MFP | **Heartbeat schema is `.strict()`; new host fields 400 the whole beat and the host goes `lost`.** This exact defect took a host off the fleet in PR #759. Deploy order is CP first, hosts second, and every new heartbeat field must be optional on the CP before any host sends it. | `apps/api/src/api/hosts.ts:416-418,486`; memory `platinum-juicefs-pr759-live-findings` item 0 |

---

## 1. Tenant isolation

Context that decides most of this: JuiceFS CE applies the **filesystem name as the object-key prefix**
(`<fsname>/chunks/<a>/<b>/<sliceid>_<idx>_<size>`), and Platinum already forces
`PT_JUICEFS_S3_PREFIX == PT_JUICEFS_FILESYSTEM_NAME` for that reason
(`hosts/host-agent/cmd/host-agent/juicefs_volumes.go:849-857`). So a **cell == a filesystem == one
object prefix**, and inside a prefix nothing is tenant-keyed. Every byte of every org in the cell is
reachable by anyone who can speak S3 to that prefix. That is already true of every compute host today
(fleet S3 key in `/etc/platinum/juicefs.env`, meta password beside it), so the trust level "compute
host == can read every org in the filesystem" is pre-existing. The ADR adds new *listeners* at that
trust level; the review question is whether each new listener is at least as hard as S3 IAM was.

### 1.1 Path-by-path (object-tier shape)

| Path | Status | What closes it | Required change |
|---|---|---|---|
| Guest → its mount | Closed, unchanged | Per-attachment virtiofsd with `--sandbox` + `--cache never` + `--xattr` (`cgroup.go:396-412`, `shared_volumes.go:1491`), export pinned by `openat2(RESOLVE_BENEATH\|NO_SYMLINKS\|NO_MAGICLINKS)` (`juicefs_confinement_linux.go:1-10`), export root `/orgs/<org>/volumes/<vol>/live` | None. Keep the fd-pinned export; the storage tier change does not touch it. |
| virtio-fs re-export | Closed, unchanged | Same as above; one daemon per attachment, one export dir | None. (Locks are still dropped here; see §6.) |
| **Loopback forwarder (NEW)** | **Open as drafted** | Nothing yet. The ADR says only "loopback". A loopback listener is reachable by every process on the host, including `podman build --network=host` template builds that run **tenant-supplied `RUN` steps** (open P1, memory `platinum-audit-2026-07-25` item 2). Unauthenticated loopback == every org's build step can PUT/GET/DELETE any object in every cell mounted on that host. | **MFB.** Copy the write-gateway boundary exactly: bind `127.0.0.1:0`-style fixed port; refuse non-loopback peers (`shared_volume_write_gateway.go:965-971`); **require SigV4 with a per-mount locally minted access/secret pair** (`:640-651`, `:2907-2935`), handed to the `juicefs mount` process via its rclone-style config (`:2595-2605`) and **never** the real S3 secret. The real S3 credential moves *out* of the `juicefs` process environment (today `juicefs-mount.sh:22-24` exports `ACCESS_KEY`/`SECRET_KEY` into it) and lives only in the forwarder. Net effect: strictly fewer processes hold the fleet key than today. |
| Compromised host-agent | Pre-existing, unchanged | Host holds meta password + S3 key + root; can read any org in the filesystem today | None new. Gain: a per-host grant (below) gives the CP a kill switch it does not have for the S3 key (`hosts.regionalCacheEnabled` precedent, `hosts.ts:3093-3105`). |
| **Store agent HTTP surface (NEW)** | **Open as drafted** | ADR: "mTLS, bound to private IP". mTLS proves "a machine with a fleet cert", not "a compute host the CP currently trusts", and gives no per-host revocation. | **MFP.** Two grant kinds, both Ed25519 like `cacheGrant.ts`: (a) the **node ownership grant** the ADR describes (`cell_id`, `epoch`, `valid_until`); (b) a **per-host data-plane grant** carried on every request (`host_id`, `region`, `cell_id`, 45 s TTL, `purpose='platinum.store.data.v1'`, verified as in `regionalcache/grant.go:135-190` including purpose, region, lifetime and skew). A distinct purpose string is load-bearing: the verifier checks it, so a cache grant cannot be replayed at the store and vice-versa. Hosts pin the node's SPKI as cache topology already does (`cacheTopology.ts` `pin`, installer `SPKI_PIN_HEX`). Ops-only operations (bucket-root LIST, `DeleteObjects`, multipart) get a separate `purpose='platinum.store.ops.v1'` grant minted only for CP-driven fsck/gc host commands, so a stolen data grant cannot enumerate or bulk-delete a cell. |
| S3 keys | Pre-existing hazard, widened | `platinum-local-storage` carries an IP-scoped wildcard-principal bucket policy: any Scaleway principal from an allow-listed IP has `s3:*` (memory `platinum-s3-cred-split`). The leaked, unrotated fleet key is still live (memory `platinum-env-layout` OPEN #3). | **MFP.** The store node's shipper key must be a **new key, scoped to the cell prefix**, minted inside the bucket-owning project. Do not add the node's public IP to the wildcard policy. Prefer a bucket with no policy (prod's shape) or `platinum-storage-bench-disposable` for the rig. |
| `juicefs fsck` / `gc` | Pre-existing, now racy | Both run with the meta password and full store reach. `gc --delete` against S3 *directly* while the cell is write-back would see unshipped objects as absent (false "lost" from fsck) and could delete an object whose metadata commit landed after a LIST (same class as memory `platinum-cas-dedup-sweep-race`). | **MFB.** fsck/gc are CP-dispatched **host commands** on a compute host that mounts the cell, always through the forwarder's merged LIST, never direct-S3, never on the store node. `gc --delete` is refused unless the cell's `shipped_through == head_seq` snapshot precedes the LIST and the node epoch is unchanged at the end. Require the `ops` grant. |
| Snapshots / restores | Closed, unchanged; new blast radius | `juicefs clone` is metadata-only within the org's own volume tree. Cross-org would be a CP authz bug, not storage. New: a snapshot may reference **unshipped** blocks; node loss silently wounds snapshots too. | **MFP.** fsck after node loss must cover snapshot generations, not only `/live`; the `integrity` warning attaches to snapshots as well. |
| File API | N/A | 409 for JuiceFS (`volumes.ts:3202-3206`) | Strike V2 (finding 0.5) or design a host-mediated path with the same openat2 confinement. |
| Noisy neighbour (availability) | New | Unshipped bytes are never evicted; one org's write burst during an S3 slowdown consumes the cell's data budget → 507 → write-through for **every** org in the cell; if S3 is the thing that is slow, writes then fail for everyone. | **SF.** Per-volume unshipped ceiling (e.g. `min(quota, store.per_volume_unshipped_gib)`), 507 per volume before 507 per cell; surface `unshipped_bytes` per volume in the admin panel. |

### 1.2 NFS-export shape (storage node mounts JuiceFS, nfsd → compute hosts → virtio-fs)

What must be true, and what Platinum already does that must survive:

- **The boundary stays on the compute host, exactly as today.** One NFS export carrying every org is
  no blunter than one JuiceFS FUSE mount carrying every org, which is what every compute host has now.
  The per-attachment `openat2`-pinned bind export + per-attachment virtiofsd (`juicefs_confinement_linux.go`,
  `cgroup.go:396-412`) works on an NFS client mount unchanged (`RESOLVE_BENEATH` is VFS-level). **MFB:** keep
  it; do not replace it with per-org NFS exports (hundreds of orgs, `crossmnt`, fsid churn) as the
  isolation primitive.
- **uid/gid.** Guests write as arbitrary uids (root included) and expect them back, so the compute host must
  be exported `no_root_squash`. That is safe only because the compute host is already a fully trusted
  machine at the "reads every org" level. **MFB:** one `/etc/exports` line **per compute-host private IP**
  (never a CIDR), `rw,sync,no_subtree_check,fsid=<fixed>,no_root_squash,sec=sys`, NFSv4.x only
  (`vers=4.2`, rpcbind/mountd/lockd/statd for v3 disabled and not listening).
- **`sec=sys` trusts the client-asserted uid**, so any machine that can reach 2049 and is in `/etc/exports`
  is root on the whole filesystem. The export list + nftables per-IP allowlist *is* the authentication.
  Kerberos (`sec=krb5p`) would fix that but there is no KDC in the fleet; do not invent one for v1. Mark:
  "NFS authn == network allowlist" in SECURITY.md.
- **Subtree / traversal.** With `no_subtree_check` the server does not verify the handle is under the
  export; that is fine because the export is the mount root. A compute host can always traverse to any
  org (pre-existing). A guest cannot: the guest only ever sees its virtiofsd export.
- **New exposure the NFS shape creates that the object shape does not:** the storage node now holds the
  **JuiceFS metadata password and the S3 key** (it runs a client), so it joins the "compute-host trust
  level" set. It must get the same carrier discipline (`apply-host-juicefs-env.sh:168-197`,
  `juicefs-with-meta-password.sh`) and must never be reachable from a guest network.
- **Kernel nfsd over FUSE prerequisites (unverified, must be proven on hardware):** JuiceFS mounted with
  `-o allow_other`; `fsid=` mandatory (FUSE has no stable fsid); stale-handle behaviour across `nfsd`/JuiceFS
  restarts (`ESTALE` storms unless the FUSE server implements export/lookup-by-handle). Test:
  restart `juicefs mount` under load and count `ESTALE` on a client.

### 1.3 Isolation verdict

Nothing in either shape makes one tenant's bytes readable by another tenant **through a guest**, provided
the existing openat2 + per-attachment virtiofsd export is preserved. The new exposure is entirely at the
host/node tier: two new listeners (forwarder, store agent / nfsd) that must be authenticated and
firewalled at least as hard as the S3 credential they replace. As drafted, the forwarder is unauthenticated
loopback (MFB) and the store agent has transport-level but not per-host authn (MFP).

---

## 2. Credential handling

Redaction baseline to know: `audit.ts` `sanitizeMeta` only strips NUL (`apps/api/src/audit.ts:73-79`);
it does **not** redact secrets. Nothing secret may ever be placed in audit `metadata`, a host-command
payload (`rejectSharedVolumePayloadCredentials`, `hosts/host-agent/cmd/host-agent/shared_volumes.go:1006-1036`,
refuses any key containing secret/credential/password/accesskey/token), a heartbeat, or `argv`.

| Secret | Lives | Readable by | Rotates | Revoked | argv/env/log/audit leak risk | Verdict / change |
|---|---|---|---|---|---|---|
| `stok_` enrollment token | CP: sha256 only (`cache_node_bootstrap_tokens` pattern, `auth.ts:316-329`); box: `/etc/platinum/store-enroll-token` 0600 root during enrol, truncated after register (`install-cache-node.sh:969-971`) | Admin who minted it (shown once) | Single-use; TTL default 24 h, refused if <15 min left at plan approval (`cacheNodes.ts:31,40-45`) | Delete row (`cacheNodes.ts:1143-1149`) | Installer reads it **from stdin at a hidden prompt** (`:683-699`), passes to curl via a config file not argv (`:762-770`); shape-checked by regex before any DB work (`auth.ts:319`) | **Copy exactly.** Add `storeConfinement.ts` allowlist (only `/internal/store-nodes/register\|heartbeat\|enrollment/*`) and a `role:'store'` that fails every `role==='admin'` gate (`auth.ts:186-188`); the token must never be usable on `/v1`. |
| Store node `pt_live_` key | Box: `/etc/platinum/store-node-api-key` 0600 owned by the service user (`install-cache-node.sh:997`); CP: hash only | The service user, root | **No in-place rotation exists for cache nodes** (`cacheNodes.ts:1164`: re-enrol to change identity) | `POST /:id/disable` revokes all its api keys (`:1272-1288`) | Sent only as a bearer to the CP over HTTPS; `curl` config file at install | **SF:** add a `rotate-credential` admin action (mint new, deliver on next heartbeat, revoke old after the node acks) so a suspected leak does not force a re-enrol. Structural binding: `api_keys.store_node_id` + `store:*` scope, both required, contradictions fail closed (`auth.ts:386-390`). |
| Node data-plane TLS cert/key | `/etc/platinum/store-data-plane-{cert,key}.pem`, key 0600 service user (`:999-1000`); SPKI pin reported at register (`SPKI_PIN_HEX`) and delivered to hosts in topology (`cacheTopology.ts` `pin`) | Service user | Cert change == SPKI change == hosts refuse until re-registered | Disable node | Never leaves the box | **MFP:** who issues it? The ADR says "CP-issued CA (the JuiceFS meta CA pattern)". There is **no CP CA issuer** in the repo; the meta CA is a hand-made self-signed CA whose sha256 is pinned in the carrier (`juicefs-mount.sh:16`). Nearest prior art for CP-validated certs is `/internal/hosts/:id/vsock-cert` (`hosts.ts:1934-1966`: single cert, CA:TRUE rejected, SAN-IP checked). Either build a small CP signer with those checks or pin SPKI per node and per host (mTLS with per-host client certs, pinned both ways). Decide before build; do not leave "mTLS" undefined. |
| Client CA for mTLS (hosts → store) | Store: `/etc/platinum/store-data-plane-client-ca.pem`; hosts: client cert/key in `/etc/platinum` 0600 root | root on host | Re-issue + roll | Replace CA file, restart | none | **MFP:** hosts' client key is root-only and one guest→host escape away; that is acceptable only because the per-host **grant** (short-lived, CP-revocable) is the real authorization. mTLS alone is not. |
| CP-signed grants | Seed in CP env `PT_STORE_GRANT_PRIVATE_KEY` (or reuse `PT_CACHE_GRANT_PRIVATE_KEY` with a **different purpose**), `kid` rotation with ≤4 previous public keys (`cacheGrant.ts:3-4,26-27,105-115`) | CP process | kid rotation | Stop issuing (node/host loses grant in ≤45 s) | Grant tokens ride in heartbeat responses; **never** audit or log them (`rejectSharedVolumePayloadCredentials` treats `token` as a secret key name: keep that discipline) | **MFB:** a missing signer must fail **loud** (503 at register, `cacheNodes.ts:767-769`), because the rig CP without the signer silently disabled L2 (memory `platinum-rig-l2-jang-cache-node`). Store agent with no grant serves 503 `no_grant`, as the ADR says. Grant payload must carry `cell_id` and `epoch`. |
| Store node S3 shipper key | `/etc/platinum/store-agent.env` 0600 root, read by systemd `EnvironmentFile` (unit runs as unprivileged user, `platinum-cache-agent.service`) | root; the process via its own environ | Write file + restart (ledger resumes) | Scaleway console | Must never be in the installer (which is served **unauthenticated, byte-verbatim, zero interpolation** precisely so it can be, `server.ts:648-668`), never in argv; SDK reads env | **MFP:** deliver it **once in the register response** (the same channel that delivers the node key today, `install-cache-node.sh:816-867`), store 0600, and add a heartbeat-flagged re-delivery for rotation. **Prefix-scoped, new key** (section 1). **Recommend no `s3:DeleteObject` permission for the node**: let deletes be issued by the compute host's forwarder (hosts already hold delete-capable keys) and have the node only tombstone locally; a fenced-but-buggy old primary then physically cannot delete from S3, which is stronger than the ADR's "requires a fresh grant check". |
| JuiceFS metadata password | Compute hosts only: `/etc/platinum/juicefs-meta-password` 0600, injected as `META_PASSWORD` env by a wrapper that unsets every `PT_JUICEFS_*` before exec (`juicefs-with-meta-password.sh`), carrier `juicefs.env` 0600 (`apply-host-juicefs-env.sh:168-197`) | root | Manual: rewrite file, remount | Change the DB role password | Never argv; mount output goes through `juicefs-safe-log.sh` because JuiceFS prints the meta URL on error | Object-tier shape: **not on the node** (ADR §5.2), good. **NFS shape: the node becomes a client and must get this carrier verbatim** (section 1.2). |
| Fleet S3 key in `/install.sh` | `GET /install.sh` embeds `PT_VOLUME_S3_*` and the vsock token, gated by `denyUnlessBootstrapped` since PR #225 (`server.ts:687-693`) | Anyone with a valid `htok_` | Owed rotation, still not done (memory `platinum-install-sh-gate-pr225`, `platinum-env-layout` OPEN #3) | n/a | Was a P0 unauthenticated leak | **The storage-node installer must be a copy of `install-cache-node.sh`, not of `/install.sh`.** It embeds nothing and is provably secret-free; add a source-level guard test like `installCacheNodeSh.guards.test.ts` asserting zero `process.env` reads and zero template interpolation in the serving handler. |

Two leak surfaces the ADR does not mention:

- **Heartbeat/admin panel telemetry.** The write gateway's heartbeat metrics comment is the standard:
  "no tenant, bucket, object key, endpoint, credential, header, or file content crosses the boundary"
  (`shared_volume_write_gateway.go:94-96`). Store-node heartbeat fields are counters and seqs only; the
  `integrity` file list goes to the org-scoped volume row, never to a fleet heartbeat.
- **Forwarder logs.** JuiceFS keys are not secrets, but the forwarder must not log request signatures or
  `Authorization` headers (observability `beforeSend` already redacts auth headers; keep the forwarder's
  own logging behind the same rule).

---

## 3. Network exposure

Starting state: `midday-hot-storage` has **only a public IP**, no Private Network, no Tailscale. Elastic
Metal has no provider security groups; the host firewall is the only firewall. `infra/01-bootstrap.sh:285`
accepts `22,80,443,3000,8080` from anywhere on the input chain and `:282` accepts all loopback ahead of any
port rule; a storage node bootstrapped with fleet scripts would inherit that.

### 3.1 Object-tier shape: what must be true before the node may hold a tenant byte (all MFP)

1. **Private Network attached and the VLAN interface actually configured.** The Scaleway attachment alone
   does nothing; `/etc/netplan/60-platinum-pn.yaml` is hand-written and the installer never writes it
   (memory `platinum-new-host-missing-private-network`). Both compute hosts and the node need it.
   Verify: `ip -br -4 addr | grep 172.16.` on all three; `ip route get <node-pn-ip>` on a compute host
   shows `dev pn<vlan>`, not the public gateway.
2. **Store agent binds the PN address only**, refusing wildcard, public, loopback-for-a-managed-node and
   CGNAT/Tailscale addresses. The cache installer already enforces this (`install-cache-node.sh:306-327`)
   and plan approval refuses loopback/non-private endpoints (`cacheNodes.ts:1069-1073`). Copy both.
3. **TLS required for a non-loopback listener; client CA → `RequireAndVerifyClientCert`**
   (`install-cache-node.sh:547-550`, `cmd/cache-agent/main.go:478-513`). Plus the per-host grant (section 1).
4. **Metrics/admin listener loopback-only**, enforced in code (`main.go:163-166`).
5. **Host firewall on the node, default-deny inbound on the public interface**: allow only SSH from the
   operator bastion/tailnet (add Tailscale for *admin SSH only*; it is not the data path and the installer
   refuses 100.64/10 for the listener anyway). On the PN interface allow the store port **from the
   compute-host IPs only** (per-IP set, updated by the installer from CP topology, not a subnet).
6. **Never publicly reachable:** the store port, metrics, `:2049`/rpcbind (NFS shape), Postgres (never
   on the node), the JuiceFS `--metrics` port (`9567`, `juicefs-mount.sh:52`; NFS shape only).
7. **Compute hosts: forwarder on `127.0.0.1:<new port>`**, and the input-chain rule for the store port on
   the PN interface is outbound only; nothing new listens on the bridge. Re-run `verify-l2-isolation.sh`
   after the host-agent roll (bridge/routed drops must be untouched).
8. **Systemd hardening copied from `platinum-cache-agent.service`** (unprivileged user, `ProtectSystem=strict`,
   `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, `CapabilityBoundingSet=` empty, `ReadWritePaths` for
   the data root only).

Verification (checkable, from three vantage points):
- From an unrelated Internet host: `nmap -Pn -p 1-65535 51.159.203.252` → only `22` (or nothing if SSH is
  tailnet-only). Record the scan in the runbook.
- On the node: `ss -ltnp` shows the store port bound to the PN address, metrics on `127.0.0.1`, nothing on
  `0.0.0.0`/`::`.
- From a compute host over the PN: `curl --cacert <ca> --cert <host-cert> --key <host-key> https://<pn-ip>:<port>/healthz` → 200;
  the same without the client cert → TLS failure; with the cert but no grant → 401 (`regionalcache/server.go:283-287` shape).
- From a compute host over the public IP: connection refused/timeout.
- From inside a sandbox: `curl http://10.42.0.1:<port>/` and the PN IP → both fail (bridge input chain).

### 3.2 NFS-export shape additions

- **NFSv4 only, `sec=sys`, per-IP exports, nftables per-IP allowlist on the PN interface for `2049/tcp`.**
  Everything v3 (`rpcbind 111`, `mountd`, `statd`, `lockd` UDP) disabled and verified absent in `ss -ltnup`.
- **Never over the public IP, never over Tailscale as the steady-state transport.** If the PN cannot be
  attached in time, the rig precedent is a VXLAN-on-tailnet link (`pt-l2-vxlan.service`, memory
  `platinum-rig-l2-jang-cache-node`); that is acceptable for the rig, not for prod.
- Kerberos would be the only way to make NFS authn stronger than the allowlist; not for v1, and say so
  in SECURITY.md so nobody assumes otherwise.
- Kernel nfsd has no per-request rate limiting or auth-failure counter; the only observability is
  `/proc/net/rpc/nfsd` and the firewall counters. Add named nftables counters for dropped `2049` attempts.

---

## 4. Failure and recovery operability

Detection prior art to copy: node silence → `cacheNodeStaleWatch.ts` (5 min silent → one Better Stack
message, 1 h suppression, cleared on return; `:1-35`), per-beat `disk_healthy` / `last_disk_error` /
`storage_guard_error` with 3-beat depool/repool hysteresis (`cacheTopology.ts:40-41`,
`cacheNodes.ts:1900-1931`), `diskHealthy` flipped on `ENOSPC`/`EROFS`/`EIO` (`regionalcache/store.go:1350-1366`),
RAID via `/proc/mdstat` polling because `mdadm --monitor` has no mail/program configured
(`hosts/host-agent/cmd/host-agent/observability.go:287-362`, host-agent only; the cache-agent has no RAID
watch), fleet alerts via `apps/api/scripts/alert-cron.ts` (`host_silent`, `host_disk`, `host_disk_critical`,
`backup_stale`).

Two lessons that must shape every row below: **a heartbeat that blocks on disk work outlives its grant**
(synchronous `ReapDisk` stalled beats 38-53 s against a 45 s grant TTL, memory `platinum-rig-l2-jang-cache-node`),
and **a stalled beat can carry stale state** (memory `platinum-phantom-reap-stale-heartbeat-list`). The
store agent's heartbeat goroutine must never wait on fsync, eviction or ship work, and must stamp the
sequence numbers at send time.

| Scenario | Detected by | Automatic response | Operator runbook | Customer sees |
|---|---|---|---|---|
| Storage-node loss (unplanned) | Forwarder probe fail (3/10 s) → host heartbeat `store_unreachable`; CP `storeNodeStaleWatch` (5 min) → page `store.node_silent`; cell row `degraded_since` | Forwarders → write-through; reads of shipped objects fall through; CP flips cell `degraded` and freezes barriers at `node-durable` | 1) confirm power/disk state via console; 2) if disks intact, bring node back → grant re-issued **same epoch**, ledger resumes; 3) if gone, `promote` a replacement (epoch+1), dispatch fsck host command per volume, attach `integrity` warnings (section 5) | Writes slower; reads of the last `ship_lag` seconds of *other hosts'* writes EIO on those files only; barriers return `failed{store_epoch_changed}` after promotion; dashboard banner on affected volumes |
| Store-agent crash/restart | systemd `OnFailure` alert unit (`platinum-cache-agent-alert.service` pattern) + heartbeat gap; forwarder probe | Restart (`Restart=on-failure`, `RestartSec=2`); on start the agent **rebuilds `head_seq`/`shipped_through` from the fsynced ledger before serving**; forwarders stay write-through until a probe + current grant succeed (ADR pre-mortem 4, keep it) | Check `journalctl -u platinum-store-agent`; if the ledger fails to replay, do not "fix" by deleting it: treat as node loss | ≤10-20 s of write-through latency; nothing lost |
| Ship backlog growth | Heartbeat `unshipped_bytes`, `ship_lag_s`, `ship_error_count`; alert-cron `store_ship_lag` warn at 30 s, page at `store.ship_lag_hard_s`; **no page while backlog is falling** (ADR pre-mortem 2) | At hard lag: cell → write-through so the exposed window stops growing (ADR) | Check S3 health, shipper worker errors, node NIC; raise workers; if S3 is throttling, do not add workers | Barriers sit in `node-durable` longer; SDK `barrier(timeout=)` returns `timed_out` with the current rung, never "durable" |
| S3 outage/throttle | Same as above + shipper 5xx/503 counters; **also** the CP's existing `objectStoreHealthy` probe from compute hosts (`juicefsAdminHealth.ts`) | Backlog grows; at 95% fill the ADR flips to write-through, **which then fails writes because S3 is the thing that is down**. Honest behaviour: keep accepting node-durable writes up to the hard ceiling, then return `ENOSPC`-class errors per volume | Page `store.s3_unreachable`; watch fill; if fill approaches the ceiling, decide between (a) extending the ceiling temporarily and (b) accepting write refusal | Writes continue (node-durable) until the cell fills; then writes fail with a clear code (`volume_store_full_s3_unavailable`) |
| Disk-full (node) | Heartbeat `used_bytes` vs `capacity_bytes`; eviction trigger 80%, hard stop 95%; `disk_healthy=false` on `ENOSPC` (`store.go:1350`) | Evict shipped LRU; 507 to PUT above the ceiling → forwarder write-through | Confirm eviction is running (`evicted_bytes` counter moves); check for unshipped growth (see backlog); never `rm` under `objects/` by hand | Slower writes; nothing lost |
| ext4 remounted read-only | `EROFS` on the sentinel write → `disk_healthy=false` (`store.go:1350-1366`; make the sentinel write-fsync-readback, as the JuiceFS host probe does) → 3 bad beats → CP depools (`cacheTopology.ts:40`) + page `store.disk_unhealthy` | Agent refuses PUT/DELETE (serve GET only for the read-only grace), forwarders → write-through | Treat as node loss with intact ledger: `fsck` the array, remount, restart agent; grant re-issued same epoch | Write-through latency; unshipped objects readable (GET still served) |
| RAID1 degradation | **No detection exists for a non-host-agent node today.** Port `raidwatch` (`observability.go:350-362`) into the store agent: poll `/proc/mdstat`, report `md_degraded`, `md_resync_pct` on the heartbeat; page `store.raid_degraded` | Node keeps serving (RAID1 tolerates one disk) but the CP marks the cell `at_risk` and **pauses eviction** so shipped copies are retained as long as possible | Replace disk (Scaleway ticket), `mdadm --add`, watch resync; if the second disk fails during resync, node loss | Nothing until a second failure |
| Cell move interrupted mid-copy | Existing operation model + `juicefsOperationRecovery.ts` re-drive; target volume `state='migrating'`, source `write_locked` (`schema.ts:1020`) | Resume copy from the manifest; verification step (§4.3 of ADR) fails closed; target deleted, source unlocked | If the resumed copy fails twice, `rollback` (documented) | Source read-only during the move (already the contract); status via `operation_id` |
| CP loss | Existing fleet alerts (`cp_cannot_see_fleet`) | Forwarders keep persisted routing (ADR pre-mortem 4); **grants expire in 45 s** → nodes stop accepting PUT/DELETE → write-through → then S3 direct. Data plane survives; barriers cannot progress | Restore CP; nodes re-grant on first heartbeat | Write latency rises after 45 s; barriers 503 |
| Forwarder (host-agent) restart | Host-agent `OnFailure` alert; `hosts.ts` state; forwarder `mode` on heartbeat | Starts in write-through until routing + probe + grant are current (ADR pre-mortem 4). Note the grant-less window opens every restart (memory `platinum-l2-fill-queue-and-grant-window`: 4-5 s, 86 false pages/day). **Do not page on it**: gate any "forwarder degraded" alert on ≥5 min continuous degradation, the PR #1108 pattern | Nothing unless it persists | A few seconds of write-through |
| **NFS shape: storage node loss / nfsd hang** | Compute host: NFS client RPC backlog and retransmits (`/proc/self/mountstats`, `nfsstat -c`), `hung_task` kernel warnings, host-agent probe of the mount **under `timeout(1)`** (memory `virtiofs-guest-mutex-wedge`: never guard a mount by fstype+path) | **None safe.** With `hard` mounts every process touching the mount enters D state, including every virtiofsd; guests hang inside FUSE requests, and the guest virtio-fs driver's global mutex wedge means the guest cannot even remount later. With `soft,timeo=,retrans=` you get `EIO` in guests and the documented NFS soft-mount write-ambiguity hazard. The object-store fall-through path has **no D state anywhere** (HTTP with timeouts) and is the decisive operability difference | Hard mount: reboot the compute host (every sandbox on it) or restore nfsd on the same IP; soft mount: guests see errors, host stays alive | Hard: all sandboxes with attachments freeze, then are killed by the reboot; soft: I/O errors on the volume until the node returns |

Items in the ADR with **no detection path at all** as drafted: RAID degradation on the node; ledger
replay failure on restart; SHA mismatch at ship time is "alert + re-read" with no counter or alert name;
store-side clock skew against grant validity (`grantClockSkew` exists in the verifier; expose
`grant_rejected_skew` on the heartbeat); forwarder mode per host (needs a heartbeat field so the admin
panel can show "N hosts write-through" instead of the L2 blind spot that hid 638k errors/day).

`backup_stale` note: that page lags a fix by up to one retry-backoff interval because it measures unprotected
time from the *last failure's* `finished_at` (memory `platinum-backup-stale-alert-lags-fix`). Give the new
store alerts a **clearing condition** derived from the current heartbeat (`shipped_through == head_seq`
clears `ship_lag`; a fresh beat clears `node_silent`), not from the last failed attempt, so they do not
inherit the same lag.

---

## 5. Provable recovery from COMPLETE loss of the storage node (required section)

Two independent stores must survive: **metadata** (managed Postgres) and **object data** (Scaleway S3 for
the shipped set, the node's NVMe for the unshipped set).

### 5.1 What is on the node and what dies with it

| Shape | On the node | Lost on complete node loss |
|---|---|---|
| Object tier (ADR) | Unshipped objects + ledger + hot shipped copies | Exactly `unshipped` at the moment of loss (the ADR's RPO); every file, in every org, in every snapshot, whose block set intersects it |
| NFS + write-through JuiceFS client on the node | Client block cache only | Nothing durable (writes hit S3 before ack, as today); availability only |
| NFS + `--writeback` JuiceFS client on the node | Staged blocks in the client cache dir (CE: "lost if the client cache dir is lost"; invisible to other clients, but there are no other clients in this shape) | Staged-but-unuploaded blocks; **no ledger, no per-object receipt, no barrier**; only the coarse `juicefs stats` staging gauge |

### 5.2 Metadata (Postgres) backup that must exist

- **Where metadata is**: Scaleway managed Postgres 17.11, in-region, 1.4 ms from the hosts, TLS pinned
  (memory `platinum-juicefs-rig-topology`); never on the storage node (ADR §5.2, correct).
- **Backup 1: managed-DB automated backups.** Scaleway RDB automated backups exist; **schedule, retention
  and whether point-in-time recovery is enabled for this instance are unverified**. Production gap until
  someone reads it off the console and records it in `OPS.md`.
- **Backup 2: JuiceFS metadata dumps.** CE `juicefs mount --backup-meta` (default 3600 s) writes
  `<prefix>/meta/dump-<ts>.json.gz` into the object store from one writable client. **Nothing in the repo
  sets, verifies, lists or restores it** (finding 0.6). Required: (a) pass `--backup-meta` explicitly in
  `juicefs-mount.sh`; (b) a nightly host command that lists `meta/` through the forwarder, verifies the
  newest dump is < 2 h old and `juicefs load --dry-run`-parses it, and reports `meta_dump_age_s` on the
  heartbeat; (c) alert-cron `juicefs_meta_dump_stale` at 3 h. In the object-tier shape the dump is an
  object like any other and only becomes durable when **shipped**; the ship watermark applies to it.
- **RPO for metadata**: `min(RDB backup interval, dump interval)`; with only the dump, up to 1 h of
  metadata (files created/renamed/deleted in that hour). Objects written in that hour still exist in S3
  (JuiceFS never overwrites) but are unreachable and will be collected by a later `gc`.
- **Verification that must be demonstrated on hardware**: restore the newest dump into a scratch database
  (the abandoned `juicefs_dev` on allen-metal is a usable target; do **not** delete it, memory note) with
  `juicefs load`, mount it read-only on a compute host with the real bucket, and diff a sampled file set
  against the live filesystem. Until this drill has run once, metadata recovery is **assumed, not proven**.

### 5.3 Object data

- **Durable set**: S3 objects under the cell prefix with `shipped` in the ledger. S3's durability is
  Scaleway's claim; Platinum cannot demonstrate it and should not restate it as its own.
- **Verification**: weekly node scrub (ledger SHA vs bytes, ADR pre-mortem 1) **plus** a weekly sampled
  S3 read-back: N random shipped keys per cell, `GET` + SHA compare, reported as `s3_scrub_mismatch`.
  Without the S3-side sample the ledger's `shipped` flag is trusted forever after one ETag match.
- **fsck**: `juicefs fsck --path <volume live and every snapshot generation>` as a host command through the
  forwarder (section 1), never direct-S3; output lands as an org-scoped `integrity` record listing paths
  and byte totals.

### 5.4 Restore runbook (object-tier shape), in order

1. **Fence**: CP increments the cell epoch (all barriers in flight fail `store_epoch_changed`; forwarders
   already in write-through). Do not run `gc --delete` anywhere from this point until step 7.
2. **Metadata**: if managed PG is intact, nothing to do. If it is not: restore the RDB backup/PITR, or
   provision a fresh database and `juicefs load` the newest shipped dump. Confirm `filesystem_uuid` equals
   `juicefs_filesystem_bootstraps.filesystem_uuid` (hosts refuse a UUID mismatch, `juicefs-bootstrap.sh`
   `verify_config`). A restore into a **new** UUID requires a CP-driven identity generation (finding 0.9).
3. **Promote replacement node** (epoch+1), cold; it fills from S3 on demand.
4. **Remount** compute hosts through the existing attachment relocation machinery
   (`juicefsAttachmentRelocationSafety.ts`), cell still in write-through.
5. **fsck** every volume and snapshot generation in the cell; write `integrity` records; notify affected
   orgs; expose `lost_bytes`, `lost_files[]`, `last_durable_barrier_id` per volume.
6. **Customer recovery**: restore from the newest snapshot whose barrier succeeded before the loss, or
   accept the loss. The product cannot recover those bytes.
7. Only after fsck completes on every volume: re-enable `gc`, re-enable write-back for the cell.

RTO: steps 1-4 are minutes if metadata is intact; step 2's PITR/`load` on a large filesystem is
**unmeasured**; step 5 is proportional to file count (unmeasured). Mark all three as production gaps
until timed on the rig.

### 5.5 NFS shape restore

Same steps 1-2 and 5-6. Step 3 becomes "stand up nfsd on a replacement node with the same PN IP or update
every compute host's mount", and every compute host with a hard mount must be rebooted (section 4). If the
node ran `--writeback`, step 5 is the only way to learn what was lost, and there is no watermark to bound
it; treat it as "up to the writeback flush interval plus any backlog", unknowable after the fact.

### 5.6 What cannot be demonstrated on the available hardware (state as gaps)

- Managed-Postgres PITR/backup restore (needs console access, a second instance, cost approval).
- Scaleway S3 durability and cross-AZ behaviour (not Platinum's to prove).
- A real disk failure (no spare disk to pull; `mdadm --fail` simulates the software path only).
- Node loss with a **large** backlog (would need a deliberately throttled S3 path).
- Any latency number in the ADR (1-3 ms LAN PUT, 50-150 ms S3, "minutes to seconds"): none measured;
  the fio hosts (`scw-happy-kalam`, `scw-distracted-carson`) are for that, and the NFS shape needs the same
  measurements *through* nfsd + virtio-fs before either shape is preferred on performance grounds.

---

## 6. Honesty of the customer-facing contract

### 6.1 State names

Problems with the drafted ladder: `node-durable` sounds like "on a durable node" and hides that it does
not survive one machine; `s3-durable` names a vendor tier in a customer flow (hard constraint D says never
expose backend selection); `replica-durable` is a promise-shaped name for something unavailable; the
public `durability.class: 'node-writeback'|'s3-sync'|'host-local'` exposes mechanism, not meaning.
Proposed customer-observable names (API enum + UI label + one-line meaning; the API returns the enum,
the docs carry the sentence verbatim):

| Rung | Enum | UI label | Sentence |
|---|---|---|---|
| D0 | `buffered` | Buffered | "Written by your program but not yet flushed. Lost if the sandbox stops." |
| D1 | `stored` | Stored | "On mirrored disks in your region. Survives sandbox and host failures. **A storage-node failure can lose the most recent seconds of writes.**" |
| D2 | `replicated` | (not shown in v1) | "On two storage nodes." API: `replicated: 'unavailable'`. Never shown as a rung the customer could reach. |
| D3 | `durable` | Durable | "In regional object storage and recorded in the metadata database. Survives storage-node loss." |

`durability.class` in the read model becomes `durability.mode: 'fast'|'immediate'|'pinned'` with a
`description` string, or is dropped from the public model entirely; the mechanism words stay internal.

### 6.2 Where the UI/API could say "Synced" while bytes are not where the customer assumes

- There is no "Synced" copy in the dashboard today (grep of `apps/web` finds none), so the risk is all in
  new copy. Rule: **the only thing that may render as "Durable"/"Synced" is a barrier receipt with
  `state='durable'` for the current epoch.** "Attached", "Stored" and a green mount badge are not synced.
- **Barrier under write-through** (finding 0.7): must not report `durable` for objects acked before the
  flip until `shipped_through >= target_seq`.
- **`target_seq = head_seq` is cell-wide**, so a barrier's latency depends on *other orgs'* backlog. Fine,
  but the SDK must expose `timed_out{reached:'stored'}` rather than blocking silently.
- **Metadata RPO leaks into "durable".** `durable` means "objects in S3 **and** metadata in Postgres"; if
  metadata is only as durable as the newest dump, the receipt is silently 1 h weaker than it reads. Either
  verify RDB backups/PITR (section 5.2) or state "metadata is backed up hourly" in the `durable` sentence.
- **Snapshots "app-consistent by calling `barrier()` first"** (ADR §2 table) overclaims. A barrier takes no
  write lock; it proves flushed bytes are durable, not that the application was quiescent. Say:
  "crash-consistent; durable as of the barrier".
- **Repository checkpoint receipts** (ADR §3.1): correct and worth keeping verbatim.
- **`size_gb` is GiB**: fine, but the API field name will keep misleading; add `capacity.gib` (ADR does) and
  document `size_gb` as a legacy alias in the same sentence.

### 6.3 Barrier failure actionability

`failed{reason:'store_epoch_changed'}` + an `integrity` file list is actionable only if it carries, per volume:
`lost_bytes`, `lost_files[] {path, bytes, last_modified}`, `affected_snapshots[]`,
`last_durable_barrier_id` (+ its time), and `recommended_action: 'restore_snapshot'|'rewrite'|'none'`.
Without `last_durable_barrier_id` the customer cannot know which snapshot is safe to restore. The list
must be org-scoped and paginated (fsck on a big volume can list thousands of paths); never in a heartbeat.

### 6.4 Must-not-claim list (goes into `volumeAttachmentConsistency()` and the docs)

Keep everything in ADR §3.3 (`volumeApiModels.ts:73-82` already ships `advisory_locks:false`,
`shared_file_writes:'unsafe'`, and memory `virtiofs-no-advisory-locks` proves two sandboxes can both take
the same exclusive lock silently). Add:

- "Stored is not Durable. A storage-node failure can lose the most recent seconds of Stored writes."
- "A checkpoint or snapshot may reference data that was Stored but not yet Durable."
- "Durable depends on the metadata database's own backups (interval: N)."
- "There is no read/write file API for Volumes; use a sandbox mount." (until finding 0.5 is resolved)
- NFS shape only: "Consistency is NFS close-to-open on top of the storage node's cache; a file closed on one
  sandbox becomes visible to others within `actimeo` + 1 s."

---

## 7. Upgrade, rollback and expand-only safety

Repo rules in force: expand-only, migrate-before-deploy (`db-migrations.yml:1-25`: both migration lanes
applied to a shadow DB with the base watermark, then re-applied to prove idempotence; `db-drift.yml`
nightly; `lint-migrations.ts` keeps non-concurrent indexes off hot tables; drizzle's below-watermark skip
(memory `drizzle-watermark-skip`)).

| Change | Safe? | Required |
|---|---|---|
| Migration 0103: `storage_nodes`, `storage_node_bootstrap_tokens`, `storage_cells`, `volume_barriers`, `volumes.cell_id`, `volumes.durability_class` | Yes if all new columns nullable, no CHECK tightened, backfill by kind as an `UPDATE` in the same drizzle migration (`volumes` is not in `HOT_TABLES`) | Do **not** ship the backfill as a hand-lane file unless it must run outside a transaction. `volume_barriers` will be written per SDK call: add it to `HOT_TABLES` from day one and give it a 24 h reaper (idempotency window). |
| `juicefs_filesystem_bootstraps.namespace` CHECK relaxation (finding 0.1) | Expand-only in SQL (drop + recreate wider CHECK) but **code-wide** in effect | A dedicated PR that replaces the 127 literals with a namespace parameter **before** any second cell exists; every query keyed on `namespace` gets the cell's namespace. Ship with one namespace still, so behaviour is provably unchanged (`db-drift` + int tests). |
| `hosts.juicefsConfigFingerprint` per cell (finding 0.8) | Retyping the column is not expand-only | New column `juicefs_cell_fingerprints jsonb` + new `JUICEFS_CELL_WIRE_VERSION`; old scalar keeps gating the legacy cell. |
| CP new / hosts old | Must work | Hosts without the forwarder advertise no cell fingerprint → eligible for the legacy cell only; `flush-subtree` control op absent → host returns an explicit `unsupported` and the barrier fails `unsupported_host` rather than hanging; legacy cell's barrier semantics: after flush, `durable` (write-through) with `path:'write-through'`. |
| Hosts new / CP old | Must not break the beat | Finding 0.10: all new heartbeat fields optional on the CP **before** hosts send them; roll CP → hosts (the PR #1061 rule). A host built with the forwarder but pointed at an old CP starts and stays in write-through with routing empty. |
| `juicefs config --bucket` re-point (fleet-global, metadata-resident) | **Not** rollback-safe as drafted | (a) It is one atomic flip for every client; a mixed fleet during the rolling remount means un-rolled hosts read S3 directly and **miss unshipped objects** written through rolled hosts → EIO on cross-host reads of fresh files. Therefore the cell must run **write-through until every ready host in the region advertises the cell fingerprint**, and only then flip `durability_class` (a CP check, audited). (b) Rollback (`--bucket` back to S3) is safe **only after drain**: `shipped_through == head_seq` and no delete pending; otherwise objects vanish from view. Write that precondition into the runbook and into a CP guard. (c) Consider the per-host `juicefs mount --bucket` override instead of `juicefs config`: it makes the flip per host and the rollback per host with no metadata write. **Verify** CE 1.4.1 honours it (unverified here). Either way finding 0.9 applies. |
| `Platinum-Version: 2026-10` request header | Reversible (`volumes.unified_default_after` app_config) but naming collides with the existing `X-Platinum-Version` **response** header carrying the deploy `SOURCE_VERSION` (`server.ts:504,631,642`) | Rename to `Platinum-Api-Version`. Audit the vendor-compat routers (`compat/core/dispatch.ts`) for any volume-create path that would inherit the flipped default. SDKs that send the header cannot be un-shipped; that is intended. |
| Node `disabled` + wipe | Irreversible | CP guard: refuse `disable` while `unshipped_bytes > 0` or `shipped_through < head_seq` (mirror the cache node's "disabled == revoke keys" step at `cacheNodes.ts:1272-1288`, plus this drain check). |
| Epoch increment | Irreversible by design | Correct. Barriers bound to the old epoch fail; document that a promotion during a customer's barrier is a visible event. |
| `juicefs format` of the new cell | Irreversible, and never `--force` (`juicefs-bootstrap.sh:176-185`) | Only the designated bootstrap owner formats; keep that. |
| Client `--writeback` (NFS + writeback variant) | Rollback is a remount that **drops staged data** unless flushed first | If that variant is chosen: remount only after `juicefs stats` shows zero staged blocks; the runbook must say so. |

---

## 8. Hardening checklist (execute and tick; each line is checkable)

Build-time (MFB items):
- [ ] Storage unit renamed away from "cell" in tables, headers, alert keys (finding 0.3).
- [ ] Forwarder port chosen, documented, not `18048`; binds `127.0.0.1` only (0.2).
- [ ] Forwarder requires SigV4 with a per-mount local identity; `juicefs` process env no longer carries `ACCESS_KEY`/`SECRET_KEY` (`juicefs-mount.sh:22-24` changed).
- [ ] CP never dials a node: `head_seq`, `shipped_through`, `epoch`, `mode` ride the heartbeat; barrier reads the CP row (0.4).
- [ ] fsck/gc are host commands through the forwarder with an `ops` grant; `gc --delete` gated on drain + epoch unchanged.
- [ ] Namespace parameterisation PR merged with one namespace still (0.1); CHECK widened in 0103.
- [ ] New host capability column + new wire constant; no bump of `JUICEFS_VOLUME_WIRE_VERSION` (0.8).
- [ ] CP-driven identity generation for the object endpoint re-point (0.9).
- [ ] Barrier logic: pre-flip objects still wait on the watermark (0.7); `timed_out{reached}` in the SDK.
- [ ] V2 `visible-to-api` struck from the ladder (0.5).
- [ ] Installer is a copy of `install-cache-node.sh`: `--token-stdin`, zero interpolation, guard test asserting no `process.env` reads in its serving handler.
- [ ] `storeConfinement.ts` allowlist + `role:'store'`; `hostConfinement.hostposts.test.ts`-style test deriving allowed paths from the agent source.
- [ ] Distinct grant purposes: `platinum.store.data.v1`, `platinum.store.ops.v1`, node ownership grant; missing signer → 503 at register.
- [ ] Heartbeat goroutine in the store agent never blocks on fsync/evict/ship; seqs stamped at send.

Pre-prod (MFP items):
- [ ] Private Network attached; `60-platinum-pn.yaml` present on node + both compute hosts; `ip route get <node-pn-ip>` uses the PN interface on every compute host.
- [ ] `ss -ltnp` on the node: store port on the PN address only; metrics on `127.0.0.1`; nothing on `0.0.0.0`/`::`; NFS shape: no `111`, no v3 daemons.
- [ ] External `nmap -Pn -p-` of the public IP from an unrelated host shows only SSH (or nothing); result pasted into the runbook.
- [ ] mTLS: `curl` without client cert fails TLS; with cert but no grant → 401; with both → 200 (`/healthz`).
- [ ] Per-IP nftables allowlist on the PN interface for the store port (NFS: `2049`), named counters for drops; `verify-l2-isolation.sh` passes on rolled compute hosts.
- [ ] Node systemd unit copied from `platinum-cache-agent.service` (unprivileged user, `ProtectSystem=strict`, `CapabilityBoundingSet=` empty, `ReadWritePaths` = data root).
- [ ] Shipper S3 key: new, prefix-scoped, minted in the bucket-owning project, **no delete permission**, delivered in the register response, 0600, rotatable via heartbeat flag; wildcard IP bucket policy not widened.
- [ ] Cert issuance decided and implemented (CP signer with the `/vsock-cert` checks, or SPKI pinning both ways); documented in SECURITY.md.
- [ ] `storeNodeStaleWatch` (5 min / 1 h suppression) live; alert-cron keys: `store_node_silent`, `store_ship_lag`, `store_s3_unreachable`, `store_disk_unhealthy`, `store_raid_degraded`, `store_ledger_replay_failed`, `store_sha_mismatch`, `juicefs_meta_dump_stale`; each with a heartbeat-derived clearing condition.
- [ ] Forwarder mode and grant-skew rejections visible per host in the admin panel; "degraded" alert gated on ≥5 min.
- [ ] `--backup-meta` set explicitly; nightly dump-age check; **one completed metadata restore drill** into a scratch DB, mounted read-only, sampled diff recorded.
- [ ] One completed node-loss drill on the rig: power off `midday-hot-storage`, observe write-through within the probe window, promote, fsck, `integrity` records produced, customer-facing states verified against §6.
- [ ] Weekly ledger scrub and weekly sampled S3 read-back scrub scheduled and reporting.
- [ ] Deploy order CP → hosts enforced in the workflow notes; every new heartbeat field optional server-side first.
- [ ] Cell `durability_class` flip to write-back refused by the CP until every ready host in the region advertises the cell fingerprint; rollback of the endpoint re-point refused until `shipped_through == head_seq`.
- [ ] `disable`/wipe refused while unshipped bytes exist.
- [ ] Customer copy uses `buffered/stored/durable`; "Durable"/"Synced" rendered only from a barrier receipt of the current epoch; the must-not-claim list in `volumeAttachmentConsistency()` and the docs.
- [ ] RDB backup schedule/retention/PITR read off the console and recorded in `OPS.md`; if PITR is off, the `durable` sentence states the metadata RPO.

Should-fix (SF):
- [ ] In-place credential rotation for node keys (cache nodes lack it too).
- [ ] Per-volume unshipped ceiling before the cell-wide 507.
- [ ] Rename `Platinum-Version` → `Platinum-Api-Version`; audit compat routers for the default flip.
- [ ] `raidwatch` shared between host-agent and node agents as a package rather than a copy.
- [ ] NFS shape, if chosen: `soft` vs `hard` decision recorded with the data-ambiguity caveat; `ESTALE`-under-restart and hung-task behaviour measured on the rig before any prod use.
