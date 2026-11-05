<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brand/platinum-mark-white.svg"><img src="apps/web/public/brand/platinum-mark-black.svg" alt="Platinum" width="48"></picture>

<h1>Platinum</h1>

**Micro-VM sandboxes for untrusted code, on machines you run.**

[![npm](https://img.shields.io/npm/v/@platinum-dev/sdk?label=npm&color=black)](https://www.npmjs.com/package/@platinum-dev/sdk)
[![PyPI](https://img.shields.io/pypi/v/platinum-sdk?label=pypi&color=black)](https://pypi.org/project/platinum-sdk/)
[![License](https://img.shields.io/badge/license-ELv2-black)](LICENSE)

[Docs](https://sandbox.platinum.dev) · [Self-hosting](#self-hosting) · [Security](SECURITY.md)

</div>

## What is Platinum?

Platinum runs AI-generated and other untrusted code in sandboxes on hardware you control. Each sandbox is its own [Cloud Hypervisor](https://www.cloudhypervisor.org/) micro-VM on stock KVM, with its own kernel, so the isolation boundary is the hypervisor, not a kernel shared with other tenants. You drive it from the TypeScript or Python SDK, the `pt` CLI, the HTTP API, or an MCP server.

- **Sandboxes:** a full Linux machine per sandbox. Run commands, read and write files, run long-lived processes, open a terminal.
- **State:** snapshot a sandbox's disk, fork it, or stop it and resume later, with its memory kept when the host can save it.
- **Volumes:** named file stores that outlive any sandbox. Every change is a commit you can tag, fork or go back to, and many sandboxes can mount one volume at once.
- **Templates:** build the starting image from a Linux container image (any image with `/bin/sh`) or a declarative spec.
- **Networking:** signed preview URLs for ports a sandbox exposes, and per-sandbox egress rules.
- **Secrets:** stored encrypted. The host adds them to outbound HTTPS requests for hosts you allow, so the sandbox never sees the value.
- **Simple to run:** Postgres is the queue. No message broker, no service mesh, no Kubernetes.

### What Platinum isn't

- **Not a container runtime.** Sandboxes don't share a kernel with each other or with the host; every one is a VM.
- **Not a single-machine tool.** It is a control plane plus one or more Linux sandbox hosts. Running both on one machine is not supported.
- **Not Kubernetes-based.** The control plane is one service plus Postgres, and each host runs a single agent.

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
```

```python
from platinum import Platinum

sbx = Platinum().sandboxes.create(wait_for_running=True)
print(sbx.exec(["uname", "-r"]).stdout)  # the guest's own kernel
sbx.delete()
```

The rest of the walkthrough is TypeScript. The Python SDK has the same calls in snake_case, takes keyword arguments, and returns plain dicts from calls such as `fork()` and `expose()`.

### 4. Files and preview URLs

```ts
await sbx.files.write('/tmp/hello.txt', 'hello from a VM');
console.log((await sbx.exec(['cat', '/tmp/hello.txt'])).stdout);

// A server listening on port 3000 inside the sandbox gets a signed URL
// (needs a preview domain: setup.sh --sbx-domain):
const { url } = await sbx.expose(3000);
```

### 5. Keep data in a volume

```ts
const vol = await pt.volumes.open('data');   // get or create
const worker = await pt.sandboxes.create(
  { volumes: { '/data': vol } },
  { waitForRunning: true },
);
await worker.exec(['sh', '-c', 'echo kept > /data/note.txt']);
await worker.delete();                       // /data/note.txt stays in the volume
```

Volumes need object storage and are off on a new install; [`infra/compose/README.md`](infra/compose/README.md#enroll-a-sandbox-host) shows how to create the bucket and turn them on. More in the [volumes guide](https://sandbox.platinum.dev/guides/volumes).

### 6. Fork, stop and resume

```ts
const child = await sbx.fork();   // a new sandbox booted from this one's disk
await sbx.stop();                 // stopped; memory is kept when the host can save it
await sbx.resume();               // back where it left off

await pt.sandboxes.delete(child.id);
await sbx.delete();
```

### 7. CLI and MCP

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

## Self-hosting

A deployment has two parts: a **control plane** (the API, the scheduler and Postgres) on any Linux server, and one or more **sandbox hosts**, Linux machines with KVM that run the VMs. Add hosts to add capacity; the control plane schedules across all of them.

**1. Start the control plane.** The quickest way is the Docker Compose stack, on a Linux server with DNS for your API hostname pointing at it:

```bash
git clone https://github.com/kortix-ai/platinum.git && cd platinum/infra/compose
./setup.sh --domain api.example.com --email you@example.com \
  --console-domain app.example.com --version edge
docker compose up -d
```

`setup.sh` writes `.env` and generates every secret once; `docker compose up -d` pulls the published images (`ghcr.io/kortix-ai/platinum-api` and `platinum-web`). Add `--sbx-domain sbx.example.com` (with wildcard DNS) to turn on preview URLs. Pin a release (`--version X.Y.Z`) for production. [`infra/compose/README.md`](infra/compose/README.md) covers versions, upgrades, backups and building from source.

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
| [Architecture](https://sandbox.platinum.dev/architecture/) | Components, lifecycle, storage, networking and security. |
| [Upgrades](https://sandbox.platinum.dev/deployment/upgrades) and [backups](https://sandbox.platinum.dev/deployment/backups) | Running it in production. |
| [Limitations](docs/LIMITATIONS.md) | What is not supported yet, and measured numbers with their caveats. |
| [Security](SECURITY.md) | The threat model and how to report a vulnerability. |

## License

Platinum is available under the [Elastic License 2.0](LICENSE): you can read, modify and self-host it, but not offer it to others as a hosted service. The SDKs, CLI and MCP server in `packages/` are MIT.
