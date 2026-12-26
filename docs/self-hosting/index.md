---
icon: Server
title: Self-hosting
sidebarTitle: Overview
description: Run the Platinum control plane and your own sandbox hosts on machines you control.
---

Self-hosted Platinum runs the same API, SDKs and console on machines you control. Every sandbox is a micro-VM on a KVM host that you enroll.

## Know the two parts

An install has a control plane and one or more sandbox hosts.

| | Control plane | Sandbox host |
|---|---|---|
| Runs | Postgres, the API server, Caddy for TLS, an optional object store and an optional web console | The host agent, Cloud Hypervisor, the edge proxy and your sandboxes |
| Installed with | Docker Compose, from `infra/compose` in the repository | The install command that the control plane prints |
| Count | One | One or more |

For evaluation or a small install, both parts can run on one KVM machine. See [One machine](single-server.md).

## Check the requirements

| | Control plane | Sandbox host |
|---|---|---|
| CPU | `linux/amd64`. The published images are amd64 only. | x86_64 with hardware virtualization, exposed as `/dev/kvm` |
| OS | Linux with Docker Engine and the Compose plugin. The installer is tested on Ubuntu. | Ubuntu 24.04 or 26.04, on bare metal |
| Network | Ports 80 and 443 open, and a DNS name for the API | Reaches the control plane. The control plane reaches it on `:80` and `:18048`. |
| Other | | A machine you can reboot. The installer reboots it once. |

One host works without object storage. Two or more hosts need it. See [Object storage](object-storage.md).

## Set up an install

1. [Installation](installation.md): start the control plane with one command.
2. [Sandbox hosts](sandbox-hosts.md): enroll a KVM machine. Or use [the same machine](single-server.md).
3. [Console](console.md): sign in and create an API key.

Then use the [Quickstart](../quickstart.md) against your own API URL.

## Configure it

- [Hardware](hardware.md): what a sandbox host needs, and how the installer uses its disks.
- [Configuration](configuration.md): the settings in `.env`, and runtime settings.
- [Domains & TLS](domains-tls.md): HTTPS for the API, preview URLs and the console.
- [Object storage](object-storage.md): templates across hosts, volumes and backups.
- [Building templates](building-templates.md): a default template for every organization.
- [Optional features](optional-features.md): browsers, runners, GPUs, apps and agents.

## Operate it

- [Upgrades](upgrades.md): new versions, migrations and rollback.
- [Backups](backups.md): what to keep, and how to restore it.
- [Hardening](hardening.md): firewalls, sign-ups and secrets.
- [Troubleshooting](troubleshooting.md): match an error to its fix.
- [Architecture](architecture/index.md): the parts inside each machine, and how they talk.
