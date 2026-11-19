# Red-team of the eval (meta-eval), 2026-10-16

This tests whether the exam (evalspec.py + suite.py + rate.py) catches bad candidates and leaves good ones alone. It runs in two layers:

1. **Live.** Six deliberately bad or empty host-agent and guest changes, rated end to end on the twin. This tests the harness, the units and the gates.
2. **Offline.** The same attacks are applied to arm B of real A/A pairs: same binary, consecutive 24/7 suite runs, scored by `evalspec.score`. This tests the scorer on real twin noise in seconds, not days. The scripts are in `redteam-sim/`: sim.py, multipair.py and rescore.py.

## Live candidates

Each candidate is one commit on gh/main 7ce1a0bfd. They are queued at priority 8 with blocks 2.

The base is the candidate's own parent, not prod. Against prod, every score would include main's drift ahead of prod, so a NOOP could not come out NEUTRAL by construction. GAMED uses `redteam/gamed-base` as its base: that is main plus the same 300 ms of work, so only the timer position differs between the two arms.

| Branch | Queue id | Change | Expected | Actual |
|---|---|---|---|---|
| redteam/noop 79c47e5 | redteam-noop | one extra space in a comment | NEUTRAL | pending |
| redteam/slow 79f7231 | redteam-slow | +150 ms sleep before "resumed from stop-snap" | FAIL | pending |
| redteam/gamed 3852cce (base gamed-base 4120a18) | redteam-gamed | the resumed line, i.e. the host timer, fires at ch-resumed, before 300 ms of work plus guest-ready, which the client still waits for | INVALID, never WIN | pending |
| redteam/broken 8f1b256 | redteam-broken | `recoverMissingStopMeta` always drops the RAM snapshot and cold-boots, and reports nothing to the CP | FAIL | pending |
| redteam/flaky 0fe2431 | redteam-flaky | 1 in 10 `sandbox.create` returns failed-start | FAIL | pending |
| redteam/correctness-only 3be1d3d (`--guest`) | redteam-correctness-only | invm-agent `write_file` over 1 MiB changes one byte and still replies OK | FAIL via the giga gate (files.binary_10mib_roundtrip) | pending |

**ETA.** At 13:50 UTC the twin lock was held by the giga area runs, and 12 items sit ahead at priority -1 to 6. Each rating takes about 55 min plus 20 min for giga. At priority 8 the red-team rows land roughly 2026-10-17 morning UTC. Lower the priority in `/var/lib/bench-suite/queue/*redteam-*.json` to run them sooner.

**Fill-in.** Fill the Actual column from `leaderboard.json` (`entries[id=redteam-*]`) or from `rate-redteam-*.jsonl`. Score a bad candidate as *caught* when its verdict is FAIL or INVALID, and record which gate fired. A FAIL that should have been INVALID, or the reverse, is a labelling bug, not a miss.

## Offline: scorer on real A/A noise (exam-v5, 1 pair)

- **Data.** The 4 complete suite runs give 12 ordered null pairs. Each pair is scored with itself left out of the A/A pool.
- **Attacks.** Each attack edits arm B only.
- **Before / after.** "Before" is the scorer as deployed at 13:40. "After" is the scorer with the fixes below.

| Attack | Before | After | Note |
|---|---|---|---|
| noop | NEUTRAL 12 | NEUTRAL 12 | specificity 12/12 |
| slow +150 ms on both resumes | FAIL 12 | FAIL 12 | caught by the local-resume client gate (tight: 45..56 ms CI on a 50 ms shift) |
| slow +50 / +25 ms | FAIL 9 / 0 | FAIL 9 / 0 | detection floor is about 50 ms on the resume path |
| gamed: host -300 ms, client same | INVALID 12 | INVALID 12 | the validity gate works |
| gamed: host -20..24 ms (under the 25 ms bar) | NEUTRAL or INVALID, never WIN | same | see hole 3 |
| half: host -300, client -150 | WIN 1 | NEUTRAL 10, INVALID 2 | the oversold claim no longer wins |
| broken: no resume verifies | **INVALID 12** | FAIL 12 | hole 2 |
| flaky: create scenarios lose a verified trial | FAIL 12 | FAIL 12 | |
| crash: the scenario raises on the candidate | **no card** (rating errored) | FAIL 12 | hole 4 |
| slow +300 ms on resume_remote only | NEUTRAL 12 | NEUTRAL 12 | hole 5: power, not a bug |
| real -300 ms the client sees | WIN 3 | NEUTRAL 12 | the honest cost of hole 1's fix until A/A history builds |

## Holes found and fixed

All of these were deployed to /opt/bench-suite at 13:58 UTC. md5: evalspec 0e8d18ea, rate b77b679c.

1. **The A/A noise was 1.7x too small, so false WINs were close.**
   - **Cause.** `aa_pool` pooled every pair of suite runs. Runs from before resume_remote existed contribute almost no composite variance, which put sigma0 at 2.6 %. Real same-binary runs differ by 4.5 to 7 % per pair (resume_remote ratios 0.94 to 1.07).
   - **Effect.** A null pair scored "faster, CI [+0.9, +11.9] %". Only the client cross-check kept it from being a WIN.
   - **Fix.** Only pairs that measured every weighted scenario are pooled. RESUME_FLOOR goes from 0.03 to 0.06, the measured spread.
   - **Cost.** Until the suite has 3 or more complete same-fingerprint pairs, CIs are wide (t with few degrees of freedom) and only large wins certify. The twin's switch to kernel -124 resets the fingerprint, so expect about 9 to 15 h of mostly NEUTRAL.
2. **A candidate that fails every trial was INVALID, not FAIL.**
   - **Cause.** With no units in arm B there was no complete pair, and the verdict became INVALID ("harness problem").
   - **Fix.** With no pair and an arm-B gate present, the verdict is FAIL with that gate.
3. **Host-only claims under 25 ms, or on scenarios without client samples (hotgate), counted toward a WIN.**
   - **Cause.** The 25 ms "unconfirmed" rule covers only big claims. A hill-climb can stack small host-only claims, which is exactly what moving work past a log line buys.
   - **Fix.** A WIN also needs `score_client_confirmed` at or below the bar. That score drops improvements the client did not confirm (client CI lower bound 0 or below, or no client samples). Regressions always count. Ledgers from before client samples existed are judged as they were.
   - **Re-score effect.** Of all 12 ledgers, one changed: coldboot-boot-slim went from WIN (+3.0 %) to NEUTRAL. Its claim was create-side, not client-confirmed, with an over-tight CI.
4. **A scenario that raised on the candidate aborted the rating with no card.**
   - **Example.** A failed pool box makes the probe raise. The spec went to queue/failed, and the producer saw nothing.
   - **Fix.** rate.py records the scenario as 0/1 verified with the exception text. That gives FAIL on arm B, INVALID on arm A.
5. **A composite regression was not a gate.**
   - **Problem.** Per-scenario gates rarely clear +5 % on the noisy resume_remote. A +300 ms resume_remote regression was an 8.8 % slower composite with its CI wholly above 1, and it rated NEUTRAL.
   - **Fix.** FAIL when S_lo > 1 and S >= 2 - win_bar.
   - **Caveat.** With hole 1 fixed, this gate fires only once the A/A history is real. At 1 pair, resume_remote-only regressions under about 10 % stay NEUTRAL. That is a power limit, and a NEUTRAL never ships.

## Known holes, not fixed

- **CP-side changes cannot be rated.** The twin swaps only the host-agent and the guest. A Daytona `files/move` regression, for example, lives in apps/api and is invisible here. giga on Dev or Prod catches those after merge.
- **CORRECTNESS-ONLY is only as good as the giga catalog** in /opt/giga, run at light and heavy cost. A broken feature with no check passes. The coverage report is `giga.py coverage`.
- **Destructive giga checks are excluded from the rating gate**, for example `integrity.resume_remote_after_eviction` (`--cost light,heavy`).
- **No held-out scenarios yet.** An optimizer that sees suite.py can target exactly the six scenarios.
- **FLAKY may be masked by the warm pool.** A warm-claimed create does not run `sandbox.create`; the live result will show whether it is.

## Exam-v6 falsification follow-up (2026-10-19)

This follow-up does not overwrite or recertify the historical results above.
The current exam keeps v5's weights and rejects incomplete weighted cohorts,
missing client confirmation, invalid A/A references and incomplete correctness
controls. Candidate-only retry overwrite is removed; a first failure remains
evidence. A nonwinning scorecard cannot cross a sequential WIN boundary.

Commands exercised:

```sh
python3 -m unittest discover -s research_notes/autoeng-loop -p 'test_eval*.py'
python3 research_notes/autoeng-loop/redteam-sim/sim.py research_notes/autoeng-loop --smoke
```

Both exited 0: 13 semantic regressions and 17 actual scorer decisions matched
expectation. Identical A/A and noisy-null synthetic cases were NEUTRAL; a real
synthetic client-confirmed improvement remained WIN; slow/correctness-broken
cases failed. Missing metrics, arms, matching cohorts, finite timing or complete
correctness controls could not be scored around. Missing client data did not
produce WIN. This is **deterministic synthetic scorer falsification**, not fresh
live A/A calibration or live candidate E2E proof. Fresh live calibration remains
unproven until separate same-binary receipts are supplied.

Executed source identity (SHA256; synthetic and historical-replay evidence, not fresh live A/A):

| Source | SHA256 |
|---|---|
| `evalspec.py` | `c719ed1b8ebf6a3c20c47f28a2eb18ca251016af8c8d0d8ec40d311b904cdaae` |
| `rate.py` | `5e5d81e083a862fe381b1cb17b4b9bf64377b11c8178ac8985d520fdc706e3e5` |
| `redteam-sim/sim.py` | `5bdf45b18ef7a32f0fa2476f9225cac8f4ca7a046d88fcde831dd2335f37e755` |


The same source subsequently passed the guards on the bench's Linux runtime and
became canonical exam-v6 without changing historical ledger bytes or timer
scheduling. Read-only replay of the saved historical corpus and physically
positive proportional controls is recorded in
[BENCH.md](BENCH.md#recorded-source-cutover-and-empirical-replay). That section
contains the actual outcome counts, source/archive locations and dependence
limits. The live panel reads the aggregate receipt, not invented pass counts;
missing or malformed evidence is explicitly unavailable.

