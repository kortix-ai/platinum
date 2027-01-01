---
icon: Cpu
title: Sandbox hosts
description: Enroll a KVM machine with a one-time install command, then check it is ready.
---

A sandbox host runs your sandboxes as micro-VMs. Enroll it with a one-time install command from the control plane, and repeat that for each extra host.

## Check what you need

| Need | Detail |
|---|---|
| A machine | Ubuntu 24.04 or 26.04 on bare metal, with `/dev/kvm` and `apt`. See [Hardware](hardware.md). |
| Root | The installer runs as root and reboots the machine at the end. |
| A control plane | Running, and reachable from this machine. See [Installation](installation.md). |
| Outbound internet | The installer fetches packages and Cloud Hypervisor. |
| Free ports | `:80` for the edge proxy and `:18048` for the control channel. On [one machine](single-server.md), `:8080` replaces `:80`. |

Open these paths between the machines:

| From | To | Port | For |
|---|---|---|---|
| Host | Control plane | 443 | Install, registration and heartbeats |
| Host | Control plane | 5432 | Postgres, read by the edge proxy |
| Host | Control plane | 9000 | The bundled object store, if you run it |
| Host | Control plane | 7600, 7601 | [Drives](object-storage.md#run-drives) |
| Control plane | Host | 18048 | Exec, files and terminals |
| Control plane | Host | 80 | Preview traffic, through the edge proxy |

## Mint an install command

The one-command install prints an install command. To mint another, run the installer again, or call the admin API with `ADMIN_TOKEN` from `.env`:

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
ADMIN_TOKEN=$(sudo grep '^ADMIN_TOKEN=' .env | cut -d= -f2)
curl -s -X POST https://api.example.com/v1/admin/hosts/bootstrap-tokens \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"label":"host-1","region":"eu-west"}'
```

The response holds `install_command` and `token_returned_once`. The token is shown in this response only.

| Field | Default | Meaning |
|---|---|---|
| `label` | none | Free text, shown when you list tokens |
| `region` | none | The region the host joins. The default regions are `eu-west` and `us-east`. |
| `zone` | the region | The zone within the region |
| `ttl_seconds` | `86400` | The token lifetime, from 60 seconds to 7 days |

To add a region of your own, see [Configuration](configuration.md#change-runtime-settings).

## Run the installer

Run the printed `install_command` on the new machine, as a user with `sudo`. It already contains `sudo bash`.

```bash
# on the sandbox host
curl -fsSL -H 'Authorization: Bearer htok_…' https://api.example.com/install.sh \
  | sudo bash -s -- htok_… https://api.example.com eu-west eu-west
```

The arguments after the token are the API URL, the region and the zone. When the control plane has a private address (`PT_PRIVATE_IP`), the installer registers the host with its own address on that network. To choose the address yourself, add it as a fifth argument. Pass these as arguments: `sudo` drops environment variables.

The installer writes its output to `/var/log/platinum-install.log`. It reboots the machine when it is done. Set `PT_INSTALL_REBOOT=0` to reboot yourself.

| Stage | Work |
|---|---|
| Preflight | Checks `/dev/kvm` and `apt`, and makes the host visible to the control plane |
| Bundle | Downloads the host agent, guest agent, volume helper and guest kernel, built from the server's commit |
| Bootstrap | Installs packages and sysctls, sets up the data directory and the kernel boot parameters |
| Network | Creates the `pt-br0` bridge and NAT |
| Hypervisor | Installs Cloud Hypervisor, and builds its patched binary with `podman` when it can |
| Control channel | Makes a TLS certificate for `:18048`, and firewalls the port to the control plane |
| Settings | Writes `/etc/platinum/host.env`, with the region and the object storage keys |
| Edge proxy | Starts `platinum-edge-proxy` on `:80` |
| Service | Enables `platinum-host-agent`, then reboots |

The control plane serves the script only for a valid token. The script holds the object storage keys and the control-channel token.

## Check the host is ready

After the reboot, the host agent registers and runs a self-test. The host then moves from `verifying` to `ready`.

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

Each host row has its `state` and `hb_age_s`, the seconds since its last heartbeat. The control plane places sandboxes only on `ready` hosts. When a host stays in `verifying`, see [Troubleshooting](troubleshooting.md#fix-a-host-that-never-becomes-ready).

## Add more hosts

Mint a new command and run it on each machine. Before you add a second host, connect [object storage](object-storage.md). Without it, a template exists only on the host that built it.

## Reboot a host

A reboot stops every sandbox on the host. The host agent does not start them again. Once the host is `ready` again, its sandboxes that were `running` become `failed-start`. Their disks are kept, but their processes and memory are lost.

Before a planned reboot, [drain the host](upgrades.md#roll-each-sandbox-host) or stop its sandboxes. After an unplanned one, start each `failed-start` sandbox again with `POST /v1/sandboxes/<id>/start`.

## Manage install tokens

An unused token still downloads the script, with its keys. Revoke the tokens you do not need.

| Action | Request |
|---|---|
| Create | `POST /v1/admin/hosts/bootstrap-tokens` |
| List the newest 100 | `GET /v1/admin/hosts/bootstrap-tokens` |
| Revoke | `DELETE /v1/admin/hosts/bootstrap-tokens/<id>` |

## Re-enroll a host

To move or reinstall a host, mint a new command and run it on the host. You do not need to remove anything first.

The installer handles old `/etc/fstab` lines for `/var/platinum/data`. It comments out a loop entry whose image file is gone. When the data directory still does not mount, the installer stops with an error. Fix the `/etc/fstab` line for `/var/platinum/data`, then run the command again.

The control plane pins each host's `:18048` certificate. After the reboot, check that the control plane trusts the certificate:

```bash
# on the sandbox host
sudo journalctl -u platinum-host-agent -b | grep 'vsock cert'
# [host-agent] vsock cert republished to CP — trusted
```

## Remove a host

1. Drain it: `POST /v1/admin/hosts/<id>/drain`. See [Upgrades](upgrades.md#roll-each-sandbox-host).
2. Delete it: `DELETE /v1/admin/hosts/<id>`. This revokes the host's key. It answers `409` while the host still has sandboxes or volumes.
3. Stop the services on the host:

```bash
sudo systemctl disable --now platinum-host-agent platinum-edge-proxy platinum-edge-env-sync
```

The installer also changed the kernel boot parameters, `/etc/fstab` and `/etc/nftables.conf`. There is no uninstaller. To return the machine to a clean state, reinstall its operating system.
