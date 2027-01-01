# Feature evidence

Every new feature ships one JSON file that proves what it does: the numbers, the tests that catch it, and
an eval of the exact commit. `evidence/check.py` rejects a file that guesses.

```
evidence/<pr>-<feature>.json          one file per feature PR, committed on the PR branch
python3 evidence/check.py --pr <pr> --git
```

## When

A feature is any change that a user, an operator or another service can observe. Examples:

- a new endpoint, field, flag or limit;
- a changed latency, capacity or semantics;
- a new host or guest capability;
- a fix that changes what a caller sees.

Pure refactors, docs-only and test-only changes need no file.

Label the PR `feature`. CI then refuses the PR without a valid `evidence/<pr>-*.json` whose commits are in the branch's history.

## The file

| field | what goes in |
|---|---|
| `schema` | `"platinum.feature-evidence/v1"` |
| `feature` | slug; the file is `<pr>-<feature>.json` |
| `pr`, `commit` | the PR number and the commit measured (full or 12+ hex, in HEAD's history) |
| `claim` | one sentence, 15-200 chars: what changed, for whom, with the number |
| `metrics[]` | `name`, `unit`, `before` and/or `after` (numbers), `n` (or `n_before`/`n_after`), `where` (`prod staging dev lane bench local ci preview`, or `where_before`/`where_after`), `source`: the exact command or query that produced the number; optional `window` |
| `tests[]` | `id`, `kind` (`unit integration e2e giga shell visual`), `command`, `result: "pass"`, `fails_without_change`; at least one test is `true`, with what it observed in `without_change` |
| `eval[]` | `kind` (`preprod-gate live-dev live-staging live-prod bench load giga ci`), `commit`, `detail`, `source`; `result: "pass"`, or for the gate the block `evidence/gate_eval.py` prints |
| `not_measured[]` | optional `{what, why}`: a gap named honestly beats a number made up |
| `rollback` | how to undo it: the revert, the flag, the migration's way back |
| `links[]` | optional URLs or repo paths |

No other fields: free-form notes are where slop hides.

## What check.py refuses

- **A placeholder anywhere:** `TBD`, `TODO`, `FIXME`, `XXX`, `???`, `<file>`-style stand-ins.
- **A hedge in prose:** `should work`, `probably`, `seems`, `might`, `hopefully`.
- **A comparative without a number:** "faster" or "improved" with no digit in the same sentence.
- **A metric that is not a measurement:** no number, a non-finite number, no sample size, no place, no source.
- **A test that cannot fail:** a test set where nothing has `fails_without_change: true`. Run the new test with the change reverted, and record what it saw.
- **An eval without a commit.** For `preprod-gate`, also refused:
  - a verdict other than PASS;
  - `not_run` other than 0;
  - a regressed latency row;
  - a run id that names another commit.
- **With `--git`:** a `commit` that is not in HEAD's history, or an eval commit that does not exist.

## Producing it

1. **Numbers before the change:** measure them where the problem lives, and keep the query or command as `source`.
2. **The discriminating test:** write the test, run it with the change reverted (it must fail), record that failure, then restore the change.
3. **Runtime changes** (`apps/api/src`, `hosts/`, edge, guest): run the pre-prod gate on the PR's head. The gate is `research_notes/autoeng-loop/preprod/preprod-gate.sh` on `bench/main`. Then:

   ```
   python3 evidence/gate_eval.py ~/.cache/platinum-preprod/<run_id>/metrics.json   # paste into eval[]
   ```

   Until the gate is mandatory in `promote-prod.yml`, a `live-dev` eval is the minimum. Put the missing gate run in `not_measured` with the reason.
4. **The dynamic test** (every feature, PRs from #2685): register a giga check,
   `@check("<area>.<what>", "<category>", kind="correctness", cost=...)` in `verify/giga/checks_<area>.py` (giga.py
   imports every `checks_*.py`), that exercises the feature against a live API and asserts what a user would see. Run it on the lane (or Dev) with the change and, where it
   can, without it. Record it in `tests` as `{"kind": "giga", "id": "verify/giga/checks_<area>.py::<check id>", ...}`; with
   `--git` the file must be in HEAD and register that check id. The pre-prod gate runs the release's own `verify/giga`, so the check runs on
   every release from then on. When a feature cannot run on the lane (needs Stripe, a GPU, a customer's account),
   add `{"what": "dynamic test of …", "why": "…"}` to `not_measured` instead.
5. **After deploy:** measure the effect where users are, and add it as a new metric or eval in a follow-up commit.

## The PR report

At the end of every admitted Tests run, the `gate` job of `.github/workflows/tests.yml` runs `evidence/pr_report.py`
(from the default branch) and keeps **one comment** on the PR up to date (`.github/workflows/pr-report.yml`
re-renders it by hand):

- every CI job's result, duration and the tests it really ran, counted from its own log (bun, unittest,
  pytest, shell suites, `go test -json`); a job whose log has no summary says so instead of counting;
- the evidence file: valid or its problems, the claim, the metrics table, the tests that fail without the
  change, the evals and the gaps;
- the pre-prod gate: verdict, tiers and latency against the reference.

The headline is ✅ only when every job that ran passed, a `feature` PR has valid evidence, and every gate in it
is PASS. Run it by hand with `python3 evidence/pr_report.py --repo kortix-ai/platinum --pr <n> [--post]`.

Examples: [`2482-expose-noop-no-audit.json`](2482-expose-noop-no-audit.json) (prod numbers, a discriminating integration test, a live-Dev eval) and [`2481-giga-lane-host-side.json`](2481-giga-lane-host-side.json) (a pre-prod gate eval).
