---
title: "File systems for AI agents compared (2026)"
sidebarTitle: All file systems
description: "Compare shared file systems and volumes for AI agents: Platinum, Archil, Flashdrive, Vercel Drives, Modal, Daytona, E2B and Tigris by writers, history, branches, S3 and price."
---

An agent file system keeps an agent's files after its sandbox ends, and lets other sandboxes or people reach them. Products differ on concurrent writers, version history, branching, and S3 access.

Choose by what happens when two agents write at once, and by how an agent undoes a mistake. A sandbox vendor's volume, a standalone agent drive, and an object store answer those questions differently.

## Compare public capabilities

Criteria: many writers means several sandboxes mount the same files read-write at once. History means earlier versions you can read or restore. Branch means a new writable copy from a saved state. S3 means an S3 API over the same files.

Public facts checked December 2026. Rows are alphabetical, not ranked. This comparison is published by Platinum, one of the products listed. "Not documented" means the linked pages do not establish the capability.

| Product | What it is | Many writers | History and restore | Branch | S3 API | Storage price |
|---|---|---|---|---|---|---|
| Archil | [Disks on an SSD cache in front of object storage](https://docs.archil.com/details/architecture.md) | [Up to 5,000 clients per disk](https://docs.archil.com/reference/limits) | [Checkpoints; no restore step](https://docs.archil.com/concepts/branches-and-checkpoints.md) | [From a checkpoint](https://docs.archil.com/concepts/branches-and-checkpoints.md) | [Yes, per disk](https://docs.archil.com/protocols/s3-api.md) | [$0.20/GiB-month active; $0.025/GB-month archive](https://archil.com/pricing) |
| Daytona Volumes | [FUSE mounts shared across Daytona sandboxes](https://www.daytona.io/docs/en/volumes/) | [Yes; last write wins](https://www.daytona.io/docs/en/volumes/) | [Not documented](https://www.daytona.io/docs/en/volumes/) | [Not documented](https://www.daytona.io/docs/en/volumes/) | [Not documented](https://www.daytona.io/docs/en/volumes/) | [No additional cost](https://www.daytona.io/docs/en/volumes/) |
| E2B Volumes | [Storage that outlives sandboxes; private beta](https://docs.e2b.dev/volumes) | [Not documented](https://docs.e2b.dev/volumes) | [No snapshots](https://docs.e2b.dev/faq/volumes-beta-limitations.md) | [No snapshots](https://docs.e2b.dev/faq/volumes-beta-limitations.md) | [Not documented](https://docs.e2b.dev/volumes) | [Not published](https://docs.e2b.dev/volumes) |
| Flashdrive | [Cloud drive for people and their agents](https://docs.flashdrive.space/getting-started/what-is-flashdrive) | [3 mounts on Personal; no plan cap on Team](https://flashdrive.com/pricing/) | [File revisions; full history on the roadmap](https://flashdrive.com/roadmap/) | [On the roadmap](https://flashdrive.com/roadmap/) | [Not documented](https://docs.flashdrive.space/getting-started/what-is-flashdrive) | [Plans from $0 (10 GB) to $50 per seat/month](https://flashdrive.com/pricing/) |
| Modal Volumes | [Distributed file system for Modal apps](https://modal.com/docs/guide/volumes) | [Yes; last write wins, explicit reload](https://modal.com/docs/guide/volumes) | [Not documented](https://modal.com/docs/guide/volumes) | [Not documented](https://modal.com/docs/guide/volumes) | [Not documented](https://modal.com/docs/guide/volumes) | [$0.09/GiB-month; 1 TiB/month free](https://modal.com/pricing) |
| Platinum Volumes | [A shared drive for agents; each volume is an S3 bucket](../volumes.md) | [10,000 live writers per Drive, locks across mounts](../volumes.md#share-a-volume-across-sandboxes) | [Every change is a version; tag and restore](../volumes-history.md) | [Fork from any kept version, no copy](../volumes-branches.md) | [Yes, every volume](../volumes-s3.md) | [$0.0599/GiB-month, compressed unique data](../billing.md#what-is-billed) |
| Tigris | [S3-compatible object storage](https://www.tigrisdata.com/docs/buckets/snapshots-and-forks/) | Object store, not a mount | [Bucket snapshots](https://www.tigrisdata.com/docs/buckets/snapshots-and-forks/) | [Bucket forks](https://www.tigrisdata.com/docs/buckets/snapshots-and-forks/) | [Yes](https://www.tigrisdata.com/docs/buckets/snapshots-and-forks/) | [$0.02/GB-month Standard](https://www.tigrisdata.com/pricing/) |
| Vercel Drives | [Persistent storage mounted in a Vercel Sandbox](https://vercel.com/docs/sandbox/concepts/drives) | [One read-write mount at a time](https://vercel.com/docs/sandbox/concepts/drives) | [Named read-only snapshots](https://vercel.com/docs/sandbox/concepts/drives) | [Fork a drive or snapshot](https://vercel.com/docs/sandbox/concepts/drives) | [Not documented](https://vercel.com/docs/sandbox/concepts/drives) | [Per GB-month plus reads and writes, by region](https://vercel.com/docs/drives/pricing) |

Prices are USD list rates and measure different things. Archil bills data in its fast tier. Platinum bills compressed unique data, history included. Modal and Tigris bill stored bytes. Read each linked price page before you estimate a workload.

## Separate concurrent writes from shared files

Several products let many sandboxes mount one volume, but they resolve collisions differently. Daytona and Modal document last-write-wins semantics. Modal asks each container to reload before it sees other containers' commits ([volumes](https://modal.com/docs/guide/volumes), checked December 2026). Vercel Drives allow one read-write mount and serve readers through read-only snapshots ([drives](https://vercel.com/docs/sandbox/concepts/drives), checked December 2026).

A Platinum Drive gives every mount close-to-open reads and shares `flock`, POSIX `fcntl` and OFD locks across sandboxes. A Platinum Disk gives each mount its own copy and moves changes as commits ([pick a type](../volumes.md#pick-a-type)). Archil offers an exclusive write lock per path with `archil checkout` ([sharing disks](https://docs.archil.com/concepts/sharing-disks.md), checked December 2026).

## Separate history from backups

A history you can restore is different from a sandbox snapshot. Platinum restores a volume to any kept version, and a tagged version stays until you remove the tag. Archil and Vercel take named point-in-time copies, and you branch from them to recover ([Archil checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints.md), [Vercel snapshots](https://vercel.com/docs/sandbox/concepts/drives), checked December 2026). Flashdrive lists full version history and branching on its roadmap ([roadmap](https://flashdrive.com/roadmap/), checked December 2026).

## When to pick each product

- **Choose Archil** when a bucket you own must stay in two-way sync with a mounted disk. It also mounts into many sandbox vendors. See the [Archil comparison](archil-alternative.md).
- **Choose Daytona Volumes** when your agents already run on Daytona and shared files with last-write-wins are enough. Daytona lists volumes at no additional cost ([volumes](https://www.daytona.io/docs/en/volumes/), checked December 2026).
- **Choose E2B Volumes** when your agents run on E2B and you have access to the private beta. Plan around its listed limits on locks and file watchers ([beta limitations](https://docs.e2b.dev/faq/volumes-beta-limitations.md), checked December 2026).
- **Choose Flashdrive** when people and agents share one drive through a web console, MCP and flat monthly plans. See the [Flashdrive comparison](flashdrive-alternative.md).
- **Choose Modal Volumes** when your agents run inside Modal apps and 1 TiB of free monthly storage covers your data ([pricing](https://modal.com/pricing), checked December 2026).
- **Choose Platinum Volumes** when agents need many live writers, restore and branches, and an S3 bucket over the same files.
- **Choose Tigris** when you want S3 object storage with bucket snapshots and forks, and you build the mount layer yourself ([snapshots and forks](https://www.tigrisdata.com/docs/buckets/snapshots-and-forks/), checked December 2026).
- **Choose Vercel Drives** when your agents run in Vercel Sandbox and one writer per drive fits the workflow ([drives](https://vercel.com/docs/sandbox/concepts/drives), checked December 2026).

## Related reading

- [Volumes](../volumes.md): create, mount and share volumes.
- [Agent sandbox providers compared](agent-sandboxes.md): compare the sandboxes these file systems mount into.
- [Shared volume sandboxes](/blog/shared-volume-agent-sandboxes): follow a production handoff between sandboxes.
