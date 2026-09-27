# US-East preflight — 2026-09-27

**Verdict: private L2/L3 connectivity repaired; customer launch is blocked.**
Tracked in [#1300](https://github.com/kortix-ai/platinum/issues/1300).
This inspection followed the successful Production rollout of PR #1298.
Evidence was collected between 15:54 and 16:44 UTC. No US deployment targets,
application credentials, regional database data, customer routing or DNS were
changed. One private-interface configuration was corrected as described below.

## Existing inventory and release state

Hivelocity's API lists exactly two devices: CP VPS `69225`,
`23.227.187.215`, and bare-metal device `20309`, `23.29.127.142`, both OGB1.
The regional database lists one ready host and zero live sandboxes (943 deleted
rows). The deployment runbook requires a second CP and a second host plus
multi-host failover/drain proof before advertising the region.

| Component | Observed state |
| --- | --- |
| Production EU CP | `git:c772f373ca47`, exact-SHA deploy and smoke passed |
| US CP | `git:680a3c47e380`, green PID 433049 |
| US host agent | `git:d5b2075e5a9f`, active PID 599930, zero restarts |
| US edge | active; uses the US regional database |
| Production `CP_HOSTS` | only `pt-cp=root@51.158.243.127` |
| Production `HOSTS` | only the five EU hosts |
| US host storage | mirrored root `[UU]`; XFS RAID0 data volume, 7.4 TiB, 2% used |

The US software is outside the canonical Production deployment target set and
has not received the newly released lifecycle or recent host/storage fixes.

## Private network: diagnosed and repaired

Initial bidirectional pings lost all packets; CP-to-host TCP 22/18048 and
host-to-CP TCP 22/443 failed. Interfaces were up, MTU 1500:

- CP: `ens8`, MAC `02:01:01:b0:00:02`, `172.16.8.2/22`.
- Node: physical `enp129s0f0np0`, MAC `84:16:0c:bb:4c:d0`, provider port 117052;
  address `172.16.8.10/22` was on VLAN interface `priv0`, tag 2039.

Simultaneous bounded captures at **16:02:43 UTC** proved the mismatch:

1. Node emitted VLAN-2039-tagged ARP for the CP.
2. CP received it and emitted an ARP reply.
3. The reply reached the node's physical NIC **untagged**.
4. `priv0` received no frames; its RX counter was zero.
5. An independent untagged raw-ARP probe received the CP's correct reply.

The provider's current delivery is therefore native/untagged at the node.
At **16:06:44 UTC**, moved `172.16.8.10/22` from `priv0` onto
`enp129s0f0np0`, removed the obsolete VLAN definition, and regenerated netplan.
Only the private physical interface was reconfigured; the public default route
still uses `23.29.127.141` on `enp129s0f1np1`.

Persistent file: `/etc/netplan/00-platinum-net.yaml` on `us-node1`.
Backup: `/root/00-platinum-net.yaml.before-native-20260927`.
The first probe during networkd reconfiguration lost one packet; subsequent
source-address-pinned verification at 16:08 UTC passed:

| Probe | Result |
| --- | --- |
| CP → node, ordinary ICMP | 10/10, average 0.290 ms |
| Node → CP, ordinary ICMP | 10/10, average 0.276 ms |
| Both directions, 1500-byte IP packet, DF set | 5/5 each |
| Both directions, SSH TCP 22 | connected |
| Node → CP, HTTPS TCP 443 | connected |
| CP API over private IP with public hostname/TLS validation | health 200 |

A final node-to-CP request at **16:44:38 UTC**, pinned to `172.16.8.2` while
validating `us-east.api.platinum.dev`, returned health 200. The node retained
the native private address/route and both its agent and edge remained active.

**Application private-path cutover remains pending.** TCP 18048 is deliberately
firewalled to the CP's public address `23.227.187.215`; the private source
`172.16.8.2` is not allowed. The pinned host certificate SAN contains only
`23.29.127.142` and `127.0.0.1`. The host still registers no internal IP.
Complete the private-source allowlist, certificate/trust transition, host
internal-IP registration and authenticated RPC proof together. L2 repair alone
does not establish that application traffic uses the private link.

## Database: replication is not healthy

Runtime US database: PlanetScale US endpoint; global writes: the EU database.
The migration credential resolves to the **same US endpoint/database** as the
runtime, with a separate privileged role. There was no file/runtime env drift.

However, the US ledger lacks five migrations present on all current release
lines: `0111_vol_v1`, `0112_vol_v1_hardening`, `0113_vol_v1_hardening_2`,
`0114_vol_fast_commit`, and `0115_host_unarchive_refs_v`. EU passes all 107
current journal entries; US is missing those five.

At 16:08–16:10 UTC:

- Subscription `pt_us_east` is enabled with 41 tables marked ready, but its worker
  repeatedly disappears/restarts. Its received/applied stream positions are null.
- `apply_error_count` increased from **61,582 to 61,604**; cumulative sync errors
  are **398**. Zero row-conflict counters do not mean successful replication.
- EU's logical slot is inactive, `wal_status=extended`, with confirmed flush
  fixed at `82/A9C9D970`. Distance from current WAL rose from **30,697,579,496 to
  30,712,475,008 bytes**. The slot is retaining WAL in the Production publisher.
- Catalogue totals differ: EU 1,769 templates / US 1,487; ready counts are
  1,343 / 1,085. API-key totals differ, 174 / 172.
- Schema comparison found two missing published `templates` columns in US:
  `guest_caps` and `guest_caps_at`, added by migrations 0112 and 0113. This is a
  concrete replication incompatibility. The managed server's exact apply error
  was not retrieved, so it is not claimed to be the only cause.
- `volume_billing_config_epochs` is globally owned in current code but absent
  from the publication/subscription and writable by the US application role.
  Other inspected global tables correctly deny application writes. The
  `bauth_cutover` name in ownership has no published table; reconcile existing
  table inventory rather than blindly adding every historical name.
- Audit and settlement outboxes are empty on both sides; the global-write
  circuit is closed. These do **not** establish replication freshness.

The existing metrics can be misleading during a restart loop:
`worker_up=1` and `heard_age_s=0` were observed alongside `lag_bytes=-1` and
null LSNs. Require advancing applied position plus publisher-slot lag and error
counters. Do not skip WAL, advance the slot, recreate the subscription with no
copy, or overwrite global rows to make the indicator green.

## Environment, authentication and deployment preparation

The org-secret active kid is `K1` and its key matches EU. The host is a trusted
secret carrier with policy version 2. Equality was checked in memory; no secret
values were printed or written into evidence.

The US deployment's `ADMIN_TOKEN`, `PT_BAUTH_SECRET`, legacy `PT_SECRETS_KEY`
and `EDGE_HMAC_SECRET` differ from EU. An authenticated US fleet-list call
reports EU unavailable with **401**, proving the admin fan-out mismatch. Shared
customer-key/session behavior needs current replication and explicit proof.

**Do not just add the US CP to Production `CP_HOSTS`.** Its current `node.env`
overrides databases/pool/home-region/peer-storage, but US `PT_REGION`, primary
S3 settings and public API origin currently live in its hand-managed lane file.
The canonical Production render would replace that file with EU values unless
all required regional overrides are first preserved in `node.env`. Reconcile
the intended shared secrets and trust settings before that render, then prove
the region lease, bucket and database after the exact-SHA deployment.

## Object storage, DNS and TLS

- CP and host point at Wasabi `platinum-prod-us`, prefix `prod`; US edge points
  at the regional database. Seven ready catalogue templates name the US bucket.
- There is one explicit ready cross-region template-residency row. Its manifest
  is present (68,713 bytes). All **110 unique chunks** referenced by its 1,024
  manifest entries exist in the US bucket, verified with bounded HEAD requests.
  `chunks_copied=109` is not evidence of missing data: copies skip existing chunks.
- General EU catalogue residency is not established. Region definitions still
  omit explicit buckets; preserve and verify the intended placement/residency
  behavior before exposing existing customer templates here.
- `us-east.api.platinum.dev` resolves directly to `23.227.187.215`; its valid
  certificate expires December 15. Health and manifest return 200, unauthenticated
  sandbox listing returns 401, and the deployment's own authenticated list returns
  200.
- `*.us-east.sbx.platinum.dev` resolves to the CP. Caddy has the regional sandbox
  routes with on-demand TLS. A made-up hostname's handshake was rejected; without
  an authorized live sandbox this does not prove a routing defect or successful
  sandbox TLS. A real guest/preview check is still required.
- Host private-RPC TLS lacks the private IP SAN as described above.

## Remaining gates, in order

1. Repair US migration/publication/grant drift through the approved release
   process; obtain the managed apply error and prove uninterrupted catch-up,
   advancing LSN, declining publisher WAL retention and current identity data.
2. Preserve regional overrides; reconcile shared auth/edge settings and
   deployment SSH access; deploy the approved CP and host revisions through
   Production workflows with exact-version proof.
3. Complete private RPC allowlist/certificate/internal-IP cutover and verify
   authenticated exec/files over that path.
4. Add the second CP and second compatible host required by the runbook, with
   regional failover, drain and placement proof.
5. Establish launch-template residency, real sandbox TLS, cross-region auth,
   lifecycle/recovery and the explicit regional outage drill. Development remains
   the normal mutating QA lane; region/fleet-chaos work needs its scoped fixture
   and cleanup contract.
6. Only after those gates pass, advertise US customer capacity and verify the
   regional selection, fleet listing and new-session paths.

Better Stack read access remains unavailable; the desktop browser is disconnected.
This report uses SSH, provider inventory, public/authenticated API, database and
object-store evidence, and does not claim those unavailable log/recording checks.
