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

Platinum runs AI-generated and other untrusted code in sandboxes on your own hardware. Each sandbox is its own [Cloud Hypervisor](https://www.cloudhypervisor.org/) micro-VM on stock KVM, with its own kernel, so the isolation boundary is the hypervisor, not a shared-kernel container. You drive it from the TypeScript or Python SDK, the CLI, or an MCP server.

- **Fast:** claiming a pre-booted sandbox takes 10 to 14 ms, and its first command runs about 22 ms later on a single box ([numbers](#performance)).
- **Stateful:** snapshot, fork, stop and resume sandboxes, and attach persistent volumes.
- **Batteries included:** secrets, preview URLs for exposed ports, templates built from Linux container images (any image with `/bin/sh`), and a terminal over WebSocket.
- **Simple to run:** Postgres is the queue. No message broker, no service mesh, no Kubernetes.

## Run your first sandbox

### 1. Install the SDK

```bash
npm i @platinum-dev/sdk      # TypeScript / JavaScript
pip install platinum-sdk     # Python
```

### 2. Point it at your control plane

Platinum is self-hosted: set up a control plane and one sandbox host first ([Self-hosting](#self-hosting)). Then create a key on the dashboard's **API Keys** tab:

```bash
export PT_API_URL=https://api.example.com
export PT_TOKEN=<your API key>
```

### 3. Start a sandbox and run a command

```ts
import { Platinum } from '@platinum-dev/sdk';

const pt = new Platinum();  // reads PT_API_URL and PT_TOKEN
const sbx = await pt.sandboxes.create({}, { waitForRunning: true });
const res = await sbx.exec(['uname', '-r']);
console.log(res.stdout);  // the guest's own kernel
```

```python
from platinum import Platinum

sbx = Platinum().sandboxes.create(wait_for_running=True)
print(sbx.exec(["uname", "-r"]).stdout)  # the guest's own kernel
sbx.delete()
```

The rest of the walkthrough is TypeScript; every call has the same name in Python (`files.write`, `expose`, `fork`, `stop`, `resume`).

### 4. Files and preview URLs

```ts
await sbx.files.write('/tmp/hello.txt', 'hello from a VM');
console.log((await sbx.exec(['cat', '/tmp/hello.txt'])).stdout);

// A server listening on port 3000 inside the sandbox gets a signed URL:
const { url } = await sbx.expose(3000);
```

### 5. Fork, stop and resume

```ts
const child = await sbx.fork();   // a new sandbox booted from this one's disk
await sbx.stop();                 // stopped, with its memory kept
await sbx.resume();               // back where it left off

await pt.sandboxes.delete(child.id);
await sbx.delete();
```

### 6. CLI and MCP

```bash
npm i -g @platinum-dev/cli
pt mcp init claude     # or cursor / windsurf
```

### 7. Read the docs

[sandbox.platinum.dev](https://sandbox.platinum.dev) has a guide for every feature, in TypeScript and Python.

## Self-hosting

Platinum runs on two kinds of machine: a **control plane** (API, scheduler, Postgres), which runs in Docker, and one or more **sandbox hosts** (Ubuntu 24.04 with `/dev/kvm`), which are not containers. Running both on one machine is not supported.

**1. Start the control plane** on a Linux machine with Docker, with DNS for your API hostname pointing at it:

```bash
git clone https://github.com/kortix-ai/platinum.git && cd platinum/infra/compose
./setup.sh --domain api.example.com --email you@example.com \
  --console-domain app.example.com --version edge
docker compose up -d
```

`setup.sh` generates every secret into `.env` and pulls the published images (`ghcr.io/kortix-ai/platinum-api` and `platinum-web`). Pin a release (`--version X.Y.Z`) for production. [`infra/compose/README.md`](infra/compose/README.md) covers versions, upgrades, backups and building from source.

**2. Enroll a sandbox host.** Mint a one-time install command, then run the `install_command` it prints as root on the host:

```bash
source .env
curl -s -X POST "$PT_PUBLIC_API_URL/v1/admin/hosts/bootstrap-tokens" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"label":"host-1","region":"eu-west"}'
```

**3. Sign in** at `https://app.example.com` with the email you gave `setup.sh`, and create an API key.

## How it works

| Component | Path | What it does |
|---|---|---|
| Control plane | [`apps/api`](apps/api) | The API and scheduler (Bun, Hono, Drizzle). Postgres holds all state and is the work queue. |
| Host agent | [`hosts/host-agent`](hosts/host-agent) | Runs on each sandbox host as root. Polls the control plane for work and runs one Cloud Hypervisor process per sandbox. |
| In-VM agent | [`hosts/invm-agent`](hosts/invm-agent) | A ~2.8 MB static binary inside every sandbox. Serves exec and files over vsock only (port 18047, no TCP). |
| Edge proxy | [`apps/edge`](apps/edge) | Serves signed preview URLs for ports a sandbox exposes. |

Under the hood:

- **Disks** are XFS reflink copies of a template, so a new rootfs costs almost nothing. Volumes hot-attach as extra block devices.
- **Networking** gives each VM a TAP device on a host bridge, with nftables egress rules per sandbox.
- **Host to guest** traffic goes over vsock, and control-plane-to-host RPC uses mutual TLS behind a firewall allowlist.
- **Object storage** (any S3-compatible store) is optional. It enables archive, cross-host moves, backups, persistent volumes, builds from an uploaded context, and sharing templates between hosts.

Clients and dashboards live in [`packages/`](packages) (TypeScript and Python SDKs, CLI, MCP server) and [`apps/web`](apps/web).

## Performance

Historical P50 results from [`verify/`](verify) on a 6-core AMD EPYC host with NVMe (Scaleway EM-B130E), measured with `curl -w` on the control plane itself, so they exclude your network. Single-box puts the control plane and the sandbox host on one machine; split-box puts them on separate machines in one datacenter.

| What | Single-box | Split-box |
|---|---:|---:|
| Claim a pre-booted sandbox from the warm pool | 14 ms | 10 ms |
| First exec on a warm sandbox, end to end | 22 ms | 32 ms |
| Exec round trip (control plane to guest and back) | 4 ms | 14 ms |
| Cold boot of the base template (rootfs copy, network, VM boot, agent up) | 98 ms | 98 ms |
| Resume a stopped sandbox | ~0.3 s | ~1.2 s |
| Snapshot (disk, point in time) | ~0.2 s | ~0.2 s |
| Fork from a snapshot | ~3.5 s | ~3.5 s |

Cold boot is 313 ms at P95, and the first command after a cold boot runs at about 133 ms. Creates run at about 26 per second while the warm pool lasts and drop to about 1 per second once it is empty. Larger images take longer. [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) has the full numbers and their limits.

**Capacity.** Two knobs decide how much a host takes on. `PT_CPU_OVERCOMMIT` (host agent, default `5`) sets how many vCPUs are sold per logical CPU (SMT threads count). `PT_HOST_CPU_REFUSE_PCT` (control plane, default `85`) stops placing new sandboxes on a host whose measured CPU use is above that percentage. Most agent workloads sit idle most of the time, so the ticket ceiling and the real-CPU guard are kept separate.

GPU sandboxes (a real NVIDIA card passed through to the VM) are in preview.

## Working on the code

The control plane, dashboard, SDKs and CLI run on macOS. Sandbox hosts need Linux with `/dev/kvm`.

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

- [Self-hosting with Docker](infra/compose/README.md): versions, install, upgrades, backups and migrations.
- [Self-hosting guide](https://sandbox.platinum.dev/getting-started/quickstart): control plane, sandbox hosts and your first sandbox.
- [Guides](https://sandbox.platinum.dev/guides/): one page per feature, in TypeScript and Python.
- [Deployment](https://sandbox.platinum.dev/deployment/): upgrades, backups and running in production.
- [Security](SECURITY.md): the threat model and how to report a vulnerability.

## License

Platinum is available under the [Elastic License 2.0](LICENSE): you can read, modify and self-host it, but not offer it to others as a hosted service. The SDKs, CLI and MCP server in `packages/` are MIT.
