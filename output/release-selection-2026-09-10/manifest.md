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

## Correction: the compiler was the wrong selection criterion

The first pass took only the Category C files whose absence broke `tsc`, on the
reasoning that the compiler would name the minimum set. CI disproved it: main's
TEST files came across in categories A and B while their SUBJECT files stayed at
staging, so main's tests ran against staging's sources. `sandboxes.naming` was
the first to say so, and thirteen more followed.

Tests encode behavioural requirements a type checker cannot see. The full
Category C set is now applied to `apps/api` -- 54 further files, three-way merged
against the merge-base, no conflicts.

`apps/web` and `packages/` were deliberately NOT included in that sweep. The
failures were all `api-int` and `api-unit`, and main's dashboard imports a whole
`WorkersTab` -- pulling it in to make tests pass is exactly the silent inclusion
the brief forbids. The customer dashboard therefore stays at staging's version,
and the Worker SDK/CLI surfaces stay out. What that forgoes is any non-Workers
dashboard improvement main has made; the admin panel is unaffected, since
`admin-app.tsx` was merged separately and carries the billing-mode UI.

## Three concrete import blockers, and how each was separated

- `api/hosts.ts` imported `peerGroupsForHost` from the celld peering work. The
  field is documented as "empty for every host that runs no cell sandboxes", and
  no host here can run one, so it is `[]`. The FIELD is still always present:
  the wire contract is that an absent peer list means "authorise nothing", and
  sending `[]` keeps the agent's single fail-closed reading.
- `backends.ts` registered `cellBackend`, a real 146-line implementation. The
  registration is removed; BACKENDS is a registry with one fewer entry rather
  than one that can never be dispatched.
- `api/sandboxes.ts` imported three guards from `cellStorage.ts`. That module is
  161 lines of REFUSALS -- storage env keys a caller may not set, a template
  allowlist -- with no runtime, backend, peering or supervisor in it. Excluding
  it would have meant weakening those guards or duplicating them, so it is
  included as-is, which also keeps the file and its importers byte-identical to
  main. `TEMPLATE_RECOVERABLE_RUNTIMES` was moved to `runtimes.ts` in an earlier
  commit to avoid this import and has been moved back for the same reason.

Note what did NOT need excising: the `worker` field on sandbox create is gated on
`storageIsHostManaged(runtime)`, a capability predicate rather than a runtime
name, so with no isolate runner present every path through it already refuses.

## Coverage removed with the runtime, stated rather than absorbed

29 unit and 16 integration cases asserted on the cell runtime, its backend, its
gates or its log sources. They are inapplicable rather than weakened -- each
tested a key that is not in the map -- and each file records what left and that
it is recoverable verbatim from the removing commit and from main.

Two of those failures were the tests doing their job rather than needing to be
trimmed, and both pointed at the source:

- `sandboxLogs.ts` still declared `cell` log sources. Its own invariant -- every
  runtime in the log table must be a registered runtime -- caught it. The API
  would have offered log files no sandbox in this build can produce.
- `destruction.ts` still inventoried a destroy site in `backends/cell.ts`. The
  register pins a file and a site COUNT, so an entry naming an absent file fails
  the guard. Removed.

## Regression check against main, not against intuition

The full isolated suite, on databases built from each branch's own migrations:

| | pass | fail |
|---|---|---|
| candidate | 5550 | 12 |
| main | 5674 | 12 |

Diffed by test name: **no failure occurs on the candidate that does not also
occur on main**. Main has one the candidate does not. The residual failures are
pre-existing local-environment artifacts -- main's CI is green on the same
commits -- and none is attributable to this assembly.

## Two places the exclusion could not be made total, stated plainly

**The host agent keeps inert cell storage plumbing.** `cell_s3_gateway.go` and
`cell_s3_forward.go` are called from `main.go` and `capabilities.go`, and main's
version of `main.go` carries 142 added lines of which only 40 are cell-related --
so removing the plumbing costs either 102 lines of unrelated host-agent work or a
hand rewrite of Go call sites. Every entry point is behind
`cellRuntimeManagesStorage(p.Runtime)`, and no sandbox in this build can have
that runtime, so the code cannot execute. The live/manual tests
(`cell_s3_live_test.go`, `cell_peering_live_test.go`) are left out. The host agent
builds and vets clean for linux/amd64.

**`cellStorage.ts` ships, but its tests do not.** The module is validation policy
-- storage env keys a caller may not set, a template allowlist -- and its three
consumers in `api/sandboxes.ts` are each gated on `storageIsHostManaged`, which
is false for every runtime here. That makes the guards inert, and it also makes
their tests unable to exercise them, so `cellStorage.test.ts` and
`sandboxes.worker.int.test.ts` are removed with the same note as the other cell
suites. Both come back with the runtime.
