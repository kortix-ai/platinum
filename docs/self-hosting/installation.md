---
icon: Download
title: Installation
description: Start the control plane on one Linux machine with Docker Compose and prebuilt images.
---

The control plane runs on one Linux machine from prebuilt images: Postgres, migrations, the API server and Caddy for TLS. One command installs it, creates your account and an API key, and prints the command that enrolls a sandbox host.

## Check what you need

| Need | Detail |
|---|---|
| A Linux machine | `linux/amd64`. The installer is tested on Ubuntu and Debian. It installs Docker Engine and the Compose plugin when they are missing. |
| A user with `sudo` | Or root |
| A DNS name for the API | An `A` record, such as `api.example.com`, that points at this machine |
| Open ports | 80 and 443, for the API and the Let's Encrypt HTTP-01 challenge. 20000-20049 if you expose raw TCP ports. |
| A private address | The address your sandbox hosts reach this machine on: a VPC, VPN or tailnet address |

## Install with one command

Run this on the control plane machine:

```bash
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \
  | bash -s -- --domain api.example.com --email you@example.com
```

The installer does these steps in order:

1. It installs `git`, `curl`, `jq` and Docker when they are missing. Pass `--yes` to skip the questions.
2. It checks out the repository in `/opt/platinum-control-plane`. A control plane that is already in `/opt/platinum`, the default of older installers, stays there and is updated there.
3. It writes `infra/compose/.env` with `setup.sh`, which generates every secret.
4. It pulls the images and starts the stack.
5. It creates the bucket in the bundled object store.
6. It creates your account and an API key.
7. It prints the URLs, your password, the API key and a host enrollment command.

The guides here name `/opt/platinum-control-plane`. When your control plane is in `/opt/platinum`, use that path instead.

The password and the API key are printed once. They are also kept in `/opt/platinum-control-plane/infra/compose/admin.env`, with mode 600. The URLs and the host command are saved in `/opt/platinum-install-summary.txt`, readable by root only.

| Flag | Effect |
|---|---|
| `--domain` | The API hostname. Required on the first run. |
| `--email` | Your account, and the Let's Encrypt contact. Required on the first run. |
| `--version` | The image tag: `X.Y.Z`, `edge` or `sha-<12 hex>`. Default: the installed version, else the newest release, else `edge`. |
| `--sbx-domain` | Turns on preview URLs. See [Domains & TLS](domains-tls.md). |
| `--console-domain` | Turns on the web console. See [Console](console.md). |
| `--private-ip` | The address sandbox hosts reach this machine on. Default: the private address given in `--domain`, or the address of the default route. |
| `--no-s3` | Leaves out the bundled object store, when you bring your own. |
| `--region` | The region the printed host command joins. Default `eu-west`. |
| `--dir` | Where the repository goes. Default `/opt/platinum-control-plane`, or `/opt/platinum` when the control plane is already there. Do not choose `/opt/platinum` for a new one: a [sandbox host](single-server.md) on the same machine needs it. |
| `--build` | Builds the images from the checkout. See [Build from source](#build-from-source). |
| `--yes` | Installs packages without asking. |

You can run the command again at any time. It keeps every secret, your account and a working API key. It prints a new host command each time, because each token works once.

## Check the control plane

The installer checks `/health` through your domain at the end. It exits with an error when the URL is not reachable yet. Fix DNS or the ports, then run it again: nothing is lost.

```bash
curl https://api.example.com/health
sudo cat /opt/platinum-install-summary.txt
```

When your hosts reach this machine over the public internet, do two steps before you enroll them. [Firewall the shared ports](#firewall-the-shared-ports), and [gate each host's edge proxy](hardening.md#gate-each-hosts-edge-proxy). The gate applies only to hosts enrolled after you set it.

Next, [enroll a sandbox host](sandbox-hosts.md) with the printed command. When the host is ready, create a sandbox with no template, such as `pt sandbox create`. The first such create in an organization builds the default template from `PT_DEFAULT_IMAGE`, which is `python:3.12-slim`. That takes a few minutes. Later creates start from it.

Your account becomes a platform admin once its address is verified. With no email provider, confirm it by hand: see [Console](console.md#confirm-an-address-without-email).

## Choose a version

Both images, `ghcr.io/kortix-ai/platinum-api` and `ghcr.io/kortix-ai/platinum-web`, always run at the same tag.

| Tag | Moves? | Use |
|---|---|---|
| `X.Y.Z` | Never | Production: pin one |
| `latest` | To the highest release | Trying the newest release |
| `edge` | To each `main` commit | Following development |
| `sha-<12 hex>` | Never | One exact `main` commit |

A release tag reuses the images of a commit already built on `main`. So `X.Y.Z` and that commit's `sha-` tag are the same image.

## Install by hand

Use these steps when you want to run each part yourself. They are what the installer runs.

### Write the settings

`setup.sh` writes `.env` with mode 600 and generates every secret.

```bash
git clone https://github.com/kortix-ai/platinum.git
cd platinum/infra/compose
./setup.sh --domain api.example.com --email you@example.com --version X.Y.Z
```

`setup.sh` takes the flags of the installer above, except `--region`, `--dir` and `--yes`. It also takes `--force`, which makes every secret again. Use `--force` on a fresh install only: a new `POSTGRES_PASSWORD` does not open an existing database.

Run `setup.sh` again to change one setting. A flag you leave out keeps its current value, and no secret changes.

### Start the stack

Compose starts `postgres`, then `migrate`, then `server`, then `caddy`.

```bash
docker compose up -d
docker compose logs migrate        # ends with "[migrate] done"
curl https://api.example.com/health
```

When a migration fails, the server does not start.

### Create the bucket

Create the bucket in the bundled object store once, after the first start. The store needs a few seconds to accept it. If the command fails, run it again.

```bash
docker compose exec s3 sh -c 'echo "s3.bucket.create -name platinum" | weed shell'
```

Skip this step with `--no-s3`. See [Object storage](object-storage.md).

### Serve plain HTTP on a private network

With no domain, pass an `http://` address. Caddy then serves plain HTTP. Use this on private networks only.

```bash
./setup.sh --domain http://10.0.0.5 --version X.Y.Z
```

## Firewall the shared ports

Postgres (`:5432`), the bundled store (`:9000`) and the Drive service (`:7600`, `:7601`) are published on the private address, because sandbox hosts use them. Allow only your hosts to reach them. `setup.sh` prints a note when that address is public.

Docker-published ports bypass ufw. Filter them in the `DOCKER-USER` chain instead. Docker rewrites the destination port, so match the original port with conntrack. The drop goes in first, and each allow is inserted above it.

```bash
HOSTS="203.0.113.10 203.0.113.11"     # your sandbox hosts
for port in 5432 9000 7600 7601; do
  sudo iptables -I DOCKER-USER ! -i br-+ -p tcp -m conntrack --ctorigdstport $port --ctdir ORIGINAL -j DROP
  for ip in $HOSTS; do
    sudo iptables -I DOCKER-USER -s $ip -p tcp -m conntrack --ctorigdstport $port --ctdir ORIGINAL -j ACCEPT
  done
done
sudo apt-get install -y iptables-persistent
sudo netfilter-persistent save
```

To add a host later, insert one more `ACCEPT` rule for each port, then save again. For the other ports, see [Hardening](hardening.md#firewall-every-machine).

## Build from source

Build the images from the checkout when you cannot pull the published images, or to run unreleased changes.

```bash
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \
  | bash -s -- --build --version edge --domain api.example.com --email you@example.com
```

`--version` picks the commit to check out and build. The installer remembers `--build`. A later run with no `--version` rebuilds `/opt/platinum-control-plane` as it is, with local changes. It skips the build when nothing changed.

By hand:

```bash
./setup.sh --domain api.example.com --build
docker compose up -d --build
```

`--build` stamps the images with the checkout's commit, so run `setup.sh` again after each pull. `--no-build --version X.Y.Z` goes back to the published images. The console build needs about 2 GB of RAM.

A tree that is not a git checkout has no commit to stamp. Pass one with `--source-version git:<12 hex>`. The server serves the host bundle only when the stamp matches the host agent.

## Remove the control plane

Stop the stack and keep its data:

```bash
cd /opt/platinum-control-plane/infra/compose
docker compose down
```

> **Danger:** `docker compose down -v` also deletes the database, the bundled object store and the pinned host certificates. It cannot be undone. Take a [backup](backups.md) first.

Then delete `/opt/platinum-control-plane` and `/opt/platinum-install-summary.txt`. Leave `/opt/platinum` when a sandbox host runs on this machine: its files are there. Sandbox hosts enrolled to this control plane stop working. [Remove them](sandbox-hosts.md#remove-a-host) first.
