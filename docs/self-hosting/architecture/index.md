---
icon: LayoutGrid
title: Architecture overview
description: How the control plane, host agents, in-VM agents and edge proxies fit together.
---

Every sandbox is its own Cloud Hypervisor micro-VM on KVM. The control plane decides where each sandbox runs, and a host agent on each sandbox host carries it out.

## See what runs where

```mermaid
flowchart TB
  clients["Clients<br/>SDKs · CLI · console"]
  subgraph cp["Control plane"]
    api["API server"]
    pg[("Postgres")]
    api --- pg
  end
  subgraph host["Sandbox host × N"]
    agent["Host agent"]
    edge["Edge proxy"]
    vm1["Micro-VM<br/>in-VM agent"]
    vm2["Micro-VM<br/>in-VM agent"]
    agent --> vm1
    agent --> vm2
    edge -- "preview traffic" --> vm1
  end
  s3[("S3-compatible<br/>object storage")]
  clients -- "HTTPS" --> api
  agent -- "polls for work" --> api
  api -- "exec and files, :18048 TLS" --> agent
  edge -- "route lookups" --> pg
  agent -- "templates, snapshots, volumes" --> s3
```

| Component | Role |
|---|---|
| Control plane | Serves the API and keeps all state in Postgres. It never starts a micro-VM, so it needs no `/dev/kvm`. |
| Host agent | Runs on each sandbox host. Takes work from the control plane and starts one Cloud Hypervisor process per sandbox. |
| In-VM agent | Runs inside each micro-VM. Listens on vsock port `18047` only, never on TCP. |
| Edge proxy | Runs on each sandbox host. Sends a preview URL request to a port inside a sandbox. |
| Object storage | Any S3-compatible bucket. Lets templates, stopped sandboxes, backups and volumes move between hosts. |

Each component is covered in [Components](components.md).

## Know how work reaches a host

There is no message broker. The control plane stores each change to a sandbox as a command row in Postgres.

| Step | Timing |
|---|---|
| A host agent long-polls the control plane for commands. A new command releases the poll at once. | Immediate |
| A command handed out but not acknowledged is handed out again. | After 3 seconds |
| Each host reports its capacity and sandboxes. | Every 5 seconds |
| A host with no heartbeat is marked `lost`. | After 5 minutes |
| The reconciler repairs drift between Postgres and what the hosts report. | Every 10 seconds |

A missed wake-up only delays a command. The row stays, and the host finds it on its next poll.

## Know the guarantees

- Each sandbox runs its own kernel in its own Cloud Hypervisor process.
- The in-VM agent has no TCP listener. Exec and file calls cannot arrive over the network.
- A control-plane restart loses no queued work, because commands are rows in Postgres.
- Restarting the host agent does not stop running sandboxes.

See also: [Sandbox lifecycle](sandbox-lifecycle.md) · [Storage](storage.md) · [Security model](security.md)
