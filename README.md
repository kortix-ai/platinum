<p align="center">
  <img src="pt-cover.png" alt="Platinum" width="100%" />
</p>

<h1 align="center">Platinum</h1>

<p align="center">
  <b>Hardware-isolated sandboxes for developers and AI agents.</b><br/>
  Bare-metal · self-hosted · one Cloud Hypervisor microVM per sandbox.<br/>
  <i>CPU sandboxes spawn in ~98 ms (~22 ms warm). GPU sandboxes get a real NVIDIA card via VFIO — 882 imgs/s ResNet50 fp16 on T4 inside the microVM.</i>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#performance">Performance</a> ·
  <a href="#gpu-sandboxes-preview">GPU</a> ·
  <a href="docs/inference.md">Inference</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="DEPLOY.md">Deploy</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="TESTED.md">Tested</a>
</p>

---

Drop-in for [E2B](https://e2b.dev/), [Daytona](https://daytona.io/) and [Modal](https://modal.com/), run on your own metal. Each sandbox is a [Cloud Hypervisor](https://www.cloudhypervisor.org/) microVM on stock KVM — the boundary is the hypervisor, not a container runtime.

| Piece | Lines | Form |
|---|---:|---|
| Control plane (Bun + Hono + Drizzle + Postgres) | **12.7 k** TS | 1 process |
| Host agent (Go, per sandbox host) | **7.9 k** Go | 1 binary, 24 files |
| Edge proxy (HMAC preview URLs) | **0.7 k** TS | 1 binary |
| In-VM agent (vsock RPC) | **0.5 k** Go | 1 binary, 2.8 MB static |
| **Total product** | **≈ 21.8 k** | **4 binaries** |

Postgres is the queue. `cp --reflink=auto` is the storage layer. `systemd-run --scope` is the per-VM isolation. No broker, no service mesh, no Kubernetes.

## Performance

Two topologies are measured against. Single-box (CP + sandbox host on the same machine) hits the original Cube-class numbers. Split-box (CP on its own box, N sandbox hosts) adds one ~0.3 ms intra-DC RTT + TLS-resumed handshake per guest-side RPC — `/exec` jumps from 4 → 14 ms but warm-claim is unchanged because claim is pure DB work.

Server-side numbers from a `curl -w` run on the CP itself (Scaleway PAR2, `EM-B130E-NVMe-64G`, 6c AMD EPYC, 60 GB DDR5). Reproduce with `verify/perf-prod.sh` for split-box or `verify/perf-quick.sh` for single-box.

| Path | Single-box P50 | Split-box P50 (prod) |
|---|---:|---:|
| Warm allocation (DB UPDATE — no network) | **14 ms** | **10 ms** |
| `/exec` roundtrip (CP → host vsock-rpc proxy → guest) | **4 ms** | **14 ms** |
| Cold spawn (reflink · TAP · CH boot · vsock up) | 98 ms | 98 ms |
| First exec, warm path end-to-end | 22 ms | 32 ms |
| Resume from stop-snap (cold-boot origin) | 309 ms | ~1.2 s |
| Snapshot (disk point-in-time) | ~0.2 s | ~0.2 s |
| Fork / clone from snapshot (cold boot of snapshot disk) | ~3.5 s | ~3.5 s |
| Sustained throughput | 26 sbx/s | 26 sbx/s |

Suna `kortix/computer:0.8.44` (13.6 GB image): warm-claim → health 200 in **~860 ms** end-to-end. From a laptop add ~140 ms WAN RTT + TLS handshake.

### Capacity model

Two-layer cap, so the ticket inventory and the actual cabin pressure are independent levers:

| Knob | Default | Job |
|---|---:|---|
| `PT_CPU_OVERCOMMIT` | `5` | ticket ceiling — `cpu_total = physical × 5`. How many `cpu=1` tickets we'll sell. (Was 20×; lowered to 5× after prod Kortix agents measured ~18% real CPU/sandbox.) |
| `PT_HOST_CPU_REFUSE_PCT` | `85` | failsafe — scheduler refuses placement when host-agent-reported `cpu_used_pct` (from `/proc/stat`, sent every 5 s heartbeat) is above this. Fail-open if metadata missing. |

Empirics from `verify/perf-realapp.sh` + `perf-saturate.sh` (12-core host, 30 sandboxes each running a Python `ThreadingHTTPServer` doing 50 KiB alloc + 200 SHA-256 rounds/req — representative of a "small API endpoint" workload):

| Active fraction | host user-CPU% | p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| 10 % (3 of 30 active) | 24 | 11 ms | 26 ms | 30 ms |
| 33 % (10) | 31 | 12 ms | 28 ms | 35 ms |
| 66 % (19) | 37 | 11 ms | 27 ms | **97 ms** |
| 100 % (29) | 31 | 11 ms | 27 ms | 98 ms |

The 5× ticket ceiling is conservative for the agent-sandbox workload (typical active ratio 1–10 %). For always-on web-service customers the soft cliff is around 5–8× active. The 85% real-CPU failsafe protects against runaway mixes without changing the ticket math. Live numbers from `/metrics`:

```
aec_host_cpu_used_pct{ip="51.159.214.43"} 34.7    # actual
aec_host_cpu_alloc_ratio{ip="51.159.214.43"} 0.16 # tickets sold
```


### GPU sandboxes (preview)

Spawn a sandbox with one or more passthrough GPUs by setting `gpus`:

```ts
const sbx = await dn.sandboxes.create({
  template: "aec-cuda",
  cpu: 8, ram_mb: 16384, disk_gb: 20,
  gpus: 1,                        // claims one VFIO-bound GPU; scheduler bin-packs across hosts
});
```

The scheduler exposes free capacity at `/v1/gpu/capacity` and `/v1/regions`, and the dashboard's spawn form gates the GPU input on this discovery (so users in regions without GPU hosts never see a knob that would 503). Each sandbox gets the GPU via Cloud Hypervisor's `--device path=/sys/bus/pci/devices/<bdf>,iommu=on` — real PCI passthrough with IOMMU isolation, not vGPU partitioning.

**Verified end-to-end on AWS g4dn.metal** (8× Tesla T4, bare-metal x86, true IOMMU, PyTorch 2.5.1 + CUDA 12.1 baked into the `aec-cuda` template). Numbers from a single sandbox running [`verify/megabench.py`](verify/megabench.py); reproduce with `PT_GPU_TPL=aec-cuda verify/p1-wave12-gpu-real-ml.sh`.

| Workload | Result | vs T4 spec |
|---|---:|---|
| Cold-boot incl. nvidia driver + CUDA init | **~66 s + 432 ms** | one-time |
| `matmul 4096² fp16` (CUDA cores, not Tensor Cores) | **25.9 TFLOPS** | 40% of 65 TF TC peak |
| `matmul 4096² fp32` | 4.5 TFLOPS | 55% of 8.1 TF peak |
| `memcopy d2d 1 GiB` | **245 GB/s** | 76% of 320 GB/s peak |
| **ResNet50 fp16 inference @ batch=64** | **883 imgs/s** (72 ms/batch) | matches A100-class throughput-per-$ |
| ResNet50 fp16 @ batch=1 (latency) | 163 imgs/s (6.1 ms) | |
| Attention `Q@Kᵀ + softmax + @V` seq=1024, batch=4, fp16 | 3.92 ms | |
| Concurrent GPU-sandbox bin-packing | 8 × 1-GPU sandboxes (`verify/p1-wave11`: 9/9 pass) | |
| Provisioning a fresh GPU host via CP | `POST /internal/admin/providers/:id/provision-host` → ready in ~10 min | |

**Provider abstraction** — `cloud_providers` table holds AES-256-GCM-encrypted IAM creds; `infra/scripts/providers/{aws,scaleway,hetzner}.sh` are the per-cloud dispatchers. The unified `infra/scripts/host-install.sh` brings any provider's bare-metal box into the fleet with one command.

**Spend tracking** — `GET /v1/admin/spend` returns per-host lifetime cost and the fleet's current $/hour and $/day burn rate, sampled every 60 s from each host's `price_per_hour_cents`. Recorded at provision time; for an AWS g4dn.metal box it's $7.82/hour ($187.68/day) on-demand.

**Reaper interaction** — the CP's phantom-running reaper used to kill GPU sandboxes mid-CUDA-init when invm-agent took too long to answer a ping (cuBLAS/cuDNN loading hogs the guest vsock for 5–10 s). Fixed in `apps/api/src/reconciler.ts:198` + `apps/api/src/invmAgent.ts:103` — every in-flight `execInvm` short-circuits the phantom check to "alive", and `last_activity_at` bumps **before** the call so a hanging exec still counts as "user is here." Without this, the CUDA context never tore down cleanly and subsequent sandboxes hit NVRM Xid 140 on init.

## Quick start

```bash
npm i @platinum-dev/sdk          # or:  pip install platinum-sdk
```

```ts
import { Platinum } from "@platinum-dev/sdk";
const dn = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const sbx = await dn.sandboxes.create({ template: "pt-base", type: "ephemeral" });
await sbx.exec(["uname", "-a"]);
await sbx.fork();                                            // ~2.5 s (snapshot + clone)
await sbx.delete();
```

**E2B drop-in:** `E2B_API_URL=$PT_API_URL E2B_API_KEY=$PT_TOKEN` — upstream `@e2b/code-interpreter` works unchanged.

### Working on the control plane

Control-plane config is committed to the repo, encrypted with
[dotenvx](https://dotenvx.com) — one profile per environment, each with its own
Platinum keypair, shared through the team key vault
([Dotenv Armor](https://dotenvx.com/armor)) — no key file on your disk:

```bash
curl -sfS https://dotenvx.sh/armor | sh   # once per machine
dotenvx-armor login                       # grants this machine decryption
cd apps/api && bun install
bun run env:check        # every profile decrypts, keypairs distinct, no plaintext
bun run env:pull dev     # .env.local ← the dev profile
bun run dev              # run the control plane locally
```

Change a value with `bun run env:set <dev|staging|prod> KEY value` and commit the
ciphertext — the deploy renders it onto `/etc/platinum.env`, so nobody edits env
files over SSH. Full runbook: [docs/env-management.md](docs/env-management.md).
The internal development and promotion flow lives in
[docs/development-release-runbook.md](docs/development-release-runbook.md).

## Architecture

```
┌──────────────── control plane ────────────────┐
│  Caddy :443 → Bun :3000                       │
│   scheduler · warm pool · reconciler          │
│   billing · webhooks · snapshot signer        │
│   Postgres (orgs · sandboxes · audit · queue) │
└────┬──────────────────────────────────────────┘
     │ mTLS · nft allowlist
┌────▼────────────────────────── sandbox host ──┐
│  edge-proxy :80 ⟵ <port>-<sbx>.sbx.<dom>      │
│  host-agent (Go, root)                        │
│   ├ cloud-hypervisor per sandbox              │
│   ├ TAP on pt-br0 (10.42/16) · nft egress   │
│   ├ XFS reflink rootfs · S3 archive           │
│   └ vsock-rpc proxy :18048                    │
│                                               │
│  CH → AF_VSOCK :18047 → invm-agent (2.8 MB)   │
└───────────────────────────────────────────────┘
```

- **Guest plane:** `virtio-blk` rootfs + hot-attach volumes, `virtio-net` on `pt-br0`, `AF_VSOCK :18047` for control RPC.
- **Storage:** XFS reflinks → O(1) per-VM rootfs. Guest RAM is not deduplicated: it is mapped `shared=on` (required for snapshot/restore) and never marked mergeable, so the host's KSM merges none of it.
- **Scale:** per-host warm pools, per-region scheduler with two-layer cap (`PT_CPU_OVERCOMMIT=20` ticket ceiling + `PT_HOST_CPU_REFUSE_PCT=85` real-CPU failsafe — see Capacity above), S3-backed cross-host archive.

## Deploy

```bash
git clone https://github.com/kortix-ai/platinum /opt/platinum && cd /opt/platinum
sudo bash infra/01-bootstrap.sh && sudo reboot                          # Postgres + KVM + Bun + hardening
sudo bash infra/{02-verify,03-network,ch/install,migrate}.sh            # network + CH + schema
sudo cp infra/systemd/*.service /etc/systemd/system/ && sudo systemctl daemon-reload
sudo systemctl enable --now platinum-{network,control-plane,host-agent,edge-proxy}
```

Add a sandbox host from the dashboard (super-admin → **Cluster → + add host**):

```bash
TOK=htok_…   # mint from the dashboard, or POST /v1/admin/hosts/bootstrap-tokens
curl -fsSL -H "Authorization: Bearer $TOK" $API/install.sh \
  | sudo bash -s -- $TOK $API                                          # self-registers in ~5 s
```

Full guide + split-box topology + Caddy/TLS in [`DEPLOY.md`](DEPLOY.md).

## Security

Hypervisor boundary (KVM), per-org isolation on every endpoint (21/21 verified), HMAC preview URLs, Ed25519-signed snapshots, mTLS + nft allowlist on CP↔host RPC, AF_VSOCK-only in-VM agent. Threat model in [`SECURITY.md`](SECURITY.md). Reproducible methodology in [`verify/`](verify/) — every script we run ourselves.

## Repo

```
apps/api/          control plane            (33 files · 12.7 k TS)
apps/edge/         per-host reverse proxy   (1 file  · 0.7 k TS)
apps/web/          frontend — landing/dashboard/admin/docs (Next.js, on Vercel)
hosts/host-agent/  CH lifecycle · vsock-rpc proxy · archive · volumes · GPU (24 files · 7.9 k Go)
hosts/invm-agent/  in-VM RPC (exec · files · snapshot)                      (0.5 k Go)
packages/          sdk-ts · sdk-py · cli · mcp
infra/             bootstrap · network · CH install · systemd units
verify/            e2e + perf + security scripts (9.1 k bash, all reproducible)
docs/              quickstart · sandboxes · templates · networking · sdks · LIMITATIONS
```

Apache 2.0. Upstream attribution preserved for Cloud Hypervisor, virtiofsd, and the Linux microVM kernel.
