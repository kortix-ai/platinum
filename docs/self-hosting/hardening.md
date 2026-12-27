---
icon: Barricade
title: Hardening
description: Lock down a working install before it runs untrusted code or takes real users.
---

Lock down a working install before it runs untrusted code or takes real users. Each step below stands alone.

## Keep the secrets real

The server refuses to start with an unset or placeholder `ADMIN_TOKEN`. With `PT_PRODUCTION=1`, it also refuses a placeholder `EDGE_HMAC_SECRET` or database password. `setup.sh` writes `PT_PRODUCTION=1` and generates every secret.

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
grep '^PT_PRODUCTION=' .env        # PT_PRODUCTION=1
ls -l .env admin.env               # -rw------- for both
```

On each host, `/etc/platinum/host.env` and `/etc/platinum/edge-proxy.env` also hold secrets. The installer writes both with mode 600.

## Firewall every machine

Deny inbound traffic by default, and open only these ports.

| Machine | Port | Allow from | For |
|---|---|---|---|
| Control plane | 80, 443 | Anywhere | Caddy: the API, previews and the console |
| Control plane | 5432 | Each sandbox host | Postgres, for the edge proxies |
| Control plane | 9000 | Each sandbox host | The bundled object store, if you run it |
| Control plane | 7600, 7601 | Each sandbox host | Drives. File contents cross in plain text, so use a private network. |
| Sandbox host | 80 | The control plane | The edge proxy |
| Sandbox host | 18048 | The control plane | The control channel |
| Sandbox host | 20000–29999 | Anywhere | Direct TCP exposures, only if you use them |

Keep SSH open from your own addresses on both. For the Docker-published ports on the control plane, see [Firewall the shared ports](installation.md#firewall-the-shared-ports).

## Tighten the host firewall

The installer writes `/etc/nftables.conf`. Its `input` chain accepts ports 22, 80, 443, 3000, 8080 and 20000–29999 from anywhere. The control-channel setup then allows `:18048` from the control plane only.

Restrict the other ports in that file, then load it with `sudo nft -f /etc/nftables.conf`. A rule added with `nft add rule` is lost at the next reboot.

## Gate each host's edge proxy

A request sent straight to a host's `:80` skips the control plane's metering and admission checks. Set the control plane's addresses as trusted peers before you enroll hosts:

```bash
# in /opt/platinum-control-plane/infra/compose/.env, then docker compose up -d
EDGE_TRUSTED_PEERS=203.0.113.5
```

Use the address each host sees the control plane connect from. Separate addresses and CIDRs with commas or spaces. The installer then writes `EDGE_TRUSTED_PEERS` and `EDGE_PEER_GATE=enforce` into each new host's `/etc/platinum/edge-proxy.env`. Any other peer gets `404 peer-not-trusted`.

A host enrolled before you set it is not gated. Mint a new install command and run it on that host.

## Restrict sign-ups and admin access

| Setting | Do this |
|---|---|
| `PT_SIGNUP_MODE` | Keep `invite-only`, which `setup.sh` writes. The server's own default is `open`. |
| `PT_ADMIN_EMAILS` | List only operators. These accounts become platform admins. |
| `PT_ADMIN_IP_ALLOWLIST` | List your addresses or CIDRs. A request with admin rights from any other address gets `403`. This covers `ADMIN_TOKEN` calls and platform admins' sessions. |
| `ADMIN_TOKEN` | Treat it as root for the whole install. Keep it out of shell history and scripts. |

The one-command installer calls the API from inside the server container, from `127.0.0.1`. Add `127.0.0.1` to `PT_ADMIN_IP_ALLOWLIST` so that a re-run can still mint a host command.

## Keep the host baseline

The installer boots each host with SMT off and `lockdown=integrity`. It runs Cloud Hypervisor as the unprivileged `platinum-vmm` user. Keep these when you tune a host.

```bash
cat /sys/devices/system/cpu/smt/active   # 0
cat /sys/kernel/security/lockdown        # … [integrity] …
sudo grep PT_CH_UID /etc/platinum/host.env   # PT_CH_UID=platinum-vmm
```

## Revoke unused install tokens

An unused install token still downloads the host script, which holds your object storage keys and the control-channel token. List and revoke tokens as in [Manage install tokens](sandbox-hosts.md#manage-install-tokens).
