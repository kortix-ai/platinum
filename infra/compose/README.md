# Control plane on Docker Compose

Runs the Platinum control plane on one machine from prebuilt images: Postgres,
migrations, the API server, Caddy for TLS, and optionally an S3-compatible store
and the web console. Nothing is compiled.

**Topology.** The control plane runs in Docker. Sandboxes do not: each sandbox is
a micro-VM on a separate Linux machine with KVM (`/dev/kvm`), enrolled with the
installer the control plane serves. To run both on one machine, add
`docker-compose.single-server.yml` to `COMPOSE_FILE` (docs/self-hosting/single-server.md).

| Image | What it is |
| --- | --- |
| `ghcr.io/kortix-ai/platinum-api` | API server, migrations, and the host bundle it serves to sandbox hosts |
| `ghcr.io/kortix-ai/platinum-web` | Web console (optional) |

Both are `linux/amd64`, and both always run at the same `PLATINUM_VERSION`.

## Versions

| Tag | Moves? | Use |
| --- | --- | --- |
| `X.Y.Z` | never | production: pin one |
| `latest` | to each new release | trying the newest release |
| `edge` | to every `main` commit | following development |
| `sha-<12 hex>` | never | one exact `main` commit |

Release tags are cut from commits already built and tested on `main`, so `X.Y.Z`
and that commit's `sha-` tag are the same image.

## Install

One command on a fresh Ubuntu machine installs Docker, checks out this repository
in `/opt/platinum`, runs `setup.sh`, starts the stack, creates the bucket, your
account and an API key, and prints a host enrollment command. Re-running it keeps
everything; `--version X.Y.Z` upgrades. `install.sh --help` lists the options.

```bash
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \
  | bash -s -- --domain api.example.com --email you@example.com
```

By hand, on a Linux machine with Docker Engine and the Compose plugin, with DNS for your
API hostname pointing at it and ports 80/443 open:

```bash
git clone https://github.com/kortix-ai/platinum.git
cd platinum/infra/compose
./setup.sh --domain api.example.com --email you@example.com --version X.Y.Z
docker compose up -d
docker compose logs migrate        # both migration lanes, then "[migrate] done"
curl https://api.example.com/health
```

Check out the same release you run (`git clone --branch vX.Y.Z`), so the compose files match the images. The latest release is `0.1.0`; `edge` follows `main`.

- `setup.sh` writes `.env` (mode 600) and generates every secret once. Re-running
  it keeps them, so it is safe to run again to change a setting. `--force`
  regenerates them all: only for a fresh install, since a new `POSTGRES_PASSWORD`
  no longer opens the existing database. Back up `.env`: it holds the keys that
  encrypt stored secrets.
- `--private-ip` is the address sandbox hosts reach this machine on (detected when
  omitted). Postgres and the bundled S3 store are published there; firewall them to
  your hosts. Docker-published ports bypass ufw.
- `--sbx-domain sbx.example.com` turns on preview URLs (needs a wildcard DNS record
  and certificate, see the `Caddyfile`), `--console-domain app.example.com` the web
  console, and `--no-s3` drops the bundled store when you bring your own (`PT_S3_*`
  in `.env`).
- With the bundled store, create the bucket once after the first start:

  ```bash
  docker compose exec s3 sh -c 'echo "s3.bucket.create -name platinum" | weed shell'
  ```

- Every setting is documented in `env.example`. A fresh install with no Stripe key
  starts with billing off.

## Enroll a sandbox host

Mint a one-time install command. A host joins the region you name: `eu-west` or
`us-east` by default (the region map is the `placement.regions` config key).

```bash
source .env    # for ADMIN_TOKEN
curl -s -X POST "https://api.example.com/v1/admin/hosts/bootstrap-tokens" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"label":"host-1","region":"eu-west"}'
```

Run the printed `install_command` as root on a fresh Ubuntu 24.04 machine with
`/dev/kvm`. The host downloads its agents, the volume helper and the guest kernel
from this control plane, built from the same commit as the server.

Persistent volumes are off by default. With S3 configured, turn them on:

```bash
for k in flags.volumes_enabled flags.vol_v1_enabled; do
  curl -s -X PUT "https://api.example.com/internal/admin/config/$k" \
    -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"value":true}'
done
```

## Upgrade

```bash
cd platinum/infra/compose
git pull                                  # compose file and Caddyfile changes
./setup.sh --version X.Y.Z                # new version; every secret is kept
docker compose pull
docker compose up -d                      # migrate runs first; the server waits for it
```

Then upgrade each sandbox host's agents to the new release by running a fresh
install command on it (mint a new token): the installer only accepts the bundle
built with the server it came from.

### Migrations and rollback

Each start runs `migrate` first: the versioned migrations, then the idempotent
hand-written ones. Both are no-ops when nothing is new, and a failed migration
stops the rollout before the server starts. Migrations only add to the schema, so
a server one release older normally still runs against it, but **moving back to an
older image does not undo a migration.** The only way to return the database to an
earlier state is to restore a backup taken before the upgrade. Take one first.

## Data and backups

| Volume | Holds | Losing it |
| --- | --- | --- |
| `pgdata` | the database: accounts, sandboxes, templates, keys | everything |
| `s3data` | the bundled S3 store: templates, snapshots, volumes | all stored sandbox data |
| `cpstate` | pinned sandbox-host certificates | hosts unschedulable until they re-register |
| `caddy_data` | TLS certificates | re-issued on start (rate limits apply) |

Back up the database and `.env` together:

```bash
docker compose exec -T postgres pg_dump -U platinum -Fc platinum > platinum-$(date +%F).dump
cp .env env-$(date +%F).backup
```

Restore into a fresh stack before starting the server:

```bash
docker compose up -d postgres
docker compose exec -T postgres pg_restore -U platinum -d platinum --clean --if-exists < platinum-DATE.dump
docker compose up -d
```

Back up the S3 bucket with your store's own tools (or any S3 sync tool).

## Build from source

For contributors, or to run unreleased changes:

```bash
./setup.sh --domain api.example.com --build    # adds docker-compose.build.yml
docker compose up -d --build
```

`--build` stamps the images with the checkout's commit (`git:<12 hex>`); re-run
`setup.sh` after each pull. `--no-build --version X.Y.Z` goes back to the
published images. The console build needs about 2 GB of RAM.

`smoke.sh` checks a stack started from any image tag: migrations (twice), health,
the served installer, the host bundle and the console.

```bash
PLATINUM_VERSION=edge ./smoke.sh
```
