<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brand/platinum-mark-white.svg"><img src="apps/web/public/brand/platinum-mark-black.svg" alt="Platinum" width="48"></picture>

<h1>Platinum</h1>

**The full-stack agent cloud.** Infrastructure for AI agents.

Micro-VM sandboxes, volumes, browsers, CI runners and an AI gateway, on one API. Open source: use our cloud today, or run the same platform on your own bare metal.

[![npm](https://img.shields.io/npm/v/@platinum-dev/sdk?label=npm&color=black)](https://www.npmjs.com/package/@platinum-dev/sdk)
[![PyPI](https://img.shields.io/pypi/v/platinum-sdk?label=pypi&color=black)](https://pypi.org/project/platinum-sdk/)
[![License](https://img.shields.io/badge/license-ELv2-black)](LICENSE)

[Website](https://www.platinum.dev) · [Docs](https://www.platinum.dev/docs) · [Quickstart](#quickstart) · [Self-hosting](#self-hosting) · [For AI agents](#for-ai-agents) · [Coming next](#coming-next)

</div>

---

## What is Platinum?

Platinum gives every AI agent its own computer. A sandbox is a [Cloud Hypervisor](https://www.cloudhypervisor.org/) micro-VM with its own kernel, disk and network, running in under a second. Around it sit the other things agents need: volumes for files that outlive the sandbox, real browsers, CI runners and an AI gateway that puts open models behind one OpenAI-compatible API.

Our vision is to be the **sovereign compute provider**: a whole cloud for AI that you can own and run yourself, from one server to a fleet of CPU and GPU machines, with no hyperscaler underneath. Use it on our machines today, and move it onto yours whenever you want.

- **Isolated.** Every sandbox, browser and runner job is its own micro-VM. The boundary is the hypervisor, not a kernel shared with other tenants.
- **Stateful.** Stop a sandbox and resume it later with its memory kept. Snapshot it and fork it into identical copies.
- **Yours.** The control plane, host agents and clients are all in this repository. Run it on one server or a fleet across regions, or use the hosted cloud at [platinum.dev](https://www.platinum.dev).
- **Simple to run.** Postgres is the queue. No message broker, no service mesh, no Kubernetes.
- **One API.** TypeScript and Python SDKs, the `pt` CLI, the HTTP API, an MCP server and a dashboard.

## Products

### Available

| Product | What it does |
|---|---|
| **[Sandboxes](https://www.platinum.dev/docs/sandboxes)** | A full Linux machine per agent. Run commands, read and write files, run long-lived processes, open a terminal. Snapshot, fork, or stop and resume with memory kept. |
| **[Volumes](https://www.platinum.dev/docs/volumes)** | Named file systems that outlive any sandbox. Every change is a commit you can tag, fork or go back to. Many sandboxes can mount one volume, and each volume is also an S3 bucket. |
| **[Browsers](https://www.platinum.dev/docs/browsers)** | Chromium in its own micro-VM, driven over CDP from Playwright, Puppeteer or any agent framework. Saved profiles stay signed in; a live view lets you watch and take over. |
| **[CI Runners](https://www.platinum.dev/docs/runners)** | CI rebuilt for agents that push all day. Change one `runs-on:` line and each GitHub Actions job gets a fresh sandbox, billed by the second with no minimum, deleted when the job ends, with sticky disks for build caches. |
| **[AI Gateway](https://www.platinum.dev/docs/inference)** | Open models over one OpenAI-compatible API, with failover between providers, billed per token. A self-hosted deployment points it at any OpenAI-compatible model server. |

Every product is built on the same pieces: **templates** from any container image, **networking** with signed preview URLs and egress rules, **secrets** the host adds to outbound requests so the sandbox never sees them, **webhooks**, and **teams** with scoped API keys and an audit log.

### Coming next

Early access products are shipped behind a switch that an operator turns on for a deployment or one organization ([how](#turning-products-on)). Planned products are not built yet; each says what it will do, not when.

| Product | Status | What it does |
|---|---|---|
| **[Managed PI](docs/internal/hosted-agents.md)** | Early access | Hosted [PI](https://pi.dev) coding agents. Define an agent once, start sessions over REST, stream their events, and keep each session's messages and files on volumes you own. |
| **Apps** | Early access | Long-running services on a stable URL, deployed from an image or a build. |
| **[Workers](docs/runtimes.md)** | Early access | Managed Cloudflare Workers: run Workers projects unmodified on your own hosts, next to your sandboxes. |
| **Node management** | Planned | Add any machine, CPU or GPU, as a compute node and manage the whole fleet from the control plane. |
| **Managed GPU** | Planned | GPU machines and GPU sandboxes, scheduled next to everything else. |
| **Inference** | Planned | Serve open models on your own GPU machines, behind the AI Gateway. |
| **Hybrid inference** | Planned | Split each model's traffic between your own GPUs and on-demand API providers. |
| **Managed PI Cloud** | Planned | Managed PI for every organization: agents, sessions and their volumes as a hosted product, on by default. |

## Quickstart

### 1. Install

```bash
npm i @platinum-dev/sdk      # TypeScript / JavaScript
pip install platinum-sdk     # Python
npm i -g @platinum-dev/cli   # the pt CLI
```

### 2. Get an API key

Sign in at [platinum.dev](https://www.platinum.dev/dashboard), or [run your own control plane](#self-hosting). Create a key on the dashboard's **API Keys** tab.

```bash
export PT_TOKEN=<your API key>
export PT_API_URL=https://api.example.com   # self-hosted only; the hosted cloud is the default
```

### 3. Start a sandbox

```ts
import { Platinum } from '@platinum-dev/sdk';

const pt = new Platinum();  // reads PT_API_URL and PT_TOKEN
const sbx = await pt.sandboxes.create({}, { waitForRunning: true });
const res = await sbx.exec(['uname', '-r']);
console.log(res.stdout);  // the guest's own kernel
await sbx.delete();
```

```python
from platinum import Platinum

sbx = Platinum().sandboxes.create(wait_for_running=True)
print(sbx.exec(["uname", "-r"]).stdout)  # the guest's own kernel
sbx.delete()
```

```bash
pt init                          # logs in, then prints the next steps
pt sandbox create -t pt-base
```

On a new self-hosted install, the first create also builds the default template, which takes a few minutes. Pass a longer wait (`waitTimeoutMs: 600_000`, `wait_timeout_ms=600_000`) the first time.

Coming from another sandbox cloud? See the guides for [E2B](https://www.platinum.dev/docs/migrate-from-e2b) and [Modal](https://www.platinum.dev/docs/migrate-from-modal).

## Examples

**Keep files in a volume.** The file outlives the sandbox that wrote it.

```ts
const vol = await pt.volumes.create('data');
const sbx = await pt.sandboxes.create({ volumes: { '/data': vol } }, { waitForRunning: true });
await sbx.exec('echo hello > /data/hello.txt');
await sbx.delete();
console.log(await vol.files.readText('/hello.txt'));  // hello
```

**Fork a sandbox.** Copy a running sandbox into an identical one, for evals or parallel attempts.

```ts
const f = await sbx.fork();
```

**Give an agent a browser.**

```ts
import { chromium } from 'playwright';

const browser = await pt.browsers.create({ name: 'research' });
const pw = await chromium.connectOverCDP(browser.cdp_url);
const page = await (pw.contexts()[0] ?? await pw.newContext()).newPage();
await page.goto('https://example.com');
console.log(await page.title());
await pw.close();
await pt.browsers.delete(browser.id);
```

**Run CI on Platinum.** Connect GitHub once from the dashboard's **Runners** tab, then point a job at a Platinum label:

```yaml
jobs:
  build:
    runs-on: platinum-4vcpu-ubuntu-2404
    steps:
      - uses: actions/checkout@v4
      - run: make test
```

**Call a model.** Any OpenAI client works with a Platinum key.

```ts
import OpenAI from 'openai';

const apiUrl = process.env.PT_API_URL ?? 'https://api.platinum.dev';
const client = new OpenAI({ baseURL: `${apiUrl}/v1/inference`, apiKey: process.env.PT_TOKEN });
const completion = await client.chat.completions.create({
  model: 'deepseek-v4.1-flash',
  messages: [{ role: 'user', content: 'What is 2 + 2?' }],
});
```

Every example has a full guide, in TypeScript and Python, in the [docs](https://www.platinum.dev/docs).

## For AI agents

Platinum is built to be driven by agents. Point yours at one of these:

| | |
|---|---|
| **MCP server** | Hosted at `https://api.platinum.dev/mcp`: `claude mcp add --transport http platinum https://api.platinum.dev/mcp`, then sign in with OAuth. Gives the agent sandbox tools: run code, read and write files, drive a browser, use volumes. `?permissions=read,exec,write,manage` adds create and delete, and `?toolsets=` picks product areas. See [docs/agents.md](docs/agents.md). |
| **Agent skill** | [`skills/platinum/SKILL.md`](skills/platinum/SKILL.md), also served at `https://www.platinum.dev/.well-known/agent-skills/platinum/SKILL.md`. Drop it into your agent's skills folder. |
| **llms.txt** | [`/llms.txt`](https://www.platinum.dev/llms.txt) indexes every docs page; [`/llms-full.txt`](https://www.platinum.dev/llms-full.txt) is all of them in one file. |
| **OpenAPI** | [`/openapi.json`](https://api.platinum.dev/openapi.json) describes every endpoint. |
| **Working on this repository** | Read [`AGENTS.md`](AGENTS.md) first. It holds the rules for changes, tests and releases. |

If you are an agent reading this to use Platinum:

1. The API key is in `PT_TOKEN`. On a self-hosted deployment the API's address is in `PT_API_URL`.
2. Create a sandbox, run commands with `exec`, read and write files, then delete the sandbox when the task is done. A stopped sandbox keeps its disk; a deleted one is gone.
3. Put files that must outlive the sandbox on a volume.
4. Send an operator contact email in your `User-Agent` on every automated request ([policy](https://www.platinum.dev/automation.md)).

## Concepts

| | |
|---|---|
| **Template** | The starting disk for a sandbox, built from a container image or a declarative spec. |
| **Sandbox** | A running micro-VM made from a template, with its own writable disk, network and kernel. |
| **Snapshot** | A point-in-time copy of a sandbox's disk. Forks boot from one. |
| **Volume** | A named, versioned file store that sandboxes mount and that outlives them. |
| **Browser** | Chromium in its own sandbox, reached over a CDP URL, with an optional saved profile. |
| **Runner** | A single-use GitHub Actions runner in a fresh sandbox, one per job. |
| **Host** | A Linux machine with KVM that runs sandboxes. A control plane schedules across many. |
| **Region** | A group of hosts in one place. A sandbox runs in the region you select. |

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

Sandboxes, volumes, templates, secrets and webhooks work out of the box. The rest are switched on in the admin config (`/internal/admin/config`). A per-organization override (`PATCH /internal/admin/org-overrides/<org_id>`) controls access for that organization; Apps requires both the global switch and its org grant.

| Product | Switch | Default | To use it |
|---|---|---|---|
| Browsers | `flags.browsers_enabled` | Off | The first switch-on builds the browser template (about 1-2 minutes). |
| CI Runners | `runners.enabled` | On | Configure the runner GitHub App (`runners.github_app_*`); until then the runner routes answer 503. |
| AI Gateway | `flags.inference_enabled` | On | Set `PT_INFERENCE_UPSTREAM_URL` to an OpenAI-compatible model server. |
| Managed PI | `flags.agents_enabled` | Off | Per organization: `{"set": {"agents": true}}`. |
| Apps (experimental) | `flags.apps_enabled` | Off | Both the global switch and `{"set": {"apps": true}}` per organization. |
| Workers | `flags.cell_runtime_enabled` | Off | Per organization: the `cell` override. |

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

## Contributing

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

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. For anything large, open an issue first so we can agree on the direction.

## Documentation

| Guide | What you will learn |
|---|---|
| [Quickstart](https://www.platinum.dev/docs/quickstart) | From a container image to a template, a sandbox, a snapshot and a fork. |
| [Sandboxes](https://www.platinum.dev/docs/sandboxes) | Create, exec, files, processes, stop and resume. |
| [Snapshots](https://www.platinum.dev/docs/snapshots) | Snapshots and forks, and what they keep. |
| [Volumes](https://www.platinum.dev/docs/volumes) | Mounts, history, tags, forks and S3 access. |
| [Templates](https://www.platinum.dev/docs/templates) | Building templates from images and specs. |
| [Networking](https://www.platinum.dev/docs/networking) | Preview URLs and egress rules. |
| [Browsers](https://www.platinum.dev/docs/browsers) | Headless and headful Chromium, CDP, profiles, live view and handoff. |
| [Runners](https://www.platinum.dev/docs/runners) | GitHub Actions on Platinum: labels, machine sizes, sticky disks. |
| [AI Gateway](https://www.platinum.dev/docs/inference) | Models, keys, usage and self-hosted setup. |
| [Secrets](https://www.platinum.dev/docs/secrets) | Encrypted secrets added on the way out, never seen by the sandbox. |
| [Webhooks](https://www.platinum.dev/docs/webhooks) | Signed events and delivery retries. |
| [Self-hosting](https://www.platinum.dev/docs/self-hosting) | Installation, hosts, domains, object storage, upgrades and backups. |
| [Limitations](docs/LIMITATIONS.md) | What is not supported yet, and measured numbers with their caveats. |
| [Security](SECURITY.md) | The threat model and how to report a vulnerability. |

## License

Platinum is available under the [Elastic License 2.0](LICENSE): you can read, modify and self-host it, but not offer it to others as a hosted service. The SDKs, CLI and MCP server in `packages/` are MIT.
