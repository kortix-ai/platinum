---
title: "Archil alternative for agent file systems"
sidebarTitle: vs Archil
description: "Compare Platinum Volumes and Archil for agent files: shared mounts, history and restore, branches, S3 access, bucket sync, regions and storage price."
---

Platinum Volumes is an Archil alternative for agents that need a shared drive with history. Every change to a volume is a version you can restore, and every volume is also an S3 bucket.

Pick Archil when your data already lives in your own bucket and must stay in sync with it. Archil also mounts into many third-party sandboxes.

This comparison is published by Platinum. Archil facts below were checked December 2026.

## Compare the storage model

| Requirement | Platinum Volumes | Archil |
|---|---|---|
| What you get | A [volume](../volumes.md): a Drive (one live file system) or a Disk (a private copy per mount, shared as commits) | A disk backed by an SSD cache in front of object storage ([architecture](https://docs.archil.com/details/architecture.md), checked December 2026) |
| Many writers | A Drive takes 10,000 live read/write mounts by default ([share a volume](../volumes.md#share-a-volume-across-sandboxes)) | Up to 5,000 connected clients per disk ([limits](https://docs.archil.com/reference/limits), checked December 2026) |
| Locks across mounts | `flock`, POSIX `fcntl` and OFD locks hold across every mount of a Drive | `archil checkout` takes an exclusive write lock on a path ([sharing disks](https://docs.archil.com/concepts/sharing-disks.md), checked December 2026) |
| Read consistency | Close-to-open: a later `open` on any sandbox sees a closed file's new contents | Strongly consistent between Archil clients; directory listings can be up to 5 minutes stale by default ([consistency](https://docs.archil.com/details/consistency), checked December 2026) |
| History | Every change is a version. Tag, read at a version, or [restore](../volumes-history.md#restore-a-version) | Named checkpoints of a disk ([branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints.md), checked December 2026) |
| Undo a change | `restore` adds a new version that matches an older one. A Drive can restore one path | No restore step; create a new branch from a checkpoint ([branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints.md), checked December 2026) |
| Branch | [`fork`](../volumes-branches.md) starts a new volume without copying data. Delete a branch like any volume | Writable branches from a checkpoint. Branches and checkpoints cannot be deleted yet ([branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints.md), checked December 2026) |
| Merge a branch back | Not supported. Copy the files you want | Not supported ([branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints.md), checked December 2026) |

Neither product merges branches. The difference is restore: Platinum rolls the same volume back, while Archil starts a new branch.

## Compare S3 access

Both products expose each volume or disk over an S3 API with path-style addresses.

| S3 feature | Platinum Volumes | Archil |
|---|---|---|
| Bucket per volume or disk | Yes. The bucket name is the volume name ([S3 API](../volumes-s3.md)) | Yes, with per-disk credentials ([S3 API](https://docs.archil.com/protocols/s3-api.md), checked December 2026) |
| Credentials limited to a prefix | Yes, with access mode, expiry, object size and content types ([limit credentials](../volumes-s3.md#limit-credentials-to-one-volume)) | Per-disk credentials; no account-wide keys ([S3 API](https://docs.archil.com/protocols/s3-api.md), checked December 2026) |
| Presigned URLs | Yes, up to 7 days | Not covered on the cited page |
| CORS and lifecycle rules | Yes ([S3 settings](../volumes-s3.md#set-cors-lifecycle-and-upload-rules)) | Lifecycle rules, bucket policies, ACLs and object versioning are not supported ([S3 API](https://docs.archil.com/protocols/s3-api.md), checked December 2026) |
| Object versions over S3 | Not supported. Read or restore older versions through [volume history](../volumes-history.md) | Not supported ([S3 API](https://docs.archil.com/protocols/s3-api.md), checked December 2026) |

## Compare bring-your-own-bucket

Archil and Platinum both connect an existing bucket, but they sync it differently.

| | Platinum Volumes | Archil |
|---|---|---|
| Stores | Amazon S3, R2, GCS, Tigris, any S3-compatible store ([providers](../volumes-buckets.md#pick-a-provider)) | Amazon S3, GCS, R2, Tigris, MinIO, Wasabi, Backblaze B2, DigitalOcean Spaces ([data sources](https://docs.archil.com/concepts/data-sources.md), checked December 2026) |
| Direction | Import and export runs you start. Deletes are never copied | Continuous sync in both directions ([data sources](https://docs.archil.com/concepts/data-sources.md), checked December 2026) |
| Branching on a connected bucket | Yes. The branch starts without the connection ([use a branch](../volumes-branches.md#use-a-branch)) | Enterprise only for disks on your own bucket ([branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints.md), checked December 2026) |

Archil requires its Developer plan or higher to connect your own bucket ([billing](https://docs.archil.com/administration/billing.md), checked December 2026).

## Compare price

Platinum bills $0.0599 per GiB-month for the compressed unique data a volume stores, history included ([billing](../billing.md#what-is-billed)). Data a branch shares with its original is billed once. Volume traffic is not billed as egress.

Archil lists $0.20 per GiB-month for active storage and $0.025 per GB-month for archive storage ([pricing](https://archil.com/pricing), checked December 2026). Active storage is the time-weighted average of data in its high-speed tier. Archil lists $0.07 per GB of data transfer out. Paid plans start at a $10 monthly minimum ([pricing](https://archil.com/pricing), checked December 2026).

The two meters measure different things. Estimate with your own hot-data share before you compare totals.

## Compare where it runs

Platinum volumes mount into Platinum sandboxes. Outside a sandbox, use the [files API](../volumes-files.md), the S3 API, or [`pt vol mount`](../volumes-mount.md) on Linux and macOS. Self-hosted Platinum runs volumes on your own S3-compatible store ([object storage](../self-hosting/object-storage.md)).

Archil names Daytona, E2B, Modal, Vercel Sandbox, Sprites, Cloudflare Containers and others as places to mount a disk ([homepage](https://archil.com/), checked December 2026). It runs in three AWS regions and one Google Cloud region ([regions](https://docs.archil.com/reference/regions.md), checked December 2026).

## When to pick Archil

Pick Archil when a bucket you own must stay the system of record with continuous two-way sync. Platinum copies bucket changes only when you start an import or export run.

Pick Archil when your agents run on another sandbox provider and need one disk across them. Its homepage lists mounts for many sandbox vendors ([homepage](https://archil.com/), checked December 2026).

Pick Archil when you need its compliance or deployment options today. It lists SOC 2 Type II and HIPAA, and BYOC for Enterprise customers ([homepage](https://archil.com/), [BYOC](https://docs.archil.com/reference/byoc.md), checked December 2026).

## When to pick Platinum Volumes

Pick Platinum when an agent must undo its own changes. Restore brings back any kept version, and a tagged version is kept until you remove the tag.

Pick Platinum when other systems need scoped S3 access to agent output. Limited credentials, presigned links, CORS and lifecycle rules cover browsers and jobs.

## Related reading

- [Volumes](../volumes.md): create, mount and share volumes.
- [Flashdrive alternative](flashdrive-alternative.md): compare a shared drive for people and agents.
- [File systems for AI agents](agent-file-systems.md): compare every option side by side.
