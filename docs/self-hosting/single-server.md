---
icon: DesktopTower
title: One machine
description: Run the control plane and a sandbox host on the same KVM machine.
---

One KVM machine can run the whole install: the control plane in Docker Compose, and a sandbox host. Use it for evaluation, development, or a small team. It holds one host only, because other machines cannot reach its Postgres or object store.

## Check what you need

| Need | Detail |
|---|---|
| A machine | Ubuntu 24.04 or 26.04, x86_64, with `/dev/kvm`. Bare metal works best. See [Hardware](hardware.md). |
| Docker | Docker Engine with Compose 2.24.4 or newer |
| DNS | Your API hostname, pointed at this machine. Add the console and preview names if you want them. See [Domains & TLS](domains-tls.md). |
| Free ports | `:80`, `:443`, `:8080` and `:18048` |
| Free subnets | `172.31.250.0/24` for the Compose network, and `10.42.0.0/16` for sandboxes |
| A reboot | The host installer reboots the machine once |

## Know what changes

The override file `infra/compose/docker-compose.single-server.yml` holds every difference.

| | Separate machines | One machine |
|---|---|---|
| Edge proxy port | `:80` | `:8080` (`PT_EDGE_PORT`), because Caddy holds `:80` |
| Address the server connects from | `PT_PRIVATE_IP` | Its container address, `172.31.250.10`. The host firewalls `:18048` and `:8080` to it. |
| Postgres | Published on `PT_PRIVATE_IP` | Published on `127.0.0.1` only |
| Bundled object store | Published on `PT_PRIVATE_IP` | Not published. The server and the host agent reach it at `172.31.250.9:9000`. |
| Drive service | Published on `PT_PRIVATE_IP` | Not published. The host agent reaches it at `172.31.250.8:7600`. |

When `172.31.250.0/24` is in use on your network, change the subnet and the addresses in the override file.

## Start the control plane

Write the settings, turn the override on, then start the stack.

```bash
cd /opt
sudo git clone https://github.com/kortix-ai/platinum.git platinum-control-plane
sudo chown -R "$USER" platinum-control-plane
cd platinum-control-plane/infra/compose
./setup.sh --domain api.example.com --email you@example.com --version X.Y.Z
echo 'COMPOSE_FILE=docker-compose.yml:docker-compose.single-server.yml' >> .env
docker compose up -d
docker compose exec s3 sh -c 'echo "s3.bucket.create -name platinum" | weed shell'
```

After the [one-command install](installation.md#install-with-one-command), only the override is left to do: run the `echo` line in `/opt/platinum-control-plane/infra/compose`, then `docker compose up -d`.

> **Important:** Keep the control plane out of `/opt/platinum`. The host's own files go there, and installing it replaces what is in it.

Later runs of `setup.sh` keep the override. To build from source, run `./setup.sh --build` after the `echo` line, then `docker compose up -d --build`.

Then create your account and an API key. See [Console](console.md).

## Install the host on the same machine

[Mint an install command](sandbox-hosts.md#mint-an-install-command), and run it on this machine. The control plane writes the edge port and its container address into the script.

The installer writes its log to `/var/log/platinum-install.log`, then reboots. Compose starts the control plane again after the reboot.

## Check the wiring

```bash
sudo ss -ltnp | grep -E ':(80|443|8080|18048) '
grep EDGE_PORT /etc/platinum/edge-proxy.env           # EDGE_PORT=8080
sudo nft list chain inet platinum_filter vsock_rpc    # ip saddr 172.31.250.10 accept
```

Then wait for the host to report `ready`, as in [Check the host is ready](sandbox-hosts.md#check-the-host-is-ready), and create a sandbox.

## Undo it

Remove the host first, as in [Remove a host](sandbox-hosts.md#remove-a-host). Then remove the control plane, as in [Remove the control plane](installation.md#remove-the-control-plane).
