---
icon: PuzzlePiece
title: Components
description: The four programs that make up Platinum, what each one owns, and where it runs.
---

Platinum is four programs plus Postgres and an S3-compatible bucket. Only the control plane talks to clients, and only the host agent touches KVM.

| Component | Runs on | How it runs |
|---|---|---|
| Control plane | The control-plane machine | The `server` container in Docker Compose |
| Host agent | Each sandbox host | systemd unit `platinum-host-agent` |
| Edge proxy | Each sandbox host | systemd unit `platinum-edge-proxy` |
| In-VM agent | Inside each micro-VM | Baked into every template |

## Control plane

The control plane serves the API, places sandboxes on hosts and keeps all state in Postgres. It never starts a micro-VM, so it runs on a machine without `/dev/kvm`.

## Host agent

The host agent is the only component that touches KVM. It runs as root, with its settings in `/etc/platinum/host.env`.

| Job | Detail |
|---|---|
| Registration | Trades the one-time `htok_` install token for a host API key, kept in `/var/lib/platinum/host-api-key`. |
| Commands | Polls the control plane, runs each command and reports the result. Heartbeats every 5 seconds. |
| Sandboxes | Clones the template disk and starts `cloud-hypervisor` in its own scope under `pt-vms.slice`. |
| Templates | Builds template images and stores them in object storage. |
| Network | Applies each sandbox's isolation and egress rules, and runs the egress proxy. |
| Control channel | Serves port `18048` and forwards control-plane calls into a sandbox. |

The installer's fleet profile runs Cloud Hypervisor as the unprivileged `platinum-vmm` user (`PT_CH_UID`), with every capability dropped (`PT_CH_PRIVDROP=1`). The unit sets `KillMode=process`, so a host agent restart leaves sandboxes running.

## In-VM agent

The in-VM agent runs inside every micro-VM. It sets up `eth0` from the kernel command line, with no DHCP. It listens on vsock port `18047` and opens no TCP listener. It runs commands, processes, file operations and volume mounts for the host agent.

## Edge proxy

The edge proxy serves preview URLs. It runs on each sandbox host, because a sandbox's address on the host bridge is reachable only from that host.

It runs as user `platinum` with only `CAP_NET_BIND_SERVICE`. It listens on `EDGE_PORT`, which the installer sets to `80`, or `8080` on [one machine](../single-server.md). For each request it checks the preview token, finds the sandbox's address and forwards HTTP or WebSocket traffic.

A request for a stopped sandbox resumes it and waits up to `AUTO_RESUME_MS` (default `30000`). A sandbox created with `auto_resume: false` is not resumed.

## Postgres

Postgres holds organizations, keys, sandboxes, templates, hosts and the command queue. Each edge proxy also reads sandbox routes from it, so sandbox hosts need to reach it.

## Object storage

Object storage is any S3-compatible bucket, set with the `PT_S3_*` settings. The installer copies them to every host. See [Object storage](../object-storage.md) and [Storage](storage.md).

## Know the guarantees

- The control plane never needs KVM.
- The in-VM agent opens no TCP listener.
- The edge proxy runs unprivileged.
- Restarting the host agent does not stop running sandboxes.

See also: [Architecture overview](index.md) · [Networking](networking.md) · [Security model](security.md)
