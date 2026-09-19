# Volumes: one feature, an operator-owned capacity ceiling, and an honest durability contract

Collapses Local and Shared Volumes into a single customer-facing **Volume**, puts the
maximum size under an admin's control, and adds a durability barrier that verifies
rather than asserts. Adds a storage-node subsystem whose first phase is proven on
hardware and whose second is not.

**This is not production-ready.** The gaps are listed below and in
`reports/IMPLEMENTATION-REPORT.md` §9. Nothing here changes the data plane.

## What a customer sees

A volume is created with a name and a capacity in GiB. The type picker is gone —
which engine serves a volume, which host it lands on, and whether it is pinned are
internal properties, surfaced as `kind`, `placement` and `capacity` rather than as
a choice. Every existing field, status code and error code is unchanged; all
additions are additive and no default was flipped.

## The capacity ceiling

`limits.volume_capacity_max_gib`, default **5**, is a persisted `app_config` row —
not a flag, not an env var, not a frontend constant. It is enforced server-side on
create and on growing a volume, for every driver, so an SDK or CLI request meets
the same ceiling the dashboard does, and it is re-asserted under the per-org lock
so a policy change landing mid-request cannot slip past. Lowering it never shrinks
an existing volume: enforcement applies only at create and resize-up. Changes go
through the existing audited config route and are recorded with `old`→`new`.

Units are GiB (2³⁰) throughout. The wire field stays `size_gb` for compatibility
and has always meant GiB; every new field spells its unit (`*_gib`, `*_bytes`).

## The durability contract

`durable: on-close` · `buffered: not-observable` · `replicated: **unavailable**`

`replicated` is a state, never `0` and never omitted. `POST /v1/volumes/:id/barriers`
returns a receipt naming what it covers, what it excludes, and what it does not
imply — including, verbatim, that *a database data directory on a shared volume is
not made crash-safe by this receipt*. The barrier reads no bytes back and says so
in `covers.verified_by`. Timeouts and unreachable hosts settle to `uncertain`,
never `failed`, never `settled`.

That honesty is load-bearing: **two hosts appending to one file lost 71 of 200
writes (35.5%) with 2 torn lines.** One file per writer lost nothing. Advisory
locks do not cross virtio-fs.

## Why the architecture is what it is

The original plan — Lix for sync and durability — was rejected on evidence. Its
replacement, a Platinum-built object tier on a dedicated node, was red-teamed,
blue-teamed and **also rejected** (`ADR-002`), because:

- a total loss of the storage node loses nothing today (metadata on managed
  Postgres, objects on S3, neither on any host);
- every acknowledged write is **already** synchronously S3-durable (`--writeback`
  off);
- compute caches are **already** bounded at 4 GiB.

That design would have downgraded an acknowledged write to *staged on one
non-replicated box* and created a point of permanent data loss that does not exist
today. Measured floor for the trade: 59 µs unsynced vs ~3.7 ms fsynced on the same
device — **765×**.

## Verified on hardware

Two hosts (`allen-metal`, `em-trusting-jang`), live JuiceFS **adopted, never
formatted**.

- 13/13 acceptance cases, including: volume survives sandbox deletion with an
  identical SHA-256; cross-host visibility ~2 s; pinned cross-host attach refused.
- Barrier settled over **3 live RW attachments across both hosts**.
- k6 ladder 1/4/16/32 VUs, **0% errors**, peak ~4,721 req/s at 16.
- A metadata restore **executed**: 5/5 tenant files byte-identical.
- Storage-node enrollment phase 1 complete on `midday-hot-storage`.

## Defects this found by being run

- **The plan-approval guard was blind**: it called every device unblocked,
  including the OS disk, because the facts it reads were missing from the
  installer's payload. Next step on that path is `mkfs`.
- **The generated install command could never have worked** — the token read
  rejected input without a trailing newline, which is what `printf '%s'` sends.
- A `137/200` lost-write scare that was the **test client timing out**, not storage.

## Known gaps

- No replica tier; single region, single bucket.
- **Storage-node phase 2 is not implemented**: the agent serves plain HTTP with no
  TLS in its code, while the installer advertises https and the CP requires it.
  Behind it: no agent-binary URL, no upstream object-store coordinates, and no
  per-node credential issuance.
- Horizontal scalability **unproven and therefore unclaimed**.
- Scaleway RDB PITR unverified; metadata RPO 6 h on dumps alone.
- The file browser cannot work without a running sandbox on shared volumes.
- Checkpoints/branches unavailable on this rig (`juicefs_snapshot_v=0`).

## Migrations

`0103_storage_nodes`, `0104_volume_product_kind`, `0105_volume_barriers` — all
expand-only, applied in that order. The 3-way `api_keys` machine-binding CHECK is
added `NOT VALID`, validated, then swapped, so the table is never unconstrained and
the scan never blocks writers. **Migrate before deploy.**

## Review notes

Start with `reports/IMPLEMENTATION-REPORT.md`, then `ADR-002-decision.md` for why
the obvious design was rejected, then `verify/unified-volumes-bench/evidence/`.
