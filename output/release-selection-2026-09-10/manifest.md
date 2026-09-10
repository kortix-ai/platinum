# Selective release candidate — source manifest

Branch `codex/selective-release-allen`, based on `origin/staging` (c80d335f).
Target: a PR into `staging`. Not merged, not deployed.

## What the branch divergence actually is

`main` is 183 commits ahead of `staging`; `staging` is 7 commits ahead of `main`.
376 files differ. 77 are billing-ish, 98 are workers-ish, and the two sets do not
intersect at all — zero filename overlap, and the core billing modules import
nothing from the cell/worker tree.

Files were sorted by content, not by author:

| | | rule |
|---|---|---|
| A | 99 | new on main, no cell/worker content — taken from main wholesale |
| B | 53 | present on both, no cell/worker content — see below |
| C | 69 | contended: cell/worker content present — hunk-level selection |

## STAGING IS AHEAD OF MAIN ON PRODUCTION INCIDENT FIXES

The four staging-only functional commits are **absent from main**:

- `fa2c5f91` the self-heal and the CAS sweep were deadlocked (selfHeal.ts +147
  lines vs main, casGC.ts, memoryWatch.ts)
- `69838ee1` the self-heal stops standing down while the leak is still climbing
- `763a69b1` a refused reflink no longer strands a paused VM
- `3c50e96c` pricing listed one third under the reference rates

So "take main's version" is WRONG for any file those commits touched — it would
silently regress a production incident fix and overwrite release pricing. Those
14 files were three-way merged against the merge-base (2990c5dc) instead of
copied. Verified afterwards: no conflict markers, and every distinctive symbol
from the staging fixes (`PT_ALLOW_SWEEP_INTERRUPT`, `SWEEP_MEM_ABORT_FRACTION`,
`selfheal_exhausted`, `launchHandover`) survives with identical occurrence counts.

Category B was applied as: staging unchanged since the merge-base → copy main
(46 files); staging changed → three-way merge (7 files, 0 conflicts).

## Pricing is pinned to staging

`pricing.cpu_second_micros` 9, `ram_gib_second_micros` 3,
`storage_gb_hour_micros` 72, and the competitor reference block. Main carries
10 / 4 / 90. Staging's values are the release pricing and are preserved.

## Extracted from an excluded feature

`pricing.requests_micros` and its `REQUESTS_PRICE` key do not exist on staging —
they arrive with #817, a 139-file cell-runtime commit. Request metering cannot be
ported without them. Only those two config lines are taken; no cell runtime, no
worker registry, no supervisor. The key's description is reworded, since it
referenced a runtime this release does not ship.

## OPEN QUESTION FOR THE OWNER — the #891 revert

`main` has the request-meter graceful-shutdown flush (#891, plus its verification
#892). `staging` **reverted it** in `3059c0a0` — a bare revert, no PR, no stated
reason, committed on 2026-09-07, the same day as the production incident that
PR #927 addresses. The reverted code is a `flushRequestUsage()` call in
`gracefulShutdown`, between the drain and the pool close.

It is left OUT of this candidate. `server.ts` is Category C, so the hunk is an
explicit choice either way, and re-introducing billing work into a shutdown path
that was reverted during an incident window is not a call to make silently.
Include it only on the owner's word.

## Excluded by functionality

cell runtime and supervisor, Workers registry and deployment APIs, Workers
dashboard and admin surfaces, the Worker SDK and CLI surface, celld bindings and
peering. Selection is by what the code does, not who wrote it.

## Migration identity is preserved, including for the excluded feature

The candidate keeps main's migration ledger intact rather than renumbering
around the gaps. Two entries had no SQL file after the selection, and dropping
them from the journal would have been the easy fix and the wrong one: a
divergent ledger is what makes the eventual reunion with main a conflict rather
than a merge.

- `0068_schema_snapshot_resync` — no SQL by design; it carries the snapshot that
  repairs a chain that had stopped at 0050 while the journal ran to 0067.
- `0069_sandbox_worker` — one nullable column, `sandboxes.worker`. It belongs to
  the excluded feature and is included anyway. Schema ahead of code is the
  direction this repo requires (expand-only, migrate-before-deploy); a column
  nothing reads is inert, and a migration ledger with a hole in it is not.

`meta/0046_snapshot.json` is deleted, as main's 0068 did. It was a byte-identical
copy of 0045, giving two snapshots one parent, and drizzle-kit refuses to run at
all against that — so on the candidate the drift check could not run, which is
not the same as "there is no drift" and is exactly the confusion that let a
column reach production without its migration on 2026-09-03.

`schema.ts` comes from main for the same reason. Staging's predates the compact
representation entirely, and keeping it would have had `db:gen` propose dropping
`billing_request_watermarks`, the segment period columns, `settled_through`,
`settle_count` and `seg_writer_at`. Main's declares no cell or worker tables --
only that one column -- so this costs nothing beyond it.

Verified on a database built from the candidate's own migrations: the fence is
`tgenabled='A'`, both storage evidence columns exist, `sandboxes.worker` exists,
and `db:gen` reports no schema changes.

## The timer replacement is ported, not re-derived

All nine commits of the accumulators readiness work (merged to main as PR #950)
are cherry-picked with `-x`, so each carries its origin SHA. The candidate has
no `ACCUMULATORS_MIN_BOUNDARY_AGE_MS` left.

Re-run against the candidate rather than trusted from main: 13/13 writer fence,
2/2 migration chain, 3/3 sentinel, 10/10 cutover boundary, 65/65 segments, 9/9
finalize, 92/92 alert-cron, 34/34 config validation, 17/17 meter, 19/19 sampler.

One test did fail here that passed on main, which is the reason for re-running:
`billing.sampler.test.ts` asserted on `RUNTIMES.cell`, a runtime this release
removes. It was generalised to iterate the registry instead of naming one
runtime -- strictly better, since a test that names a runtime stops covering
anything the moment that entry moves -- with a guard against an empty registry
making it vacuous.
