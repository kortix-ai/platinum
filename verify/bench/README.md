# Platinum bench: volumes and node share on Development

A runner that executes the volume and node-share harnesses against
Development. It reads each harness's `RESULT {...}` line, checks the result
against gates, and keeps the history in a Platinum volume, so the history
survives CI guests. The runner does not change the harnesses. They stay in
`verify/good-volumes/e2e/fanout/` and `verify/good-volumes/e2e/swarm/`, with
their own CLI and environment variables.

| File | Role |
|---|---|
| `run.ts` | Runs suites in order, normalizes records, sweeps leftovers, stores records |
| `suites.ts` | Each suite's harness, parameters per profile, time limit, and metric shape |
| `gates.ts` | **Every gate and threshold**, in one place |
| `baselines.json` | Stored baselines for the baseline gates, keyed by suite and params |
| `report.ts` | One self-contained HTML trend report |
| `compare.ts` | Compares two runs metric by metric and flags regressions |
| `cleanup.ts` | The leftover sweep that runs after every suite |
| `bench.test.ts` | Unit tests (`bun test verify/bench`) |

## Suites and gates

Thresholds come from `docs/internal/volume-node-share-plan.md`, section *Gate
results on Development*. Every suite also gets three runner gates:
`result_parsed` (the harness printed a RESULT), `no_fatal`, and `cleanup` (the
sweep could delete everything that was left over).

| Suite | What it measures | Gates | quick / nightly |
|---|---|---|---|
| `node-share` | Same-node visibility (P1d). Children ping in pairs over a `share:"node"` volume; also flock, rename, and content checks | one-way p99 **< 20 ms**; 0 RTT timeouts; flock exact; 0 content mismatches; all N children `node`; harness ok | `PAIRS=1 N=4 R=100` / `PAIRS=1 N=8 R=300` |
| `node-share-xnode` | Cross-node visibility (P2). A writer and a reader on each of two hosts; convergence; contested writes | same-node p99 **< 20 ms**; cross-node p50 **< 1.5 s** (`GATE=p3`: p50 **< 50 ms**, p99 **< 200 ms**); converged; 0 lost; 0 duplicated; 0 bad contested; 0 reader misses | `R=60` / `R=150 CONTESTED=20` |
| `swarm-city` | Load. N sandboxes on one node-share volume build a city (the recreation of Archil's 704-sandbox demo) | launch accepted **== N**; built **== N**; every building visible; 0 missing; 0 invalid; every attachment `node`; `built.all_ms` **≤ 1.5× baseline** | `N=20 ATTACH=hot` / `N=704 CONC=96 ATTACH=hot` |
| `node-share-life` | Pause → resume while a writer holds a file open on the share | 0 failures (alive, flowing, no D state, still `node`); gapless log | `CYCLES=20` / `CYCLES=100` |
| `node-share-restore` | `/snapshot` → `/restore`, which cold-boots the disk | 0 failures (the share comes back `node`, a new writer flows) | `CYCLES=10` / `CYCLES=50` |
| `node-share-chaos` | Host-agent restart and a forced drain while a writer runs. **Needs ssh** (`SSH_KEY`), so it runs manually only and never in CI | harness ok | — |
| `parent-children` | Private-disk fan-out: children write results, read tasks, and survive a parent restart and the parent's deletion | every harness check holds; `wave1_s` ≤ 1.5× baseline | `N1=24 N2=6 X=12 MIN_SHARED=12` / harness defaults (96/20/40) |
| `depot-bars` | Session-workspace bars: turn-end save, restore, first touch, forked sessions | save edit3 p50 and restore boot p50 ≤ 1.5× baseline | `FILES=12000` / `FILES=72000` |
| `depot-dedup` | `depot-indep.ts`, then `depot-chunks.ts` over its volumes; the runner deletes the volumes afterwards | a dedup ratio ≥ 1 at 4 KiB, 64 KiB, and 1 MiB | `S=2 FILES=3000` / `S=3 FILES=10000` |
| `cold-attach` | Cold-node attach (P4): hot-attach on the warm host, on a cold host, and on the same host again | attach **< 3 s** in every case; cold full read ≤ 1.5× baseline | `FILES=12000` / `FILES=72000` |

`ci` selects every suite except `node-share-chaos`. `all` selects every suite.

**Baseline gates** compare against `baselines.json[suite][params]`, where the
params are, for example, `N=704,ATTACH=hot` for swarm-city. When `baselines.json` has no
value for those params, the gate uses the median of the last 5 passing runs
with the same params from the stored history, once there are at least 3. The
limit is `max(1.5 × baseline, baseline + slack)`; the per-metric slack
(`BASELINE_SLACK`, 5 s for `built.all_ms`) keeps a seconds-long run from
failing on a second of noise. Until there are 3 such runs, the gate is
*advisory*: it records the value and passes. To store a baseline,
re-run on a known-good build with `--set-baseline` and commit the change to
`baselines.json`.

## Run locally

Use Development only (`--env dev`); the runner refuses any other lane. Read the
token into an environment variable and never print it:

```sh
cd /path/to/platinum
export PT_TOKEN="$(grep '^ADMIN_TOKEN=' apps/api/.env.local | head -1 | cut -d= -f2- | sed 's/^"//;s/"$//')"

bun verify/bench/run.ts --suite swarm-city --env dev --set swarm-city.N=20
bun verify/bench/run.ts --suite node-share --set node-share.N=2 --set node-share.R=50
bun verify/bench/run.ts --suite ci                       # every CI-safe suite, quick profile
bun verify/bench/run.ts --suite ci --profile nightly     # the plan doc parameters
SSH_KEY=~/.ssh/platinum-dev-scaleway-ed25519 bun verify/bench/run.ts --suite node-share-chaos
bun verify/bench/run.ts --suite all --dry-run            # list what would run
```

Options:

- `--set <suite>.<KEY>=<value>` overrides one harness parameter. For a key the
  profile already sets, an environment variable of the same name also works
  (`N=50 bun verify/bench/run.ts --suite swarm-city`). Other environment
  variables reach the harness unchanged (for example `TEMPLATE`), except `KEEP`:
  the runner removes it, so a harness always cleans up.
- `--timeout-min <n>` replaces each suite's own time limit.
- `--budget-min <n>` caps the total time of the run.
- `--no-volume` writes local results only.

Exit status: 0 when every gate passed, 1 when a gate failed or a suite was
skipped for budget, 2 when every gate passed but a record could not be stored in
the volume.

`apps/api/.env.local` holds Development's `ADMIN_TOKEN`. `node-share-xnode`,
`cold-attach`, and `node-share-chaos` need it, because they call
`/internal/admin/*` or migrate sandboxes. The other suites also work with an
org API key (`pt_live_…`).

## Cleanup

Each harness deletes what it created in its own `finally` block. After every
suite, the runner also sweeps:

- the sandboxes and volumes named after the harness's run id, including a
  create the API accepted after the harness gave up on it;
- volumes the harness left on purpose (`depot-indep.ts`).

When a harness dies before printing a RESULT, or the runner kills it on timeout,
the sweep matches the harness's name prefix with a run id whose embedded
timestamp falls inside the suite's window. It sweeps again 20 s later. The sweep
never touches other people's runs.

Development is shared. Suites run one at a time. The quick profile is small,
and the 704-sandbox swarm runs only on the schedule, or on dispatch when asked
for.

## Where results live

Each run writes in two places:

- **Locally**, under `verify/bench/results/` (git-ignored):
  `<suite>/<run>.json`, the history in `<suite>/history.jsonl`, and artifacts
  in `<suite>/<run>/`. Artifacts are `harness.log`, `result.json` (the raw
  RESULT), and `city.html` (the swarm render).
- **In the Platinum volume** `$BENCH_VOLUME` on Development (default
  `platinum-bench`; set `BENCH_VOLUME=off` to skip). The runner creates the
  volume when it is missing and writes only through the public files API:
  - `runs/<suite>/<YYYY-MM-DD>/<run>.json` holds the record;
  - `runs/<suite>/<YYYY-MM-DD>/<run>/<artifact>` holds the artifacts;
  - `index/<suite>.jsonl` gets one line per record, appended with `If-Match`;
  - `report/index.html` holds the latest trend report.

The record shape:

```json
{ "suite": "swarm-city", "run": "city-mve1ch71", "at": "2026-10-18T16:24:10.748Z",
  "git_sha": "cde4c9712bd5…", "env": "dev", "params": { "profile": "quick", "N": "20", "CONC": "20", "ATTACH": "hot" },
  "metrics": { "launch.ms": 4113, "launch.accepted": 20, "launch.create_to_attached_ms.p50": 2053,
               "built.all_ms": 6467, "share.node": 21, "share.attachments": 21, "…": 0 },
  "gates": { "launch_accepted": { "value": 20, "limit": 20, "op": "==", "pass": true },
             "attachments_node": { "value": 21, "limit": 21, "op": "==", "pass": true },
             "built_all_ms": { "value": 6467, "limit": null, "op": "<=", "pass": true, "advisory": true,
                               "note": "no baseline yet for these params" } },
  "ok": true, "artifacts": ["/runs/swarm-city/2026-10-18/city-mve1ch71/harness.log", "…/result.json", "…/city.html"],
  "duration_s": 20, "exit_code": 0, "fatal": null, "cleanup": { "sandboxes": 0, "volumes": 0, "errors": [] } }
```

## Report and compare

```sh
bun verify/bench/report.ts                    # from the volume (when a token is set), writes verify/bench/results/report.html
bun verify/bench/report.ts --source local     # from verify/bench/results
bun verify/bench/report.ts --upload           # also writes report/index.html in the volume
bun verify/bench/compare.ts city-mve0tyc5 city-mve0yt4m          # exit 1 on a regression
bun verify/bench/compare.ts swarm-city:city-a swarm-city:city-b --threshold 15
```

The report shows each suite's last-run pass/fail and gates, a pass/fail strip
of every run, and a time series for each numeric gate (its limit drawn as a
dashed line) and for each metric in the suite's `charts` list. It also embeds
the latest swarm-city render.

`compare.ts` flags a regression in two cases: a gate that passed in A and fails
in B, or a gated metric that moved more than `--threshold` percent (default 10)
in the wrong direction.

To read the stored copy of the report without the runner, fetch it from the
volume. Keep the token in the environment:

```sh
curl -s -H "Authorization: Bearer $PT_TOKEN" \
  "https://api-dev.platinum.dev/v1/volumes/platinum-bench/files/content?path=/report/index.html" > report.html
```

## Continuous runs (`.github/workflows/bench-dev.yml`)

- **Schedule**: every night at 04:30 UTC. `nightly.yml` runs at 03:00. The
  scheduled run executes `--suite ci --profile nightly`, which includes
  swarm-city at N=704, under a 215-minute budget.
- **Dispatch**: inputs `suites` (default `ci`), `profile` (default `quick`,
  where swarm-city runs at N=20), and `swarm_n`:
  `node infra/ci/dispatch.mjs --workflow bench-dev.yml --ref main --input suites=swarm-city --input swarm_n=100 --wait`
  (with `PLATINUM_CI_TOKEN` in the environment).
- The job uses `environment: Development` and runs on a guest of at most
  2 CPUs / 4 GiB (`infra/ci/runs.ts` `runSize`). Only one bench runs at a time
  (`concurrency: bench-dev`).
- Scheduled runs receive the Development environment because the controller
  gives it to a scheduled workflow whose job names it (`scheduleEnvironment`;
  see `infra/ci/README.md`, *Scheduled runs*).

### Operator TODO: provision `PT_BENCH_TOKEN`

Until this secret exists, the workflow does nothing: it posts a warning and
stays green. These steps are for an operator; an agent does not do them. Never
put the value in a command argument, a log, or a PR.

The secret must be **Development's `ADMIN_TOKEN`**. `/internal/admin/*`
admits only the admin role, and an org API key (`pt_live_…`) is always role
`org` (`apps/api/src/auth.ts`). With an org key, every suite except
`node-share-xnode` and `cold-attach` passes.

1. Add the GitHub Environment secret. The value goes from dotenvx to `gh`
   through stdin:
   ```sh
   cd apps/api
   bunx dotenvx get ADMIN_TOKEN -f .env.dev | gh secret set PT_BENCH_TOKEN --env Development --repo kortix-ai/platinum
   ```
2. Mirror it into the Platinum CI controller, which injects
   `<Environment>.secrets.env` into runs. Use stdin again, keep the file mode
   0600, and use JSON-quoted dotenv:
   ```sh
   bunx dotenvx get ADMIN_TOKEN -f .env.dev | ssh root@163.172.177.145 \
     'umask 077; f=/etc/platinum/ci/Development.secrets.env; v=$(cat); grep -v "^PT_BENCH_TOKEN=" "$f" > "$f.new" || true;
      printf "PT_BENCH_TOKEN=%s\n" "$(printf %s "$v" | python3 -c "import json,sys; print(json.dumps(sys.stdin.read()))")" >> "$f.new";
      chown platinum "$f.new"; chmod 600 "$f.new"; mv "$f.new" "$f"'
   ```
3. After this PR merges, redeploy the controller so that scheduled runs get the
   Development environment: `bash infra/ci/deploy-controller.sh root@163.172.177.145`.
4. If `PT_ADMIN_IP_ALLOWLIST` is set on Development, allow the CI guests'
   egress address, or `/internal/admin/*` answers 403.
5. Prove it works: dispatch `--input suites=swarm-city`, then check that
   `index/swarm-city.jsonl` in the `platinum-bench` volume gained a line.

## Adding a suite

1. Add an entry to `SUITES` in `suites.ts`: the harness, the params per profile,
   the run-id `prefix` the harness uses for its names, a time limit, and a
   `shape` that drops non-metric noise.
2. Add its gates to `GATES` in `gates.ts`. Put plan numbers in `LIMITS`, and
   use `vsBaseline` for regression-only metrics.
3. Run it with `--suite <name>`, then `bun test verify/bench`.
