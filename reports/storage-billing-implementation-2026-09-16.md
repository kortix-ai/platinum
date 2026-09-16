# Persistent storage billing implementation

Implemented on `codex/persistent-storage-billing`, based on `origin/main` at `5438beee`, in the isolated `platinum-storage-billing` worktree. The original checkout and its unrelated changes were preserved. Prepared for a pull request against `main`; no merge, deployment, production mutation, or real payment was performed.

## Billing contract

| Category | Quantity | Lifetime |
| --- | --- | --- |
| Local Volume storage | Provisioned GiB-hours | Includes detached volumes; ends when deletion begins |
| Shared Volume storage | Logical used GiB-hours by default; reserved basis configurable | Once per volume regardless of mounts; ends when deletion begins |
| Snapshot retention | Known retained GiB-hours | User-created/explicitly retained sandbox snapshots and ready volume snapshots, after the included window |
| Backup retention | Independently retained copy GiB-hours | After the included window, until deletion begins |

The default included retention window is 24 hours. Automatic recovery snapshots and the latest automatic sandbox backup remain included. Existing legacy sandbox snapshots require an explicit retain action; activation does not back-bill earlier time. New manual sandbox snapshots are explicitly retained. Snapshot and backup retention share one configurable rate, with separate usage categories.

These are reversible implementation defaults. No production tariff was selected. Rates default to zero and `flags.bill_persistent_storage` defaults to false. Billing also respects `billing.write_mode`, existing enforcement and organization allowlists. Existing CPU, RAM, root-disk, and request billing retain their separate controls.

Configuration keys:

- `flags.bill_persistent_storage`
- `billing.local_volume_gib_hour_micros`
- `billing.shared_volume_gib_hour_micros`
- `billing.snapshot_retention_gib_hour_micros`
- `billing.snapshot_retention_grace_hours`
- `billing.shared_volume_basis`
- `billing.shared_volume_measurement_max_age_seconds`

Rates are integer microdollars per GiB-hour. Local fixtures use $1/GiB-hour and zero grace solely to make all four deductions observable quickly; these are not recommended customer prices. [Competitor research and pricing contract](storage-billing-pricing-research-2026-09-16.md) records official sources and the missing infrastructure-cost inputs.

## Implementation

Migration `0101_persistent_storage_billing.sql` adds resource/configuration history, daily usage receipts, retained-backup inventory, and lifecycle triggers. Configuration epochs preserve historical prices and disabled periods; resource intervals preserve size changes and deletion boundaries. Exact integer byte-time numerators carry fractional microdollars within each resource/day. Receipts, wallet debit, ledger entry, and settlement watermark commit atomically. Concurrent and repeated settlement is fenced. Previously owed charges defer while collection is disabled rather than disappearing.

Storage receipts are independent of compute accumulators. Reconciliation checks tagged storage ledger debits against storage receipts, including orphan debits. Billing usage, spend limits, admin totals, metrics, and the dashboard consume the shared authoritative cost. Organization-owned volumes are not multiplied across sandboxes or members. Existing root-disk GiB-second conversion remains covered by behavioral tests.

The retained-backup API supports create/list/get/retry/download/delete at `/v1/retained-backups`. Creation conditionally copies a known successful backup into an independent object, verifies its identity/size, and preserves idempotency across retries. Pending/deleting records survive provider errors; a separate cleanup loop removes late-arriving copies without delaying billing. Organization and host-key authorization are enforced. Existing legacy snapshots can be retained with `POST /v1/sandboxes/:id/snapshots/:snapId/retain`.

`GET /v1/billing/pricing` supplies the snapshot confirmation. The dashboard shows Local Volume, Shared Volume, snapshot, and backup GiB-hours. Stopped sandboxes can inspect/delete retained snapshots; taking a new snapshot requires a running sandbox. Retained-backup management is API-only in this change.

## Validation

- **699 passing tests across 56 files, zero failures/skips**, run per-file against a fresh disposable PostgreSQL database. Includes lifecycle/configuration changes, rounding, disabled periods, credit enforcement, replay/concurrency, reconciliation, tenant isolation, reader compatibility, and retained-backup provider failures.
- Final pricing access rerun: **22/22 passed**.
- API and web TypeScript checks passed. React Doctor reported no introduced diagnostics (existing repository score 44/100). Migration lint and `git diff --check` passed.
- Fresh database applied the versioned migration lane and hand-written schema migrations; repeating the versioned migrator passed. The legacy authentication data-cutover script was deliberately excluded from empty-database setup.
- Isolated local API on port 3074, browser UI on port 3075, PostgreSQL on loopback, and a dedicated MinIO container on port 19074. No shared environment profile or production credentials were used.
- Real authenticated HTTP retention copied a 1 MiB object through MinIO. Download SHA-256 matched the source and replay returned the same retained resource.
- The live sampler produced nonzero usage and wallet deductions for all four categories. Wallet balance equalled ledger sum; accrued and debited storage amounts matched.
- Actual backup HTTP deletion plus controlled volume/sandbox lifecycle deletion stopped further billing. Repeated settlement was unchanged; both wallet and accrual reconciliation reported zero findings.
- Browser verified all four nonzero billing rows, the configured snapshot retention quote, retained markers, and management while stopped. Consent was cancelled; its temporary metadata fixture was removed.

Local evidence is under ignored `output/storage-billing-rig/`: `acceptance.json`, `deletion-acceptance.json`, `browser-proof.md`, and the billing/consent screenshots. Regression logs and summary are in `/tmp/pt-storage-billing-final-tests/`. The local UI remains available at http://localhost:3075/dashboard#billing with historical usage after fixture deletion. Generated local credentials remain ignored and must not be committed.

## Limits and release considerations

- This proves the control-plane accounting path with real PostgreSQL, HTTP, and object storage. Volume and snapshot sizes/lifecycles were controlled metadata fixtures. No real guest mount, filesystem I/O, host snapshot capture, or complete restore was exercised; the existing shared guest rig was not restarted or altered.
- JuiceFS used-byte observations cover at most 30 minutes forward by default; stale/unmeasured gaps are forgiven. Stable object-fuse sizes use authoritative mutation accounting. Dedicated stale-coverage telemetry is not included.
- Retained-backup server-side copying currently supports at most **5 GiB** and returns 413 above that. Multipart copy and direct sandbox restore from the retained copy are not implemented; authenticated artifact download is supported.
- Daily/monthly costs preserve settled charges. Sub-day charts prorate uniform receipts; nonuniform receipts are attributed to their final settlement instant rather than inventing charges inside disabled gaps.
- Before activation, choose rates from actual storage costs and confirm the default Shared basis/retention window. Deployment and enabling billing require the normal separate release decision; this work does not activate customer charges.
