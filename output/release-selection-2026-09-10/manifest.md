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
