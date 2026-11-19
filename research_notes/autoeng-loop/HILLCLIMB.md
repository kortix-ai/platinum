# Hill-climb interface (stub, for later)

Status: evals and load come first. No self-optimizing loop runs yet. This page only fixes the contract.

## Submit a candidate
```sh
git push gh <branch>                     # any ref the bench CP can build
sh research_notes/autoeng-loop/submit.sh <ref> --producer <name> [--base auto|prod|<ref>] [--guest] [--note TEXT] [KEY=VALUE ...]
```
- `--base auto` (default) rates the change alone, against its merge-base with gh/main.
- `--guest` also swaps pt-init and invm-agent in the twin template.
- The queue lives at `/var/lib/bench-suite/queue/*.json` on 78.232.61.137. It runs lowest `priority` first (default 5). `blocks` defaults to 2, i.e. one ABBA pair. Edit either value in the JSON.

## What comes back
`leaderboard.json` (served on :8080) has an `entries[]` card per id, and `rate-<id>.jsonl` holds the raw rows. Each card carries:
- `verdict`: WIN, NEUTRAL, FAIL or INVALID.
- `score`, `speedup_pct`, `ci_pct`, `score_client_confirmed`.
- `per_scenario`: ratio, CI, p50 and p90 per arm.
- `timing`: host vs client ms per scenario.
- `gates`: what failed, including giga correctness: checks that pass on base and fail on the candidate.
- `unconfirmed`, `noise`, `sequential`.

Phase timings and errors are in the rows; giga results in `giga-<id>-<arm>.jsonl`. Only a WIN replicated by its `-confirm` re-rating (status CONFIRMED) counts.

## Read-only rules for any optimizer
1. Never edit the exam:
   - `research_notes/autoeng-loop/{evalspec,suite,rate,twin,e10b_hotgate}.py`;
   - `verify/giga/**`;
   - `/opt/bench-suite` and `/opt/giga` on the CP.
2. Never change timing or log lines the suite parses ("resumed from stop-snap", "op=sandbox.start", `[perf]`) except to fix them in a reviewed PR.
3. A NEUTRAL, FAIL or INVALID never ships. A CONFIRMED WIN ships only through the normal route: PR → main → staging → prod, then a canary DiD on prod.

## Anti-gaming guards
- the validity gate: the host claims an improvement the client does not see → INVALID;
- client confirmation for a WIN;
- the giga correctness gate;
- the composite regression gate.

They are tested by the red team (REDTEAM-RESULTS.md). TODO: held-out scenarios, and a calibration ledger of predicted vs prod DiD.
