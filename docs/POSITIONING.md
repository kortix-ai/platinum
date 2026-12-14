# Where Platinum sits

A frank look at the sandbox-cloud landscape and the cases Platinum is built for.

## The five-bucket map

Sandbox / remote-execution products tend to land in one of these buckets:

| Bucket | Examples | Isolation primitive | Multi-tenant story |
|---|---|---|---|
| **In-process code interpreters** | Pyodide, JupyterLite, `vm2`, `isolated-vm` | language VM / wasm | none — host process trust |
| **Container sandboxes** | devcontainer-style workspaces | namespaces + cgroups | trust the kernel |
| **Hardened containers** | gVisor, kata-containers, Sysbox | user-space kernel / nested namespaces | trust user-space syscall reimplementation OR a 2nd kernel |
| **Hosted microVM clouds (managed)** | managed SaaS sandbox clouds | microVM (their infra) | their problem, you can't see it |
| **Self-host microVM cloud** | **Platinum** | microVMs on your own hardware | you own the host, primitives are documented |

Platinum is the only thing in bucket 5 you can `git clone` and run on a fresh Ubuntu box in 30 minutes. That's the position.

## What we add over the managed alternatives

- **API shape:** existing sandbox SDKs work with a base-URL + key swap. We ship `/pause`, `/resume`, `/files/watch`, and more.
- **Isolation:** microVM per sandbox on your own hardware. Same security class, no managed cloud markup.
- **What we don't do:** managed multi-region routing and marketplace ecosystems. If you want SaaS, stay on a managed provider.
- **What we add:** signed Ed25519 snapshots, host fleet you can audit.

### Vs "just run Docker / Kubernetes"
- Containers share the host kernel. A kernel CVE inside one container is potentially a CVE for every container on the box. A microVM gives you a separate kernel per sandbox.
- If you're never running untrusted code and you control every byte that goes into your containers, this is irrelevant — keep using containers.
- Once you put an LLM or a third party in the loop, the "untrusted code" assumption changes and so does the cost calculus.

## What we're optimised for

1. **Agent workloads.** An LLM that needs to spawn a sandbox, run something, snapshot, fork into N branches, kill the losers, persist the winner.
2. **Self-hosting.** Elastic License 2.0, single repo, one `01-bootstrap.sh`. No SaaS dependency, no per-sandbox markup, no `aws sts get-caller-identity` chains.
3. **Transparency.** Every shipped feature has a script in [`verify/`](../verify/) and every security claim is backed by a test we run ourselves. The methodology is what we publish, not just the conclusions.
4. **Low latency.** Pool warm-claim in ~14 ms p50. The control plane is a Bun process; a sandbox lifecycle is a Postgres row flip.

## What we're not

1. **A managed cloud.** No SaaS plan. You provision the hardware (Scaleway integration helps), we give you the control plane.
2. **An IDE.** Cloud dev-environment tools are solving developer ergonomics, not agent compute. We don't ship a VS Code anywhere.
3. **A scheduler at hyperscale.** Single Postgres / single Bun process today. HA is a real roadmap item ([`LIMITATIONS.md`](LIMITATIONS.md)), not done.
4. **A reinvention.** We use standard microVM and Linux primitives. The novelty isn't in those primitives, it's in stitching them into a familiar sandbox API surface that ships in 30 min on your own metal.

## Use cases we built for

- **AI agent runners.** Spawn-per-task or persistent-per-user; fork to explore branches; snapshot the winning state.
- **Sandboxed code execution for SaaS products.** Replace third-party code-interpreter APIs with infrastructure you own.
- **CI-on-microVMs.** Each job in a fresh VM with a custom Docker template; teardown when done.
- **Workshop / training environments.** Spin up N identical sandboxes from a snapshot; tear them all down at the end of the day.
- **Reproducible workspaces for ML.** Persistent sandbox per researcher; GPU passthrough when needed.

## Use cases we are *not* the answer for

- **Stateless function compute.** You want a serverless function platform like Lambda or Cloudflare Workers.
- **Highly available web apps.** This isn't an app platform. Run your Bun/Node app under a normal orchestrator; use Platinum for the per-tenant sandbox compute it spawns.
- **GUI dev environments for humans.** Cloud dev-environment products are purpose-built for that, with the IDE plumbing we don't ship.

## The honest constraint list

- Single CP / single PG today — HA story is roadmap.
- Cross-CPU-feature snapshot/restore is auto-pinned to the origin host (we don't lie about CPUID compatibility).
- Active TCP sockets break across pause/resume — we restore identity, not network sessions.
- Pool exhaustion is the throughput cliff (~26 sbx/s sustained → ~1 sbx/s on cold spawn).

Full list in [`docs/LIMITATIONS.md`](LIMITATIONS.md). We'd rather ship that list slowly than shorten it with marketing.
