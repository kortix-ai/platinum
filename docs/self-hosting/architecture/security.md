---
icon: ShieldCheck
title: Security model
description: What Platinum trusts, where the isolation boundaries sit, and how credentials stay out of sandboxes.
---

Platinum treats code inside a sandbox as hostile. The hypervisor is the main boundary, and the host adds network, process and credential controls around it. The threat model is in `SECURITY.md` at the repository root.

## Know who is trusted

| Party | Trust |
|---|---|
| Host kernel and KVM | Trusted. You run the machine. |
| Control plane and host agent | Trusted. Root-equivalent. |
| Edge proxy | Trusted, with minimal privilege. |
| API callers | Untrusted. They act only inside their own organization. |
| Code inside a sandbox | Hostile. |

| Boundary | What must hold |
|---|---|
| Sandbox to host | Code in a sandbox cannot reach the host or another sandbox. |
| Organization to organization | One organization cannot see or change another's sandboxes, files, secrets or traffic. |
| Public to sandbox | A preview URL reaches only the port it was signed for. |

## Isolate with the hypervisor

- **One micro-VM per sandbox.** Each sandbox runs its own kernel in its own `cloud-hypervisor` process.
- **Seccomp.** Every launch and restore passes `--seccomp true`.
- **Unprivileged VMM.** The installer's fleet profile runs Cloud Hypervisor as the `platinum-vmm` user (`PT_CH_UID`), with every capability dropped (`PT_CH_PRIVDROP=1`).
- **One user per sandbox.** `PT_CH_UID_PER_VM=1` in `host.env` gives each launch its own uid. Then one escaped VMM cannot open another sandbox's files.
- **Resource limits.** Each sandbox runs in its own systemd scope under `pt-vms.slice`. The slice holds all sandboxes together under 90% of host memory.
- **No TCP control path.** The in-VM agent listens only on vsock port `18047`.

Network isolation is covered in [Networking](networking.md#keep-sandboxes-apart).

## Harden the host

The installer applies these. Keep them when you tune a host.

- **Kernel command line.** `nosmt` and `lockdown=integrity`, active after the installer's reboot.
- **Sysctls.** `/etc/sysctl.d/99-platinum-kspp.conf` sets `kernel.kptr_restrict=2`, `kernel.unprivileged_bpf_disabled=1` and `kernel.yama.ptrace_scope=2`.
- **No core dumps or swap for the host agent.** Its unit sets `LimitCORE=0` and `MemorySwapMax=0`.

The same sysctl file sets `kernel.unprivileged_userns_clone=1` and `vm.unprivileged_userfaultfd=1`. Memory restore under the unprivileged VMM needs them.

## Authenticate callers and hosts

| Credential | Power |
|---|---|
| API key (`pt_live_…`) | Its scopes, inside one organization. Stored only as a SHA-256 hash. |
| Session | The user's role in the active organization. |
| `ADMIN_TOKEN` | Super-admin across all organizations. |
| Install token (`htok_…`) | Downloads the host installer and registers one host. |
| Host API key | Only the routes on the host allowlist. A new route is closed to hosts until it is added. |

The control plane refuses to start when `ADMIN_TOKEN` is unset or a published placeholder. With `PT_PRODUCTION=1`, it and the edge proxy also refuse a development `EDGE_HMAC_SECRET`.

## Keep secrets out of the sandbox

An organization secret is never placed inside the sandbox, as a variable, a placeholder or a file.

- **In use.** The host's egress proxy adds the value to an allowed request header. It does this only on outbound HTTPS to an allowed hostname. The proxy ends TLS only for that destination.
- **Allowed hosts.** Hostnames are exact. Wildcards are refused.
- **At rest.** Values are encrypted with AES-256-GCM under the keyring `PT_SECRETS_ACTIVE_KID` and `PT_SECRETS_KEY_<KID>`.
- **To the host.** Each delivery is sealed to one host's key with X25519, HKDF-SHA256 and AES-256-GCM.
- **On the host.** Values stay in locked memory, out of core dumps.

## Sign what crosses a boundary

| Artifact | Signed with |
|---|---|
| Preview token | HMAC-SHA256, `EDGE_HMAC_SECRET` |
| Route hint to the edge proxy | HMAC-SHA256, `EDGE_HINT_SECRET` |
| Snapshot | Ed25519, `PT_SIG_PRIVATE_KEY` |

## Know the guarantees

- Nothing on the bridge or the internet can reach the in-VM agent.
- A host API key reaches only the host routes.
- Every host holds the database URL, the bucket keys and `EDGE_HMAC_SECRET`. Treat a compromised host as a compromised install.

See also: [Networking](networking.md) · [Components](components.md)
