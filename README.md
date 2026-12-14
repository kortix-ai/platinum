<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brand/platinum-mark-white.svg"><img src="apps/web/public/brand/platinum-mark-black.svg" alt="Platinum" width="48"></picture>

<h1>Platinum</h1>

**The self-hosted sandbox cloud for AI agents.**

Micro-VM sandboxes, volumes, browsers, CI runners and more, each in its own hardware-isolated VM, on machines you run.

[![npm](https://img.shields.io/npm/v/@platinum-dev/sdk?label=npm&color=black)](https://www.npmjs.com/package/@platinum-dev/sdk)
[![PyPI](https://img.shields.io/pypi/v/platinum-sdk?label=pypi&color=black)](https://pypi.org/project/platinum-sdk/)
[![License](https://img.shields.io/badge/license-ELv2-black)](LICENSE)

[Docs](https://sandbox.platinum.dev) · [Products](#products) · [Self-hosting](#self-hosting) · [Security](SECURITY.md)

</div>

## What is Platinum?

Platinum is the compute layer for AI agents, on hardware you control. It runs agent code in sandboxes, keeps their files in versioned volumes, gives agents real browsers, runs your CI jobs and serves models over an OpenAI-compatible API. Every sandbox, browser and runner job runs in its own [Cloud Hypervisor](https://www.cloudhypervisor.org/) micro-VM on stock KVM, with its own kernel, so the isolation boundary is the hypervisor, not a kernel shared with other tenants. You drive it from the TypeScript or Python SDK, the `pt` CLI, the HTTP API, an MCP server, or the dashboard.

## Products

### Available

| Product | What it does |
|---|---|
| **[Sandboxes](docs/sandboxes.md)** | A full Linux machine per sandbox. Run commands, read and write files, run long-lived processes, open a terminal. Snapshot, fork, or stop and resume later with memory kept. |
| **[Volumes](docs/volumes.md)** | Named file systems that outlive any sandbox. Every change is a commit you can tag, fork or go back to, many sandboxes can mount one volume at once, and each volume is also an S3 bucket. |
| **[Browsers](docs/browsers.md)** | Chromium in its own micro-VM, driven over a CDP URL from Playwright, Puppeteer or any agent framework. Headless or headful, saved profiles that stay signed in, a live view you can watch and take over in the dashboard. |
| **[CI Runners](docs/runners.md)** | GitHub Actions jobs on Platinum. Change one `runs-on:` line and each job gets its own fresh sandbox, deleted when the job ends, with sticky disks for build caches. |
| **[Inference](docs/inference.md)** | Open models over an OpenAI-compatible API, billed per token. A self-hosted deployment points it at any OpenAI-compatible model server. |

### Early access

Shipped, behind a switch. An operator turns each one on for the whole deployment or for one organization ([how](#turning-products-on)).

| Product | What it does |
|---|---|
| **[Managed PI](docs/internal/hosted-agents.md)** | Hosted [PI](https://pi.dev) coding agents. Define an agent once, start sessions over REST, stream their events, and keep every session's messages and files on volumes you own. |
| **Apps** | Long-running services on a stable URL, deployed from an image or a build. |
| **[Workers](docs/runtimes.md)** | Cloudflare Workers projects on your own hosts: each Worker is a folder that `cell` sandboxes boot from. |
| **Schedules** | Cron schedules that start a stopped sandbox, run a command in it and stop it again. |
| **SDK compatibility** | The E2B, Daytona, Browserbase, Steel, Kernel, Browser Use, Hyperbrowser and Anchor APIs on Platinum, so an unmodified SDK works by changing its base URL. |
| **PTXP** | Your dev machine on Platinum: every terminal and coding agent on your own box, its ports on your `localhost`, one box or thirty. Private beta. |

### Planned

Not built yet. Planned items say what they will do, not when.

| Product | What it will do |
|---|---|
| **Managed GPU** | GPU machines enrolled the way KVM hosts are, and GPU sandboxes scheduled on them next to everything else. |
| **Inference on your GPUs** | Serve open models on your own GPU machines, behind the same Inference API. |
| **Hybrid inference** | Split each model's traffic between your own GPUs and on-demand API providers. |
| **Managed PI Cloud** | Managed PI for every organization: agents, sessions and their volumes as a hosted product, on by default. |

### Built in

- **Templates:** build the starting image from a Linux container image (any image with `/bin/sh`) or a declarative spec.
- **Networking:** signed preview URLs for ports a sandbox exposes, and per-sandbox egress rules.
- **Secrets:** stored encrypted. The host adds them to outbound HTTPS requests for hosts you allow, so the sandbox never sees the value.
- **Webhooks:** signed HTTP events for sandbox, snapshot and template changes.
- **Teams:** organizations, scoped API keys and an audit log.
- **Simple to run:** Postgres is the queue. No message broker, no service mesh, no Kubernetes.

## Run your first sandbox

### 1. Install the SDK

```bash
npm i @platinum-dev/sdk      # TypeScript / JavaScript
pip install platinum-sdk     # Python
```

### 2. Point it at your control plane

Platinum is self-hosted: set up a control plane and a sandbox host first ([Self-hosting](#self-hosting)). Then create a key on the dashboard's **API Keys** tab:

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

## Give an agent a browser

```ts
import { Platinum } from '@platinum-dev/sdk';
import { chromium } from 'playwright';

const pt = new Platinum();
const browser = await pt.browsers.create({ name: 'research' });
const pw = await chromium.connectOverCDP(browser.cdp_url);
const page = await (pw.contexts()[0] ?? await pw.newContext()).newPage();
await page.goto('https://example.com');
console.log(await page.title());
await pw.close();
await pt.browsers.delete(browser.id);
```

Save a profile to keep logins between runs, or open the live view in the dashboard to watch and hand control back and forth. See [Browsers](docs/browsers.md), [profiles](docs/browsers-profiles.md) and [identity](docs/browsers-identity.md).

## Run CI on Platinum

Connect GitHub once from the dashboard's **Runners** tab, then point a job at a Platinum label:

```yaml
jobs:
  build:
    runs-on: platinum-4vcpu-ubuntu-2404
    steps:
      - uses: actions/checkout@v4
      - run: make test
```

Each job gets a fresh sandbox with a single-use runner. Jobs with other labels keep running where they run today. See [Runners](docs/runners.md).

## Concepts

| | |
|---|---|
| **Template** | The starting disk for a sandbox, built from a container image or a declarative spec. |
| **Sandbox** | A running VM made from a template, with its own writable disk, network and kernel. |
| **Snapshot** | A point-in-time copy of a sandbox's disk. Forks boot from one. |
| **Volume** | A named, versioned file store that sandboxes mount and that outlives them. |
| **Browser** | A Chromium running in its own sandbox, reached over a CDP URL, with an optional saved profile. |
| **Runner** | A single-use GitHub Actions runner in a fresh sandbox, one per job. |
| **Host** | A Linux machine with KVM that runs sandboxes. A control plane schedules across many. |

## Self-hosting

A deployment has two parts: a **control plane** (the API, the scheduler and Postgres) on any Linux server, and one or more **sandbox hosts**, Linux machines with KVM that run the VMs. Add hosts to add capacity; the control plane schedules across all of them.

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

### Turning products on

Sandboxes, volumes, templates, secrets and webhooks work out of the box. The rest are switched on in the admin config (`/internal/admin/config`). A per-organization override (`PATCH /internal/admin/org-overrides/<org_id>`) turns one organization on or off whatever the switch says.

| Product | Switch | Default | To use it |
|---|---|---|---|
| Browsers | `flags.browsers_enabled` | Off | The first switch-on builds the browser template (about 1-2 minutes). |
| CI Runners | `runners.enabled` | On | Configure the runner GitHub App (`runners.github_app_*`); until then the runner routes answer 503. |
| Inference | `flags.inference_enabled` | On | Set `PT_INFERENCE_UPSTREAM_URL` to an OpenAI-compatible model server. |
| Managed PI | `flags.agents_enabled` | Off | Per organization: `{"set": {"agents": true}}`. |
| Apps | `flags.apps_enabled` | Off | Per organization: the `apps` override. |
| Workers | `flags.cell_runtime_enabled` | Off | Per organization: the `cell` override. |
| Schedules | `flags.sandbox_schedules` | Off | |
| SDK compatibility | `flags.compat_<name>_enabled` | Off | One switch per API: `e2b`, `daytona`, `browserbase`, `steel`, `kernel`, `browser_use`, `hyperbrowser`, `anchor`. |
| PTXP | `flags.ptxp_enabled` | Off | Per organization: the `ptxp` override. |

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
| [Browsers](docs/browsers.md) | Headless and headful Chromium, CDP, profiles, live view and handoff. |
| [Runners](docs/runners.md) | GitHub Actions on Platinum: labels, machine sizes, sticky disks. |
| [Secrets](docs/secrets.md) | Encrypted secrets injected on the way out, never seen by the sandbox. |
| [Webhooks](docs/webhooks.md) | Signed events and delivery retries. |
| [Inference](docs/inference.md) | Open models over an OpenAI-compatible API: models, keys, usage and self-hosted setup. |
| [Architecture](https://sandbox.platinum.dev/architecture/) | Components, lifecycle, storage, networking and security. |
| [Upgrades](https://sandbox.platinum.dev/deployment/upgrades) and [backups](https://sandbox.platinum.dev/deployment/backups) | Running it in production. |
| [Limitations](docs/LIMITATIONS.md) | What is not supported yet, and measured numbers with their caveats. |
| [Security](SECURITY.md) | The threat model and how to report a vulnerability. |

## License

Platinum is available under the [Elastic License 2.0](LICENSE): you can read, modify and self-host it, but not offer it to others as a hosted service. The SDKs, CLI and MCP server in `packages/` are MIT.
