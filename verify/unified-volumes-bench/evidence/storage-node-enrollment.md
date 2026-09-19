# Storage-node enrollment — executed on real hardware

Target: `midday-hot-storage` (`100.110.106.21`), EM-B230E-NVMe, Ubuntu 24.04.3,
64.9 GB RAM, kernel 6.8.0-88-generic, RAID1 healthy, 883 GB free.
Control plane: `http://100.90.243.126:3082` on branch `codex/unified-volumes`.

## Phase 1 — PROVEN END TO END

The node reached `awaiting_plan` with a schema-valid inventory:
**4 devices, 4 addresses, 4 filesystems**, and is polling `GET /enrollment/plan`
for an operator decision. That is the designed handoff.

### The safety property that was broken, and is now proven

Every device is correctly refused, with reasons:

| device | size | is_os_disk | blocked because |
|---|---|---|---|
| `nvme0n1` | 1024.2 GB | true | carries an OS filesystem; mounted at `/boot/efi`; gpt partition table |
| `nvme1n1` | 1024.2 GB | true | carries an OS filesystem; gpt partition table |
| `md0` | 0.5 GB | true | carries an OS filesystem; mounted at `/boot`; ext4 signature |
| `md1` | 1018.7 GB | true | carries an OS filesystem; mounted at `/`; ext4 signature |

**This is the most important fix in the subsystem.** The structured facts the
approval guard reads (`is_os_disk`, `mounted_at`, `holders`, `kind`, `members`)
were absent from the installer's payload entirely, so
`inventoryDeviceBlockedReason()` answered `undefined` — "not blocked" — for
**every device a box reported, including its OS disk.** A schema error was
masking a blind guard on a path whose next step is `mkfs`. Fixing the schema
error naively would have exposed it.

Directory mode is therefore genuinely the only option on this box, and now shows
as such instead of silently offering the root disk.

### Address classification

| iface | address | private |
|---|---|---|
| `enp3s0f0np0` | `51.159.203.252` | false |
| `enp3s0f0np0` | `2001:bc8:…` | false |
| `tailscale0` | `100.110.106.21` | **true** |
| `tailscale0` | `fd7a:115c:…` | **true** |

`100.64.0.0/10` is not `is_private` in Python. Without naming it explicitly the
only address the fleet can actually reach reports as public, and an endpoint
picker that filters on `private` offers an empty list.

### Capacity

Root filesystem: size 932.8 GiB, avail 877.8 GiB, **usable 720.5 GiB** after a
64 GiB absolute reserve and a 10% proportional margin, both applied.

## Phase 2 — BLOCKED, and deliberately not forced

Plan approval refuses with `plain HTTP storage endpoints are allowed only on a
literal loopback IP`. That guard is correct, and the reason it fires is a real
gap, not a configuration problem:

**The storage agent implements no transport security at all.**
`hosts/host-agent/cmd/storage-agent/main.go:104` is `dataServer.Serve(dataListener)`
— plain HTTP. There is no `ListenAndServeTLS`, no `tls.Config`, and no cert or
key anywhere in its configuration. Meanwhile the installer advertises
`https://$LISTEN` (`install-storage-node.sh:1589`) and the control plane requires
an https endpoint. Three components, three different assumptions.

Three further gaps sit behind it, each missing functionality rather than drift —
`grep` finds zero hits for these across `apps/api/src`:

| The installer requires | The control plane provides |
|---|---|
| `binary_url`, `binary_sha256` in the plan response | nothing (`/enrollment/agent-binary` exists but serves bytes, not a URL) |
| `upstream_endpoint`, `upstream_region` | nothing |
| `node_api_key`, `upstream_credentials`, `local_credentials` in the register response | `control_plane_api_key_returned_once` only |

Per-node object-store credential issuance is missing functionality with security
weight. It is not a rename.

**Today this fails safe**: absent `target_kind` defaults to `device`, `device_path`
is then missing, and phase 2 dies at extraction before touching the disk.

## Verdict

- Phase 1 (discovery → inventory → admin decision point): **works on real hardware.**
- Phase 2 (apply plan → install → register): **not implemented end to end.**
  It needs, in order: TLS on the agent (or an explicit, documented decision to run
  plaintext on the tailnet), the agent-binary URL pair in the plan response, the
  upstream object-store coordinates, and per-node credential issuance.

Nothing here was forced through. Disabling the https guard to make a demo
complete would have shipped a node advertising a protocol it does not speak.
