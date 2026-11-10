---
icon: Download
title: Installation
description: Start the control plane on one Linux machine with Docker Compose and prebuilt images.
---

The control plane runs on one Linux machine from prebuilt images: Postgres, migrations, the API server and Caddy for TLS. Nothing is compiled.

To install Docker Engine and the Compose plugin on Ubuntu, run `curl -fsSL https://get.docker.com | sudo sh`, then check `docker compose version`.

## Check what you need

| Need | Detail |
|---|---|
| A Linux machine | `linux/amd64`, with Docker Engine and the Compose plugin (the one-command install adds them) |
| A DNS name for the API | An `A` record such as `api.example.com` pointing at this machine |
| Open ports | 80 and 443, for the API and the Let's Encrypt HTTP-01 challenge |
| Disk | About 15 GB free to build from source (`--build`); 8 GB fills up. Pulling the published images needs less. |
| A private address | The address your sandbox hosts reach this machine on (VPC, VPN or tailnet) |

## Install with one command

On a fresh Ubuntu machine, as a user with `sudo`:

```bash
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \
  | bash -s -- --domain api.example.com --email you@example.com
```

It installs Docker if it is missing, checks out the repository in `/opt/platinum`, writes `.env` with `setup.sh`, starts the stack, creates the bucket in the bundled object store, creates your account and an API key, and prints the command that enrolls a sandbox host. It takes a few minutes, most of them pulling images.

| Flag | Effect |
|---|---|
| `--domain`, `--email` | As for `setup.sh` below. Required on the first run. `--email` is also your account. |
| `--version` | `X.Y.Z`, `edge` or `sha-<12 hex>`. Defaults to the installed version, else the latest release. |
| `--build` | Builds both images from the checkout instead of pulling them. See [Build from source](#build-from-source). |
| `--source-version` | `git:<12 hex>`: the commit a `--build` image is stamped with. Defaults to the checkout's. |
| `--sbx-domain`, `--console-domain`, `--private-ip`, `--no-s3` | Passed to `setup.sh`. |
| `--region` | The region the printed host command joins. Default `eu-west`. |
| `--dir` | Where the repository goes. Default `/opt/platinum`. |
| `--yes` | Install Docker and packages without asking. |

The password and API key are printed once and kept in `infra/compose/admin.env` (mode 600). The URLs and the host command are also saved to `/opt/platinum-install-summary.txt`, readable only by root (next to `--dir`). Run the command again at any time: it keeps every secret, the account and a working key, prints no kept secret again, and mints a fresh host command. With `--build`, a re-run with no source change skips the image build. Pass a newer `--version` to upgrade.

Once the host you enroll is ready, create a sandbox with no template: `pt sandbox create`, or `create({})` in an SDK. That first create builds the default template from `PT_DEFAULT_IMAGE` (`python:3.12-slim` on Compose), which takes a few minutes; every later create in the organization starts from it. To give every organization one shared default instead, see [Building templates](building-templates.md).

The account is the first one on the control plane. It becomes platform admin once its address is verified by email, which needs [email sending](configuration.md#send-email).

### Before you enroll a host

Do these first when the control plane and your hosts are not on a private network:

1. Firewall Postgres (`:5432`) and the object store (`:9000`) with the `DOCKER-USER` rules in [Firewall the shared ports](#firewall-the-shared-ports).
2. Set the control plane's address as each host's trusted edge peer in `infra/compose/.env` (the line is in the generated file, commented out), then `docker compose up -d`. The installer writes this into every host it enrolls. See [Gate each host's edge proxy](hardening.md#gate-each-hosts-edge-proxy).

```bash
EDGE_TRUSTED_PEERS=<control-plane-ip>
```

The sections below are the same steps by hand.

## Pick a version

If a pull fails with `401` or `denied`, the images are not readable from this machine: build them from the checkout instead with `./setup.sh --build` (see [Build from source](#build-from-source)). With the one-command install, pass `--build`.

Both images, `ghcr.io/kortix-ai/platinum-api` and `ghcr.io/kortix-ai/platinum-web`, always run at the same tag.

| Tag | Moves? | Use |
|---|---|---|
| `X.Y.Z` | Never | Production: pin one |
| `latest` | To each new release | Trying the newest release |
| `edge` | To every `main` commit | Following development |
| `sha-<12 hex>` | Never | One exact `main` commit |

A release tag is cut from a commit already built on `main`, so `X.Y.Z` and that commit's `sha-` tag are the same image. Use `edge` until a release you want exists.

## Write the settings

`setup.sh` writes `.env` with mode 600 and generates every secret.

```bash
git clone https://github.com/kortix-ai/platinum.git
cd platinum/infra/compose
./setup.sh --domain api.example.com --email you@example.com --version X.Y.Z
```

Use your own hostname: `setup.sh` refuses the `api.example.com` placeholder.

| Flag | Effect |
|---|---|
| `--domain` | The API hostname Caddy serves. Required on the first run. |
| `--email` | Added to `PT_ADMIN_EMAILS`, and used as the Let's Encrypt contact. With no email provider, confirm it after signing up: see [Console](console.md#without-an-email-provider). |
| `--version` | The image tag. Defaults to the release a `vX.Y.Z` checkout is at, else the value in `.env`. |
| `--private-ip` | The address sandbox hosts reach this machine on. Detected when omitted. |
| `--sbx-domain` | Turns on preview URLs. See [Domains & TLS](domains-tls.md). |
| `--console-domain` | Turns on the web console. See [Console](console.md). |
| `--no-s3` | Drops the bundled object store, when you bring your own. |
| `--build` | Builds both images from this checkout instead of pulling them. |
| `--source-version` | With `--build`, the commit stamp as `git:<12 hex>`. Needed only when the tree is not a git checkout. |
| `--force` | Regenerates every secret. Fresh installs only. |

Re-running `setup.sh` keeps every secret, and a flag you leave out keeps its current value. So it is safe to run again to change one setting.

## Start the stack

Compose starts `postgres`, then `migrate`, then `server`, then `caddy`.

```bash
docker compose up -d
docker compose logs migrate        # both migration lanes, then "[migrate] done"
curl https://api.example.com/health
```

A failed migration stops the rollout: the server never starts against a schema it does not understand.

## Create the bucket

With the bundled object store, create the bucket once after the first start. The store takes a few seconds to accept it: if the command fails right after `docker compose up -d`, run it again.

```bash
docker compose exec s3 sh -c 'echo "s3.bucket.create -name platinum" | weed shell'
```

Skip this with `--no-s3`. See [Object storage](object-storage.md).

## Firewall the shared ports

Postgres (`:5432`) and the bundled store (`:9000`) are published on `--private-ip`, because sandbox hosts read both. Allow only your hosts to reach them. When hosts reach the control plane over the public internet, allow each host's public IP, here and in any cloud firewall: they need `:443` (the API), `:5432`, `:9000`, and the control plane must reach each host's `:18048` and `:80`.

`setup.sh` prints a note when that address is public. Docker-published ports bypass ufw, so filter them in the `DOCKER-USER` chain or keep hosts on a private network. See [Hardening](hardening.md).

Docker rewrites the destination port, so match the original port with conntrack. This allows only the listed host addresses and drops everyone else. Rules placed first win, so the drop goes in first and the allows above it. Traffic between the stack's own containers (the `br-` bridges) is left alone.

```bash
HOSTS="203.0.113.10 203.0.113.11"     # your sandbox hosts
for port in 5432 9000; do
  sudo iptables -I DOCKER-USER ! -i br-+ -p tcp -m conntrack --ctorigdstport $port --ctdir ORIGINAL -j DROP
  for ip in $HOSTS; do
    sudo iptables -I DOCKER-USER -s $ip -p tcp -m conntrack --ctorigdstport $port --ctdir ORIGINAL -j ACCEPT
  done
done
sudo iptables -L DOCKER-USER -n
```

Rules added this way are gone after a reboot. Save them:

```bash
sudo apt-get install -y iptables-persistent
sudo netfilter-persistent save
```

To add a host later, insert one more `ACCEPT` rule for each port the same way, then `save` again.

## Serve plain HTTP on a private network

With no domain, pass an `http://` address instead. Caddy then serves plain HTTP.

```bash
./setup.sh --domain http://<private-ip> --version X.Y.Z
```

`setup.sh` writes `PT_PUBLIC_API_URL`, `PT_AUTH_BASE_URL` and `PT_API_HOST` for you in this mode. Use it on private networks only.

## Build from source

For contributors, to run unreleased changes, or when you cannot pull the published images. With the one-command install:

```bash
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \
  | bash -s -- --build --version edge --domain api.example.com --email you@example.com
```

`--version` then picks the commit to check out and build. A re-run remembers `--build`: with no `--version` it rebuilds the checkout in `/opt/platinum` as it is, local changes included, and skips the build when nothing changed since the last one. With `--version` it checks out that version and builds it.

By hand:

```bash
./setup.sh --domain api.example.com --build
docker compose up -d --build
```

`--build` stamps the images with the checkout's commit, so re-run `setup.sh` after each pull. `--no-build --version X.Y.Z` goes back to the published images. The console build needs about 2 GB of RAM.

Plan on about 12 minutes on 4 vCPU and 8 GB, plus about 1.5 minutes for the first migrations. The build needs about 4 GB of free RAM and about 15 GB of free disk. On a small disk, build one image at a time and reclaim space between them:

```bash
docker compose build server
docker builder prune -f
docker compose build console   # only with --console-domain
```

A tree that is not a git checkout, such as a downloaded archive, has no commit to stamp. The one-command install accepts such a tree with `--dir` when it holds `infra/compose/setup.sh`. Pass the commit yourself with `--source-version git:<12 hex>`: the first 12 hex digits of the commit the archive was taken from, as `git rev-parse --short=12 <commit>` prints them. The server serves the host bundle only when the stamp matches the host agent built from the same tree.

```bash
./setup.sh --domain api.example.com --build --source-version git:0123456789ab
```

## Check a stack

`smoke.sh` starts a throwaway stack from any tag and checks migrations (twice), health, the served installer, the host bundle and the console.

```bash
PLATINUM_VERSION=edge ./smoke.sh
```

## Continue

- [Enroll a sandbox host](sandbox-hosts.md)
- [Create the first account](console.md)
