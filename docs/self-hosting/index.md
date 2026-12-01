---
icon: Server
title: Self-hosting
sidebarTitle: Overview
description: Run the Platinum control plane and your own sandbox hosts on machines you control.
---

Self-hosted Platinum runs the same API, SDKs and console on your own machines. Every sandbox is a micro-VM on a KVM host you enroll.

## How it fits together

An install has two parts, on separate machines.

| | Control plane | Sandbox host |
|---|---|---|
| Runs | Postgres, migrations, the API server, Caddy (TLS), and optionally an S3-compatible store and the web console | The host agent, Cloud Hypervisor, the edge proxy, and your sandboxes |
| Installed with | Docker Compose, from `infra/compose` | The install command the control plane prints |
| Count | One | One or more |

For evaluation or a small install, both can run on one KVM machine: see [One machine](single-server.md).

For the parts inside each machine and how they talk, see [Architecture](architecture/index.md).

## Check the requirements

| | Control plane | Sandbox host |
|---|---|---|
| CPU | `linux/amd64` (the published images are amd64 only) | x86_64 with hardware virtualization exposed as `/dev/kvm` |
| OS | Linux with Docker Engine and the Compose plugin | Ubuntu 24.04 on bare metal |
| Network | Ports 80 and 443 reachable, a DNS name for the API | Reaches the control plane; reachable from it on `:80` and `:18048` |
| Other | | A machine you can reboot: the installer reboots it once |

Object storage is optional for one host and needed for more. See [Object storage](object-storage.md).

## Set up

1. [Installation](installation.md): start the control plane.
2. [Sandbox hosts](sandbox-hosts.md): enroll a KVM machine, or [the same machine](single-server.md).
3. [Console](console.md): create the first account and an API key.

## Reference

- [Hardware](hardware.md): what a sandbox host needs, and how the installer uses its disks.
- [Configuration](configuration.md): the settings in `.env`.
- [Domains & TLS](domains-tls.md): HTTPS for the API, preview URLs and the console.
- [Object storage](object-storage.md): templates across hosts, volumes, backups.
- [Building templates](building-templates.md): the default template and your own.

## Operate

- [Upgrades](upgrades.md): new versions, migrations and rollback.
- [Backups](backups.md): what to keep and how to restore it.
- [Hardening](hardening.md): firewalls, sign-ups and secrets.
- [Troubleshooting](troubleshooting.md): match an error to its fix.
