<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brand/platinum-mark-white.svg"><img src="apps/web/public/brand/platinum-mark-black.svg" alt="Platinum" width="48"></picture>

<h1>Platinum</h1>

**The self-hostable infrastructure cloud for AI. Run it on machines you own.**

Sandboxes · Volumes · CI/CD Runners · Apps · Workers · Browsers · Inference

[![npm](https://img.shields.io/npm/v/@platinum-dev/sdk?label=npm&color=black)](https://www.npmjs.com/package/@platinum-dev/sdk)
[![PyPI](https://img.shields.io/pypi/v/platinum-sdk?label=pypi&color=black)](https://pypi.org/project/platinum-sdk/)
[![License](https://img.shields.io/badge/license-ELv2-black)](LICENSE)

[Docs](https://www.platinum.dev/docs) · [Self-hosting](#self-hosting) · [Hosted cloud](https://platinum.dev) · [Security](SECURITY.md)

</div>

## What is Platinum?

Platinum is one cloud for every AI workload: agent sandboxes, persistent storage, CI/CD, app hosting, workers, browsers and model inference. You run it on infrastructure you own, from one server to a fleet across many regions. One control plane orchestrates every machine you enroll, so you get a full cloud without a hyperscaler underneath it.

The goal is a one-stop infrastructure cloud for AI workloads of every kind. Your agents, your code and your data stay on hardware you control. You do not stitch five vendors together, and no other company's cloud sits between you and your compute.

- **Sovereign:** the control plane, host agents and clients are all in this repository. Run it in your datacenter, on rented bare metal, or in a region your compliance rules require.
- **Orchestrated:** add a Linux machine with KVM and it becomes capacity. The control plane schedules sandboxes, runners, apps and workers across all your hosts and regions.
- **Isolated:** every sandbox, runner job, app and browser runs in its own [Cloud Hypervisor](https://www.cloudhypervisor.org/) micro-VM with its own kernel. The boundary is the hypervisor, not a kernel shared with other tenants.
- **Simple to run:** Postgres is the queue. No message broker, no service mesh, no Kubernetes.
- **One API:** drive everything from the TypeScript or Python SDK, the `pt` CLI, the HTTP API or an MCP server.

Do not want to run it yourself? The same platform runs as a hosted cloud at [platinum.dev](https://platinum.dev).

## What you can run

| Product | What it does | Status |
|---|---|---|
| **Sandboxes** | A full Linux machine per sandbox for agents and untrusted code. Run commands, read and write files, run long-lived processes, open a terminal. Snapshot, fork, or stop and resume with memory kept. | Available |
| **Volumes** | Named file stores that outlive any sandbox. Every change is a commit you can tag, fork or roll back, and many sandboxes can mount one volume at once. | Available |
| **Templates** | Build the starting disk from any Linux container image with `/bin/sh`, or from a declarative spec. | Available |
| **Networking & secrets** | Signed preview URLs for exposed ports and egress rules per sandbox. Secrets stay encrypted, and the host adds them to outbound HTTPS requests, so the sandbox never sees the value. | Available |
| **CI/CD Runners**\* | GitHub Actions jobs, each in a fresh single-use micro-VM, with GitHub's cache protocol served on every host. | Early access |
| **Apps**\* | Deploy a web app from a Git repository. Each deploy is blue-green: traffic moves only after the new version passes its health check. | Early access |
| **Workers**\* | Run Cloudflare Workers projects on your own hosts, unmodified: Durable Objects, KV, R2, D1, Queues, Workflows and cron triggers. | Early access |
| **Browsers**\* | Headless Chromium, each in its own sandbox, driven with Playwright over CDP. Profiles keep their logins between runs. | Early access |
| **Inference**\* | One OpenAI-compatible endpoint that routes to on-demand API providers, with failover between them and one price per model. It routes today; running models on your own GPUs is [planned](#roadmap). | Early access |

\* Early-access products sit behind a config switch, so each deployment turns them on when it is ready. Set them on the admin config page (`/internal/admin/config`).

| Product | Switch | Default |
|---|---|---|
| CI/CD Runners | `runners.enabled` | on |
| Apps | `flags.apps_enabled` | off |
| Workers | `flags.cell_runtime_enabled` | off |
| Browsers | `flags.browsers_enabled` | off |
| Inference | `flags.inference_enabled` | on |

Sandboxes, volumes and templates are the foundation. Runners, apps and browsers are built on them, so they inherit the same isolation, scheduling, storage and billing.

## Roadmap

Platinum aims to be the entire infrastructure cloud for AI workloads, on infrastructure you own. The full list is at [platinum.dev/roadmap](https://www.platinum.dev/roadmap).

- **Available:** sandboxes, volumes, templates, networking and secrets, and self-hosting across regions.
- **Early access:** CI/CD Runners, Apps, Workers, Browsers and inference routing.
- **Planned:**
  - **GPU compute:** enroll GPU machines the way you enroll KVM hosts. The control plane schedules GPU workloads on them next to everything else.
  - **Deploy your own inference:** serve open models on your own GPUs, behind the same OpenAI-compatible endpoint.
  - **Hybrid inference:** split each model's traffic by percentage between your own GPU compute and on-demand API providers.
  - **General availability:** Runners, Apps, Workers and Browsers leave early access and are on by default.

## Run your first sandbox

### 1. Install the SDK

```bash
npm i @platinum-dev/sdk      # TypeScript / JavaScript
pip install platinum-sdk     # Python
```

### 2. Point it at your control plane

Set up a control plane and a sandbox host first ([Self-hosting](#self-hosting)), or use the hosted cloud at [platinum.dev](https://platinum.dev). Then create a key on the dashboard's **API Keys** tab:

```bash
export PT_API_URL=https://api.example.com
export PT_TOKEN=<your API key>
```

### 3. Start a sandbox and run a command

```ts
import { Platinum } from '@platinum-dev/sdk';

const pt = new Platinum();  // reads PT_API_URL and PT_TOKEN
// The first create on a new install also builds the default template, which takes a few minutes.
const sbx = await pt.sandboxes.create({}, { waitForRunning: true, waitTimeoutMs: 600_000 });
const res = await sbx.exec(['uname', '-r']);
console.log(res.stdout);  // the guest's own kernel
await sbx.delete();
```

```python
from platinum import Platinum

sbx = Platinum().sandboxes.create(wait_for_running=True, wait_timeout_ms=600_000)
print(sbx.exec(["uname", "-r"]).stdout)  # the guest's own kernel
sbx.delete()
```

Files, processes, preview URLs, volumes, snapshots and forks each have a [guide](https://sandbox.platinum.dev/guides/), in TypeScript and Python.

### 4. CLI and MCP

```bash
npm i -g @platinum-dev/cli
pt mcp init claude     # or cursor / windsurf
```

## Concepts

| | |
|---|---|
| **Template** | The starting disk for a sandbox, built from a container image or a declarative spec. |
| **Sandbox** | A running VM made from a template, with its own writable disk, network and kernel. |
| **Snapshot** | A point-in-time copy of a sandbox's disk. Forks boot from one. |
| **Volume** | A named, versioned file store that sandboxes mount and that outlives them. |
| **Host** | A Linux machine with KVM that runs sandboxes. A control plane schedules across many. |
| **Region** | A group of hosts in one location. A sandbox is placed in the region you select. |

## Self-hosting

A deployment has two parts: a **control plane** (the API, the scheduler and Postgres) on any Linux server, and one or more **sandbox hosts**, Linux machines with KVM that run the VMs. Add hosts to add capacity, in one region or many; the control plane schedules across all of them. Sandboxes, runners, apps and browsers all run on these hosts.

**1. Start the control plane.** On a fresh Ubuntu server with DNS for your API hostname pointing at it, one command installs Docker, starts the Docker Compose stack, creates your account, an API key and the storage bucket, and prints the command that enrolls a sandbox host:

```bash
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \
  | bash -s -- --domain api.example.com --email you@example.com --console-domain app.example.com
```

Run the host command it prints as root on a KVM machine; the account and API key it prints replace steps 2 and 3 below. [Installation](docs/self-hosting/installation.md) lists the installer's options. By hand, the same stack is:

```bash
git clone --branch v0.1.0 https://github.com/kortix-ai/platinum.git && cd platinum/infra/compose
./setup.sh --domain api.example.com --email you@example.com \
  --console-domain app.example.com --version 0.1.0
docker compose up -d
```

`setup.sh` writes `.env` and generates every secret once; `docker compose up -d` pulls the published images (`ghcr.io/kortix-ai/platinum-api` and `platinum-web`). Add `--sbx-domain sbx.example.com` (with wildcard DNS) to turn on preview URLs. Use the same version for the checkout and the images; `--version edge` follows `main` instead. [`infra/compose/README.md`](infra/compose/README.md) covers versions, upgrades, backups and building from source.

**2. Enroll a sandbox host.** Mint a one-time install command, then run the `install_command` it prints as root on the host:

```bash
source .env    # for ADMIN_TOKEN
curl -s -X POST "https://api.example.com/v1/admin/hosts/bootstrap-tokens" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"label":"host-1","region":"eu-west"}'
```

**3. Sign up** at `https://app.example.com` with the email you gave `setup.sh`. That address can register even though sign-up is invite-only. Then create an API key on the **API Keys** tab.

### Requirements

| | Needs |
|---|---|
| Control plane | A Linux server with Docker for the Compose stack. A small VM is enough. |
| Sandbox hosts | x86_64 Linux with hardware virtualization (`/dev/kvm`); bare metal is recommended. The installer is tested on Ubuntu 24.04 and sets up everything else. |
| Postgres | Bundled with the Compose stack. |
| Object storage | Optional. Any S3-compatible store, or the bundled one. Needed for volumes, archives, backups, moving sandboxes between hosts and sharing templates. |

## How it works

| Component | Path | What it does |
|---|---|---|
| Control plane | [`apps/api`](apps/api) | The API and scheduler, written in TypeScript on Bun. Postgres holds all state and is the work queue. |
| Host agent | [`hosts/host-agent`](hosts/host-agent) | A Go service on each sandbox host. Pulls work from the control plane and runs one Cloud Hypervisor VM per sandbox. |
| In-VM agent | [`hosts/invm-agent`](hosts/invm-agent) | A small static binary inside every sandbox. Serves exec and files to the host over vsock, never over the network. |
| Edge proxy | [`apps/edge`](apps/edge) | Runs on each host and serves signed preview URLs for ports a sandbox exposes. |

Under the hood:

- **Disks** are copy-on-write clones of a template, so a new sandbox's disk costs almost nothing. Volumes attach as extra block devices.
- **Networking** gives each VM its own virtual network interface on a host bridge, with egress rules per sandbox.
- **Isolation** is the hypervisor. VMs run as an unprivileged user, each in its own cgroup. Hosts pull work from the control plane over HTTPS, and the control plane's calls to a host use TLS with a pinned certificate and a token, firewalled to the control plane's address.

Clients and dashboards live in [`packages/`](packages) (TypeScript and Python SDKs, CLI, MCP server) and [`apps/web`](apps/web).

### Repository layout

```text
apps/api/          control plane: API, scheduler, migrations
apps/web/          dashboard and docs site
apps/edge/         edge proxy for preview URLs (runs on each host)
apps/runner-cache/ GitHub Actions cache service for Runners (runs on each host)
hosts/host-agent/  host agent (Go)
hosts/invm-agent/  in-VM agent (Go, static)
hosts/pt-ka/       guest keepalive baked into templates
packages/          TypeScript and Python SDKs, CLI, MCP server
infra/             host installer, systemd units, Docker Compose stack
docs/              architecture, runbooks and limitations
verify/            end-to-end checks and benchmarks
```

## Working on the code

The control plane runs anywhere Bun and Postgres do, so you can develop and test it locally. The host and in-VM agents are Go, and running sandboxes needs a Linux machine with `/dev/kvm`.

```bash
# Control plane
cd apps/api
bun install
cp .env.example .env.local   # then fill in DATABASE_URL and friends
bun run db:migrate        # always db:migrate, never db:push
bun run dev               # http://localhost:3000, hot reload
bun test

# Go agents
cd hosts/host-agent && go build ./...
cd hosts/invm-agent && go build ./...
```

Schema changes must be backward compatible and applied before the code that reads them. Hand-written SQL in `apps/api/migrations/` is applied separately with `psql -f`.

## Documentation

| Guide | What you will learn |
|---|---|
| [Self-hosting with Docker](infra/compose/README.md) | Versions, install, host enrollment, volumes, upgrades, migrations and backups. |
| [Sandboxes](https://sandbox.platinum.dev/guides/sandboxes) | Create, exec, files, processes, stop and resume. |
| [Snapshots](https://sandbox.platinum.dev/guides/snapshots) | Snapshots and forks, and what they keep. |
| [Volumes](https://sandbox.platinum.dev/guides/volumes) | Mounts, sync modes, history, tags and forks. |
| [Templates](https://sandbox.platinum.dev/guides/templates) | Building templates from images and specs. |
| [Networking](https://sandbox.platinum.dev/guides/networking) | Preview URLs and egress rules. |
| [Regions](https://www.platinum.dev/docs/regions) | Where sandboxes run, and how to select a region. |
| [Browsers](https://www.platinum.dev/docs/browsers) | Headless Chromium with persistent profiles, driven over CDP. |
| [Inference](https://www.platinum.dev/docs/inference) | The OpenAI-compatible inference router. |
| [Runtimes and Workers](docs/runtimes.md) | Execution backends, and running Cloudflare Workers projects. |
| [Architecture](https://sandbox.platinum.dev/architecture/) | Components, lifecycle, storage, networking and security. |
| [Upgrades](https://sandbox.platinum.dev/deployment/upgrades) and [backups](https://sandbox.platinum.dev/deployment/backups) | Running it in production. |
| [Limitations](docs/LIMITATIONS.md) | What is not supported yet, and measured numbers with their caveats. |
| [Security](SECURITY.md) | The threat model and how to report a vulnerability. |

## License

Platinum is available under the [Elastic License 2.0](LICENSE): you can read, modify and self-host it, but not offer it to others as a hosted service. The SDKs, CLI and MCP server in `packages/` are MIT.
