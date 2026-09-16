# Persistent storage pricing research

Verified against official public sources on 2026-09-16. This is an internal implementation report, not a published pricing commitment.

| Resource | Daytona | E2B |
| --- | --- | --- |
| Sandbox root disk | $0.000108/GiB-hour, first 5 GiB free | 10 GiB Hobby / 20 GiB Pro included |
| Separate Local Volume | No separate equivalent tariff found | No separate equivalent tariff found |
| Shared / persistent volumes | Explicitly included at no additional cost; up to 100 volumes per organization | Private beta; no published tariff or explicit free promise found |
| Retained sandbox snapshots | Explicitly billed for storage, even after source sandbox deletion; detailed size basis and separate tariff not specified | Persistent snapshots supported; no separate published retention tariff found |
| Paused memory | Preserved memory unbilled; VM disk remains billed | Billing stops while paused; unlimited paused retention |
| Separate backup retention | No distinct public backup tariff found | No distinct public backup tariff found |

Sources:

- [Daytona pricing](https://www.daytona.io/pricing): public storage rate and first 5 GiB allowance; calculated per second. At 720 hours this is $0.07776/GiB, not a quoted monthly product rate.
- [Daytona billing](https://www.daytona.io/docs/billing): stopped/paused disk billing; unbilled preserved paused memory; retained snapshots continue storage billing after source deletion. Archived containers are unbilled. Do not infer that snapshot logical size, unique bytes, or a specific allowance is established here.
- [Daytona volumes](https://www.daytona.io/docs/en/volumes/): included at no additional cost, maximum 100/org; volume data excluded from storage quota. These are S3-compatible FUSE-backed persistent shared mounts.
- [E2B pricing](https://e2b.dev/pricing): included root disk capacities. Pro base fee is $150/month plus compute usage.
- [E2B billing](https://docs.e2b.dev/billing): paused retention unlimited and no billing while paused. This does not establish named-snapshot pricing.
- [E2B volumes](https://docs.e2b.dev/volumes): private beta. Reviewed overview, managing volumes, and beta limitations; no published storage tariff found.
- [E2B snapshots](https://docs.e2b.dev/sandbox/snapshots): persistent disk+memory snapshots; no separate retention tariff found.

## Recommended Platinum contract

- Local Volumes: provisioned GiB multiplied by retained seconds, including detached time, charged once per volume.
- Shared Volumes: authoritative logical used GiB multiplied by retained seconds, once per volume regardless of mount count. Never describe quota or reserved capacity as actual usage. If the chosen product basis is reserved capacity, label it explicitly and make it configurable.
- Extra snapshots/backups: known retained size multiplied by time beyond an included grace window; ordinary automatic recovery and latest running-sandbox backup stay included. The implemented explicit backup copy is independently retained and downloadable.
- Bundle cache copies, replicas, S3 GET/PUT and internal transfers into storage prices.
- Store source size and timestamps durably. Unknown size remains unpriced, never guessed. Preserve deletion inventory long enough for settlement and cleanup. Billing activation is forward-only.
- Configure rates and allowances independently; use nonzero local test prices to prove credit deduction. Competitor rates cannot establish Platinum margins without actual infrastructure cost data.

## Initial retained-backup API scope

The retained-backup API conditionally copies the latest known successful sandbox backup into an independent immutable destination, using source ETag preconditions and HEAD metadata/size verification. It offers authenticated list, lookup, retry, download, and deletion. Original automatic backup pointers remain unchanged. Pending and deleting states survive provider failures; tombstone reconciliation removes late-arriving copies.

Single-request CopyObject currently limits retained backups to 5 GiB. Larger backups receive an explicit 413 before retention begins. Multipart server-side copy and direct one-click sandbox restore from retained copies are future work; authenticated artifact download is available now.
