# Where Platinum sits

Platinum is the self-hostable infrastructure cloud for AI workloads: sandboxes, volumes, CI/CD runners, apps, workers, browsers and an AI Gateway on one platform. It runs on infrastructure you own, and one control plane orchestrates every host you enroll. The same platform runs hosted at platinum.dev.

The goal is one stop for every AI workload. Sandboxes are where it started and where it is strongest today; the rest are in early access behind config switches, and GPU compute and inference on your own GPUs are planned. The public roadmap is `apps/web/lib/roadmap.ts` (served at `/roadmap`), and the README's Roadmap section says the same in prose.

## Products and status

| Product | Status | Switch |
|---|---|---|
| Sandboxes, volumes, templates, networking, secrets, regions | Available | — |
| CI/CD Runners | Early access | `runners.enabled` (default on) |
| Apps | Early access | `flags.apps_enabled` (default off) |
| Workers | Early access | `flags.cell_runtime_enabled` (default off) |
| Browsers | Early access | `flags.browsers_enabled` (default off) |
| AI Gateway | Early access: routing only | `flags.inference_enabled` (default on) |
| GPU compute, inference on your own GPUs, hybrid inference | Planned | — |

**AI Gateway, precisely.** The product is called the AI Gateway; its API stays at `/v1/inference`. Today it is a router: one OpenAI-compatible endpoint in front of on-demand API providers, with failover between them (`apps/api/src/inferenceModels.ts`). It does not run models. Planned: GPU hosts as a primitive the scheduler places work on, models deployed on your own GPUs, and a per-model percentage split of traffic between your GPU compute and the API providers. Never describe the planned parts as shipped.

## The sandbox landscape

A frank look at the sandbox-cloud landscape, where Platinum started.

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
2. **Self-hosting.** Elastic License 2.0 (SDKs, CLI and MCP server MIT), single repo, one `infra/compose/install.sh`. No SaaS dependency, no per-sandbox markup, no `aws sts get-caller-identity` chains.
3. **Transparency.** Every shipped feature has a script in [`verify/`](../verify/) and every security claim is backed by a test we run ourselves. The methodology is what we publish, not just the conclusions.
4. **Low latency.** Pool warm-claim in ~14 ms p50. The control plane is a Bun process; a sandbox lifecycle is a Postgres row flip.

## What we're not

1. **Only a managed cloud.** platinum.dev is the hosted option, but every product must also run on hardware you provision. Nothing ships that only works on our infrastructure.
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

- **Hyperscale serverless today.** Workers (Cloudflare Workers projects on your own hosts) and Apps (blue-green deploys from Git) are early access, not yet a replacement for a mature serverless or app platform at scale.
- **GUI dev environments for humans.** Cloud dev-environment products are purpose-built for that, with the IDE plumbing we don't ship.

## The honest constraint list

- Single CP / single PG today — HA story is roadmap.
- Cross-CPU-feature snapshot/restore is auto-pinned to the origin host (we don't lie about CPUID compatibility).
- Active TCP sockets break across pause/resume — we restore identity, not network sessions.
- Pool exhaustion is the throughput cliff (~26 sbx/s sustained → ~1 sbx/s on cold spawn).

Full list in [`docs/LIMITATIONS.md`](LIMITATIONS.md). We'd rather ship that list slowly than shorten it with marketing.
