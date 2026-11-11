---
icon: ServerCog
title: Sandbox hosts
description: Enroll a KVM machine with a one-time install command, then check it is ready.
---

A sandbox host runs your sandboxes as micro-VMs. Enroll one with a one-time install command from the control plane, and repeat it for each extra host.

## Check what you need

| Need | Detail |
|---|---|
| A machine | Ubuntu 24.04 on bare metal, with `/dev/kvm`. See [Hardware](hardware.md). |
| Root | The installer runs as root and reboots the machine at the end. |
| A control plane | Running, and reachable from this machine. See [Installation](installation.md). |
| Free ports | `:80` (edge proxy) and `:18048` (control channel). On [one machine](single-server.md) with the control plane, `:8080` instead of `:80`. |

## Mint an install command

Minting needs the `ADMIN_TOKEN` from `.env`. A host joins the region you name: `eu-west` or `us-east` by default.

```bash
# on the control plane, in platinum/infra/compose
ADMIN_TOKEN=$(grep '^ADMIN_TOKEN=' .env | cut -d= -f2)
curl -s -X POST https://api.example.com/v1/admin/hosts/bootstrap-tokens \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"label":"host-1","region":"eu-west"}'
```

| Field | Default | Meaning |
|---|---|---|
| `label` | none | Free text, shown when you list tokens. |
| `region` | none | The region the host joins. The installer refuses to run without one. |
| `zone` | the region | The zone within the region. The response shows `zone: null` when you omit it, but the command passes the region as the zone. |
| `ttl_seconds` | `86400` | Token lifetime, from 60 seconds to 7 days. |

The response carries `install_command` and `token_returned_once`. The plaintext token appears only in this response.

Regions come from the `placement.regions` config key. To add your own, see [Configuration](configuration.md#change-runtime-settings).

## Run the installer

Run the printed `install_command` on the new machine as a user with sudo. It already includes `sudo bash`, so do not add another.

```bash
# on the sandbox host
curl -fsSL -H 'Authorization: Bearer htok_…' https://api.example.com/install.sh \
  | sudo bash -s -- htok_… https://api.example.com eu-west eu-west
```

The arguments after the token are the API URL, region and zone. When the control plane reaches this host on a private address, append it as a fifth argument. `sudo` strips environment variables, so pass these as arguments.

The installer logs to `/var/log/platinum-install.log` and reboots the machine when it is done. Set `PT_INSTALL_REBOOT=0` to reboot yourself.

The whole run takes about 6 to 7 minutes, including the reboot. The machine needs outbound internet and working DNS: the hypervisor stage may build Cloud Hypervisor from source, which fetches from GitHub, crates.io and container registries.

| Stage | Work |
|---|---|
| Preflight | Checks for `/dev/kvm` and `apt`, announces the host to the control plane |
| Bundle | Downloads the host agent, guest agent, volume helper and guest kernel, built from the same commit as the server |
| Bootstrap | Packages, sysctls, the XFS data directory, kernel boot parameters |
| Network | The `pt-br0` bridge and NAT |
| Hypervisor | Cloud Hypervisor, built from source when possible and downloaded otherwise, and the guest kernel |
| Control channel | A TLS certificate for `:18048`, firewalled to the control plane |
| Config | `/etc/platinum/host.env`, with the region, object storage keys and the fleet profile |
| Edge proxy | `platinum-edge-proxy` on `:80`, for preview URLs |
| Service | Enables `platinum-host-agent`, then reboots |

The script is served only for a valid token, because it embeds the object storage keys and the control-channel token.

## Check the host is ready

After the reboot the host agent registers, runs a self-test, and moves from `verifying` to `ready`.

```bash
# on the sandbox host
sudo journalctl -u platinum-host-agent -b | grep -E 'registered as|self-test'
# [host-agent] registered as host_…
# [host-agent] self-test passed (…) → state=ready
```

```bash
# on the control plane
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" https://api.example.com/v1/admin/hosts
```

Each host row carries its `state` and `hb_age_s`, the seconds since its last heartbeat. A host gets sandboxes once it is `ready`.

## Reboot a host

A reboot stops every micro-VM on the host, and the host agent does not bring them back. Once the host is `ready` again, its sandboxes that were `running` move to `failed-start`. Their disks are kept, but processes and memory are gone.

Drain the host first when you can: see [Upgrades](upgrades.md). Otherwise call `POST /v1/sandboxes/<id>/start` on each `failed-start` sandbox to boot it again.

## Open the network paths

| From | To | Port | For |
|---|---|---|---|
| Host | Control plane | 443 (or 80) | Install, registration, heartbeats |
| Host | Control plane | 5432 | Postgres, read by the edge proxy |
| Host | Control plane | 9000 | The bundled object store, if you run it |
| Control plane | Host | 18048 | Exec, files and terminals |
| Control plane | Host | 80 | Preview traffic, through the edge proxy |

## Manage install tokens

| Action | Request |
|---|---|
| Create | `POST /v1/admin/hosts/bootstrap-tokens` |
| List the last 100 | `GET /v1/admin/hosts/bootstrap-tokens` |
| Revoke | `DELETE /v1/admin/hosts/bootstrap-tokens/<id>` |

## Remove a host

1. Drain it: `POST /v1/admin/hosts/<id>/drain`. Add `{"dry_run":true}` to preview, or `{"mode":"now"}` to stop running sandboxes too.
2. Delete it: `DELETE /v1/admin/hosts/<id>`. This revokes the host's key, and returns `409` while something still depends on it.
3. On the host, stop the services:

```bash
sudo systemctl disable --now platinum-host-agent platinum-edge-proxy platinum-edge-env-sync
```

## Re-enroll a host

To move a host to another control plane, or to reinstall it, mint a new install command and run it on the host. Nothing needs removing first, not even stale `/etc/fstab` lines: the installer ignores commented-out entries, comments out any loop entry for `/var/platinum/data` whose image file no longer exists, and adds the data mount it needs. If `/var/platinum/data` still cannot be mounted it stops with an error instead of carrying on, so a host never runs on the root filesystem. Fix the `/etc/fstab` line it points to and run the command again.

The control plane pins each host's `:18048` certificate. The installer records which control plane the certificate was set up for:

| Case | Certificate |
|---|---|
| Same control plane | Kept, so it stays pinned |
| Another control plane | Replaced with a fresh one, which the new control plane pins |
| Refused by the control plane | Replaced once, then sent again |

After the reboot, check the new control plane trusts it:

```bash
# on the sandbox host
sudo journalctl -u platinum-host-agent -b | grep 'vsock cert'
# [host-agent] vsock cert republished to CP — trusted
```

If the control plane still logs `[host-health] CP->…:18048 probe failed: self signed certificate`, make a fresh certificate by hand and restart the agent:

```bash
# on the sandbox host
sudo rm /etc/platinum/tls/host-vsock.crt /etc/platinum/tls/host-vsock.key
sudo bash -c 'set -a; . /etc/platinum/host.env; set +a
  PT_VSOCK_RPC_TOKEN=$PT_VSOCK_RPC_TOKEN PT_CP_IP=<control-plane-ip> \
  bash /opt/platinum/infra/scripts/setup-vsock-rpc.sh'
sudo systemctl restart platinum-host-agent
```

To replace a machine, [remove the old host](#remove-a-host), then enroll the new one.

## Add more hosts

Mint a new command and run it on each machine. Before a second host, connect [object storage](object-storage.md): without it a template exists only on the host that built it.
