# Platinum's north star: storage is the product, compute is disposable

Recorded 2026-11-04. These are the founder's decisions and the reasons for
them. Read this before designing anything in storage, volumes, scheduling,
hosts, PTXP or the agent sandbox.

## The bet

The founder's words:

> - It is abundantly clear that storage and volumes are the core important
>   piece of Platinum.
> - The right architectural bet is to separate compute from storage.
> - Compute becomes stateless and entirely disposable. Everything that makes up
>   the machine lives in the storage layer. The storage layer is a distributed,
>   versioned (copy-on-write) filesystem whose source of truth is object
>   storage.
> - Cracking one shared filesystem that infinite compute writes to at local
>   speed is needed for swarms of agents collaborating and working at scale.

In practice this means:

1. **The storage layer is the product.** A machine is a set of versioned
   volumes, for example the OS, home, work and caches. A host is only a CPU and
   a cache for those volumes.
2. **Object storage is the only truth.** The data on a host is a cache, so
   losing a host loses at most the writes not yet committed (the RPO). That
   bound must be stated, and it must hold even when the guest is writing hard.
   It doesn't yet:
   - Today the volume daemon alerts at 300 s unsaved, and slows writes only
     after 900 s or 4 GiB, behind a flag.
   - An acknowledged `fsync` does not survive losing the host.
   - Closing both gaps comes first (M0 in the research doc).
3. **Everything is versioned (copy-on-write).** Every state is an immutable
   version. A snapshot, fork or restore is a pointer operation, never a copy.
   The whole computer has one timeline.
4. **Compute is stateless and disposable.** Any machine can be killed,
   replaced, moved or multiplied at any time without anyone noticing, except
   for speed.
5. **Any compute, anywhere.** With the points above, the hardware or provider
   a machine runs on is a matter of speed and placement, never of correctness.
   A new server qualifies itself, joins as cache plus compute, and is useful.
   The things that still depend on hardware are handled explicitly:
   - **CPU features**, for memory snapshots: a portable CPU baseline.
   - **Disk and network speed**: hardware classes and placement.
   - **Distance to the data**: regional caches and fetching chunks from nearby
     hosts.
6. **The open problem we intend to crack: one shared filesystem that unlimited
   compute writes to at local speed.** Swarms of agents working on the same
   work need it. Today nobody has it.
   - Distributed POSIX filesystems trade away speed: every metadata operation
     goes through a coordinator.
   - Versioned single-writer volumes trade away sharing: they scale by fork and
     merge.
   - Our path starts from the single-writer volumes we already run fast. On
     2026-11-04 they measured local-disk class: `npm install` 9.6 s against
     12.6 s on local ext4, and a cold `git status` on Linux in 0.7–0.9 s.
     JuiceFS, at its best, was 3–40x slower.
   - Sharing is added in steps: one timeline for all of a machine's volumes,
     immutable shared layers for data that is mostly read, explicit merge rules
     for the few kinds of data many machines write, and fork → work → merge as a
     product feature.
   - Each step is measured against local disk on real small-file workloads
     (`npm install`, `git`, `cargo build`). The research and roadmap are in
     `research/stateful-scalable-compute.md` (PR #2659).

## Capability bar: at least everything a shared-filesystem product offers

Archil (https://archil.com/) is a reference point, not a dependency: the founder
decided on 2026-11-04 that Platinum builds all of this in its own design and
matches every capability below in full, at scale. The comparison is in
`research/archil-vs-platinum.md` (PR #2685).

- **Mount anywhere.** A volume mounts from any machine, not only our VMs:
  Linux, macOS, Kubernetes (CSI), other clouds' VMs and sandboxes. Windows is
  welcome too.
- **Thousands of machines on one volume.** At least 5,000 machines mount the
  same volume at once.
- **Several writers live.** Many machines write the same volume concurrently,
  with a stated consistency model (at least close-to-open), shared locks, and
  per-directory ownership leases (delegations) so a writer gets local speed.
- **Durable `fsync`.** An acknowledged `fsync` survives losing the machine and
  its host. Its median is milliseconds, with the copy in the same region before
  the acknowledgement.
- **Instant versions.** Snapshot and writable fork in constant time,
  independent of size, for one volume and for a whole computer. Unlike Archil,
  merge is included.
- **Open data.** A volume can be exported to, or mirrored as, plain files in
  the customer's own bucket, and reached through an S3 API.
- **Near-local speed.** Small-file workloads stay at local-disk class on every
  client, single-writer and shared.

## Elasticity: everywhere, both ways, always safe

This applies to every compute surface: PTXP machines, agent sandboxes and
anything built on them.

- **Hot resize, up and down.** CPU and RAM change on a running machine without
  a restart, in both directions, inside a range every machine boots with. A
  decrease never takes memory in use. For PTXP the mechanics are in
  `docs/internal/live-resize.md`.
- **Beyond one host.** When a host can't grow a machine further, the machine
  moves live, or restarts elsewhere from its versioned volumes, onto a host that
  can. Horizontal scale comes from forking the versioned computer, not from
  copying it.
- **Always safe.** No resize, move, heal, restart or host loss may lose
  committed data or brick a machine. Every operation is bounded in time, can be
  repeated safely, and is fenced. When it fails, the user is told in one line
  what is wrong and what fixes it. A user's terminal or computer is never
  trapped by a machine that does not answer.

## What follows for the work

- Prefer the design that makes durability and correctness independent of the
  host. Treat any state that lives only on a host as a defect to remove.
- Every new feature states:
  - which layer it lives in (the versioned storage layer or disposable
    compute);
  - its consistency guarantee;
  - its RPO;
  - what happens when its host disappears.
- Measure storage changes against local disk on small-file workloads.
  Regressions there are the user experience.

The incidents that shaped this:

- 2026-11-02: a Cloud Hypervisor process ran out of file descriptors.
- 2026-11-04: a storm of filesystem freezes under a burst of writes.

Both froze a machine whose data was safe in storage. The fixes made the
platform treat a stuck machine as replaceable: auto-heal, `ptxp restart`, and
bounded commits.
