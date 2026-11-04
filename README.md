<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brand/platinum-mark-white.svg"><img src="apps/web/public/brand/platinum-mark-black.svg" alt="Platinum" width="48"></picture>

<h1>Platinum</h1>

**Micro-VM sandboxes for untrusted code, on machines you run.**

[Self-hosting guide](https://sandbox.platinum.dev/getting-started/quickstart) · [Docs](https://sandbox.platinum.dev) · [Security](SECURITY.md)

</div>

Each sandbox is its own [Cloud Hypervisor](https://www.cloudhypervisor.org/) VM on stock KVM, with its own kernel. The isolation boundary is the hypervisor, not a shared-kernel container.

- **Fast:** a cold sandbox boots in about 100 ms, and the first command on a warm one runs in about 22 ms.
- **Stateful:** snapshot, fork, stop and resume sandboxes, and attach persistent volumes.
- **Batteries included:** secrets, preview URLs for exposed ports, templates built from any Docker image, and a terminal over WebSocket.
- **Simple to run:** Postgres is the queue. No message broker, no service mesh, no Kubernetes.

## Quick start

Platinum runs on two kinds of machine: a **control plane** (API, scheduler, Postgres) and one or more **sandbox hosts** (Linux with `/dev/kvm`). The [self-hosting guide](https://sandbox.platinum.dev/getting-started/quickstart) walks through both, step by step.

```bash
# 1. On the control plane
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum-sandbox/main/install.sh \
  | bash -s -- --domain api.example.com --email you@example.com

# 2. On each sandbox host: run the line the installer prints, plus this host's IP
curl -fsSL -H 'Authorization: Bearer htok_...' https://api.example.com/install.sh \
  | sudo bash -s -- htok_... https://api.example.com default default-1 <host-ip>
```

Replace `api.example.com` with your own domain and point its DNS at the control plane first.

Then create your first sandbox. Both SDKs read `PT_API_URL` and `PT_TOKEN`.

**TypeScript** (`npm i @platinum-dev/sdk`)

```ts
import { Platinum } from '@platinum-dev/sdk';

const sbx = await new Platinum().sandboxes.create({}, { waitForRunning: true });
console.log((await sbx.exec(['uname', '-r'])).stdout);  // the guest's own kernel
await sbx.delete();
```

**Python** (`pip install platinum-sdk`)

```python
from platinum import Platinum

sbx = Platinum().sandboxes.create(wait_for_running=True)
print(sbx.exec(["uname", "-r"]).stdout)  # the guest's own kernel
sbx.delete()
```

**CLI** (`npm i -g @platinum-dev/cli`) and **MCP server** (`pt mcp init claude`, or `cursor` / `windsurf`) are also available.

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
- **Object storage** (any S3-compatible store) is optional. It enables archive, cross-host moves, backups and template builds.

Clients and dashboards live in [`packages/`](packages) (TypeScript and Python SDKs, CLI, MCP server) and [`apps/web`](apps/web).

## Performance

Measured on a 6-core AMD EPYC host with NVMe, with the control plane on its own machine. P50 values.

| What | Time |
|---|---:|
| Cold spawn (rootfs copy, network, VM boot, agent ready) | 98 ms |
| First exec on a warm sandbox, end to end | 22 ms |
| Exec round trip (control plane to guest and back) | 4 ms on one box, 14 ms split |
| Resume a stopped sandbox | ~0.3 s on one box, ~1.2 s split |
| Snapshot (disk, point in time) | ~0.2 s |
| Fork from a snapshot | ~3.5 s |
| Sustained creates | 26 sandboxes/s |

**Capacity.** Two knobs decide how much a host takes on. `PT_CPU_OVERCOMMIT` (host agent, default `5`) sets how many vCPUs are sold per physical core. `PT_HOST_CPU_REFUSE_PCT` (control plane, default `85`) stops placing new sandboxes on a host whose measured CPU use is above that percentage. Most agent workloads sit idle most of the time, so the ticket ceiling and the real-CPU guard are kept separate.

GPU sandboxes (a real NVIDIA card passed through to the VM) are in preview.

## Working on the code

The control plane is the only part that runs on macOS. Sandbox hosts need Linux with `/dev/kvm`.

```bash
# Control plane
cd apps/api
bun install
cp .env.example .env      # then fill in DATABASE_URL and friends
bun run db:migrate        # always db:migrate, never db:push
bun run dev               # http://localhost:3000, hot reload
bun test

# Go agents
cd hosts/host-agent && go build ./...
cd hosts/invm-agent && go build ./...
```

Schema changes must be backward compatible and applied before the code that reads them. Hand-written SQL in `apps/api/migrations/` is applied separately with `psql -f`.

## Documentation

- [Self-hosting guide](https://sandbox.platinum.dev/getting-started/quickstart): control plane, sandbox hosts and your first sandbox.
- [Guides](https://sandbox.platinum.dev/guides/): one page per feature, in TypeScript and Python.
- [Deployment](https://sandbox.platinum.dev/deployment/): upgrades, backups and running in production.
- [Security](SECURITY.md): the threat model and how to report a vulnerability.

## License

Platinum is available under the [Elastic License 2.0](LICENSE): you can read, modify and self-host it, but not offer it to others as a hosted service. The SDKs, CLI and MCP server in `packages/` are MIT.
