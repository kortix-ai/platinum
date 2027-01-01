# Platinum CI lifecycle

The persistent controller polls GitHub and publishes `Platinum / <job>` commit
statuses. PR checks are optional and advisory: add `ready-for-test` to a
non-draft PR to run them. Pushes rerun checks while the label remains. Remove
the label or convert to draft to cancel queued/running checks and clean up the
guest. Remove and re-add the label to retry the same commit; allow one controller
poll between those actions (normally 30 seconds).

Unlabelled PRs allocate no sandbox. Missing or failed PR checks do not block
merging. The `main` ruleset still requires a PR and resolved review threads,
and protects branch history. The blocking suite must pass on a SHA before that
SHA deploys to any lane, once per exact SHA (see Test once per SHA).
Workflow YAML remains the execution source of truth, including the same label
gate for GitHub Actions. Changing unrelated labels does not restart checks.

## Controller and deployment dispatch

Install Bun on a small Linux controller host, configure the systemd environment
file described in `infra/systemd/platinum-ci.service`, then deploy with:

```sh
bash infra/ci/deploy-controller.sh <root-ssh-target>
```

`CI_CONFIG_DIR` contains JSON-quoted dotenv records. Keep secrets mode 0600 and
readable only by the `platinum` service user. Mirror each configured GitHub
Environment's variables and matching credentials into `<Environment>.vars.env`
and `<Environment>.secrets.env`; PR checks receive no lane secrets. Never place
Production credentials in the Development file. Each lane's file also needs
`VERCEL_TOKEN` for `deploy-web.yml`. `CI_BRANCHES` controls enabled
release lanes. Set `MAX_CONCURRENT` to at least 2 for promotions: one run waits
while its exact downstream deployment executes. A shared 8-GiB guest accommodates
the Go race suite; the reusable template's floor is 4 GiB. Standalone promotions
and read-only smoke use at most 2 CPUs / 4 GiB, leaving room for the deployment
guest while the promotion waits. Reserve simultaneous capacity for both.

For a migration, record the existing PR heads in `CI_DATA_DIR/state.json`
(`pulls` maps PR numbers to SHAs) before first admission. Those historical heads
wait for a new push; interrupted runs recorded in the ledger still recover on
restart. Edit this baseline only while the controller is stopped.

Put an HTTPS reverse proxy in front of the loopback listener. Set repository
variable `PLATINUM_CI_URL` and secret `PLATINUM_CI_TOKEN` to that endpoint and the
controller's dispatch credential. The controller also injects them into trusted
branch runs. Pass the token through the environment when dispatching:

```sh
node infra/ci/dispatch.mjs --workflow deploy-cp.yml --ref main --sha <full-sha> --wait
node infra/ci/dispatch.mjs --workflow promote-staging.yml --ref main --input sha=<full-sha> --wait
node infra/ci/dispatch.mjs --workflow promote-prod.yml --ref prod --input sha=<full-sha> --wait
```

Dispatch validates branch/environment alignment and typed workflow inputs.
Promotions wait for the returned run ID and exact SHA; failed, cancelled,
abandoned or mismatched runs cannot report a successful deployment. Receipts
persist in `CI_DATA_DIR/runs`, logs in `CI_DATA_DIR/logs`.

## Scheduled runs

The controller fires `on.schedule` crons on the first CI branch (`main`). A
scheduled workflow receives that lane's GitHub Environment (`Development.vars.env`
and `Development.secrets.env`) only when one of its jobs names that environment,
as GitHub gives environment secrets only to such jobs (`runs.ts`
`scheduleEnvironment`). `bench-dev.yml` (`environment: Development`) gets
`PT_BENCH_TOKEN` this way; `nightly.yml`, which names no environment, still runs
with only the global `vars.env` / `secrets.env`. A job that names another lane's
environment never receives it on `main`. `bench-dev.yml` runs on a guest of at
most 2 CPUs / 4 GiB (`runSize`): it only drives the Platinum API.

## Release tags publish packages

The controller polls the repository's tags. A new or moved tag runs only the
workflows whose `on.push` names tags (`release-sdks.yml`: `platinum-cli-v*`,
`platinum-sdk-v*`, `platinum-mcp-v*`, `platinum-mastra-v*`, `platinum-sdk-py-v*`), on the tagged
commit, with the `Release` environment: `Release.vars.env` and
`Release.secrets.env`. Put `NPM_TOKEN` (an npm granular token that can publish
`@platinum-dev/*`) there and nowhere else, so no branch, PR or deploy run ever
receives it. Statuses read `Platinum / Release SDKs @ <tag>`.

GitHub creates no push event when more than three tags are pushed at once;
polling has no such limit, so one push of every release tag publishes each
package. The first poll after the controller starts records the existing tags
without running anything. To retry a release, delete the tag, wait one poll,
and push it again; republishing a version already on the registry is a no-op.
PyPI publishing uses GitHub OIDC trusted publishing and cannot run here.

## One guest per run

Each PR/commit check run uses one fresh sandbox from `TEMPLATE_NAME`. Independent
checks run as executor lanes inside that guest (`CI_LANES`, default 2): every
service-backed job runs sequentially on lane 0, first, because each one's
injected setup removes every service container; the other jobs are spread over
all lanes longest first (lane 0 counts its service work as load, and takes a
check only when it is genuinely the least loaded), by the durations the controller measured on
earlier runs (`CI_DATA_DIR/job-seconds.json`, from act's own timestamps; equal
weights until measured). Each lane owns its HOME, action/tool caches and
artifact listener, preventing setup actions from replacing tools used by another
job. Matrix legs stay sequential within each lane. A push or dispatch whose
bundle deploys nothing (quality + secret-scan) uses lanes exactly like PR checks.
Coupled workflows and deployments retain act's dependency graph and sequential
executor. Size the
guest for the lanes: each lane is a full job (the Go race suite alone wants
several cores), so raise `CI_CPU` with `CI_LANES`. Individual test cases never allocate VMs. Build the shared template once with
`template.ts`; runs never build or save templates.

The Go correctness command streams newline-delimited JSON test events into its
log. Case starts and terminal outcomes remain observable before a package
finishes; package-buffered output alone cannot identify a stalled test.
This changes diagnostics only: package/job deadlines, every package and the race
detector remain in force. An interrupted command without a terminal result is
still incomplete evidence, never a pass.

The template is warm. Every executor HOME the controller uses (`/root` and
`/work/ci/lanes/0..15/home`) has the exact Go and Python builds that
`actions/setup-go` and `actions/setup-python` resolve in its act tool cache,
so those steps are cache hits. Go is one shared read-only GOROOT; Python is a
hard-linked copy per executor with its console-script shebangs rewritten,
because jobs pip-install into it. `$GOROOT/go.env` pins `GOMODCACHE` to
`/opt/ci-cache/go-mod` (a dependency's directory is part of its compile cache
key) and each HOME's `~/.cache/go-build` is a symlink to `/opt/ci-cache/go-build`,
warmed with the race and static standard library and module dependencies of
`hosts/*`. The template pins Go's cache trim so an old image keeps its cache.
Caches are content-keyed: an image warmed at an older commit is never wrong,
only less warm. Bump `WARM_GENERATION` (or a pin) and rebuild the template
before deploying the controller that imports the new `TEMPLATE_NAME`.

`runUnit` captures the log,
then directly deletes the sandbox. It does not stop, archive, or
snapshot it first. Docker containers, tool downloads, the checkout and scratch
artifacts live on that disposable guest disk. The controller keeps job logs and
GitHub keeps statuses; platform audit/billing tombstones remain. Each parallel
job has its workflow timeout plus five minutes for executor setup, under the
overall run deadline. Both lanes must finish successfully for the run to pass.

Each job gets fresh service containers inside that same guest. Execution copies
of workflow YAML live outside the checkout, preserving clean SHA build stamps.
`PT_BUILD_DOCKER_NETWORK=host` gives the deployment builder network access in the
guest without changing the default network on other build machines.

## Several guests per run (CI_GUESTS)

`CI_GUESTS` (default 1, today's single guest) lets one run spread its lane
units over up to that many guests: phase 1 of a deploy (the suite and every
independent check) and check-only runs (PRs, a push that deploys nothing).
Deployments never fan out: phase 2 runs on the first guest after every leg
from every guest passed, and the receipt (`suiteProven`) is judged on all of
them together, so a red leg on any guest deploys nothing.

Planning (`lanes.ts planGuests`): service-backed jobs first, longest first,
each onto the guest with the least service work, so no guest runs two of them
while another has none. Every other job then goes, longest first, onto the
guest whose estimated finish grows least (measured `job-seconds.json`). Each
guest runs its share in `CI_LANES` lanes, exactly as a single guest does.

`CI_MAX_GUESTS` (default `MAX_CONCURRENT x CI_GUESTS`) caps guests held at once
across runs (`guests.ts`): a run takes one guest to start and each additional
guest only if the budget has room right then, never waiting, so runs cannot
deadlock on each other's tokens. Set it to the org's cap (Platinum CI on prod:
14 boxes, 192 GB) divided by the guest size. A run that gets fewer guests than
it wanted plans for the ones it got.

Every guest has the run's lifecycle: created from the same spec (tagged
`guest=<n>`), journal-tracked, deleted on completion, never stopped or
snapshotted. A create refused for capacity (503 no capacity, 429
`pool_exceeded` or too many starts in flight) backs off and retries; an
additional guest that gets no capacity within 2 minutes, or fails to boot,
hands its share back to the first guest, which runs it after its own. The
run's ledger row records which guest ran which units (`guests`).
Quota regressions assert complete checks exactly once, one deployment, exact
guest cleanup and returned budget tokens. They do not pin a refusal count or
forbid the documented fallback: scheduler delay may exhaust an extra guest's
capacity window before its next retry, without failing or dropping the run.

## Test once per SHA

A promotion fast-forwards staging or prod to the byte-identical commit main
already deployed, and tests.yml reads no lane configuration, so re-running it on
each lane proved nothing new. It cost ~18 of a deploy's ~22 minutes: on
2026-10-02 one deploy-cp run took 1,323 s, of which the deploy was 166 s and the
suite the rest (api-int 286 s, the Go race suite 270 s, api-unit 135 s, …).

The ledger records `testsPassed: true` on a run only when every job and matrix
leg of tests.yml reported success in it. When a deploy-cp unit of the same exact
SHA starts, the controller sets `PT_TESTS_RECEIPT` to that run's id and
`PT_TESTS_RECEIPT_SHA` to the commit it tested. deploy-cp then skips its `tests`
job, its first deploy step (`infra/scripts/verify-tests-receipt.sh`) refuses
anything but a passed suite or a receipt bound to the deployed commit, and smoke
runs as before. The gate honours a receipt only under act (`ACT=true`), only when
`PT_TESTS_RECEIPT_SHA` equals HEAD, and, when `PLATINUM_CI_URL` answers, only
when the ledger row at `/runs/<id>` names HEAD and proved the suite (or is this
push's own running run). The commit status names the reused run. A run that
deployed on a receipt never becomes one.

The suite runs as before when there is no receipt: a SHA never tested, red or
partial runs, runs recorded before this rule, and any GitHub-hosted run. Only the
ledger supplies the variable: the controller drops `PT_TESTS_RECEIPT` from its
config files, and it must never be a repository or environment variable. To
force a re-test, push a new commit or move the receipt row out of
`CI_DATA_DIR/runs`.

## Tests first, then deploy

Without a receipt, a run that would execute deploy-cp or deploy-hosts no longer
hands act the whole coupled bundle (that ran every job, the suite included, one
after another: ~1,300-1,900 s per main push). `phases.ts` splits it:

1. **Checks.** tests.yml and every independent check in the bundle (uncoupled,
   no GitHub Environment) run as lane units in parallel. tests.yml runs through
   `act <event> -j <job>`; act plans a named job regardless of the workflow's
   triggers (pinned act 0.2.89, checked 2026-10-02), and its jobs' `if:` passes
   on any non-PR event exactly as when deploy-cp calls it.
2. **Deploy.** Only when every job and matrix leg of tests.yml passed (the same
   `suiteProven` rule as a receipt), the deployment workflows run one after
   another on the account home, deploy-cp before deploy-hosts, each with
   `PT_TESTS_RECEIPT` set to THIS run, so their own `tests` job is skipped. The
   first one that fails stops the rest.

A red, partial or interrupted suite deploys nothing and the run is red. The run
still records `testsPassed` only when the whole run succeeded, so a later
promotion of the SHA reuses it as before. deploy-hosts.yml honours the receipt
like deploy-cp.yml (same `if:` on `tests`, same guard step before any host), so
staging and prod host rolls of a promoted SHA no longer re-run the suite either.

Wall time of a main push becomes roughly the slowest lane plus the deploy
(~166 s for the control plane).

## A newer push replaces an older push that is still checking

Runs share GitHub-style concurrency groups (`groups.ts`): one run per group at
a time, the rest waiting in arrival order. A newer run replaces a waiting push,
and PR checks (cancel-in-progress) stop the running one. On top of that, a newer
push STOPS the running push pipeline of the same branch while that pipeline is
still in its checks: it has not reported stage `deploy` (run.ts reports it
before phase 2, or before a deploying single executor starts). The newer
pipeline covers the older commit's workflows, because it diffs against the
last push that actually ran. A run that has begun deploying always finishes,
and a dispatch is never stopped or replaced by a push: an operator or a
promotion waits on that exact run. Measured 2026-10-02: 5046755d's
quality-only pipeline ran 13.4 min while d1153acd, pushed a minute later,
waited behind it.

`expr.ts` supports the label wildcard projection and `contains` used by the
workflow concurrency groups. Unadmitted opening events get a unique group;
admission, synchronization and explicit stop events retain their shared group.
Unsupported calls or trailing expression input fail rather than silently
collapsing distinct runs onto a partial group name.

## One deployment per promotion

A promotion fast-forwards the lane branch and also dispatches deploy-cp for that
SHA, so both the branch push and the dispatch used to deploy the same commit
(2026-10-02: two ~22-minute deploy-cp runs per lane). Now:

- `POST /dispatch` joins a queued or running run of the same workflow, ref and
  SHA: an identical dispatch, or the push's run when the dispatch asked for only
  the workflow's defaults. `dispatch.mjs --wait` follows the joined run and still
  verifies its ref, SHA and conclusion. A completed run is never joined, so an
  explicit redeploy or retry always runs.
- A branch push leaves a workflow to a dispatch of the same SHA and ref that is
  queued, running or already succeeded; a failed dispatch covers nothing.

## Recovery

`CI_DATA_DIR/sandboxes` is a persistent create/delete journal. Run one controller
per repository, not merely per data directory. Before replacing it, stop the old
controller and its shell or service supervisor: terminating only its child can
respawn the old configuration. Keep the data directory on persistent storage
across controller upgrades. The journal contains a unique create name, idempotency key,
request spec and eventual sandbox ID; credentials are not written to it.

- The intent is saved before create and the ID before boot readiness checks.
- Unknown create outcomes use the same name/key; failed-boot VMs are found by
  their unique name. A definitive capacity refusal does not allocate on cleanup.
- Finished, failed, timed-out and cancelled units await bounded delete retries.
  Exhaustion makes the checks red and retains the lease for the next poll/restart.
- Restart recovery precedes new work. Periodic recovery excludes active jobs.
- Closing a PR or changing its head cancels its queued/running units. SIGTERM
  stops admission, cancels jobs and drains cleanup; systemd allows 240 seconds.
- Recovery requires the original API endpoint and credential (idempotency is
  API-key scoped). Drain the journal before rotating that key or moving lanes.

The idle-stop fallback is 15 minutes. Automatic archive/delete timers are off:
those timers are not crash cleanup. Install `platinum-ci-expire.service` and
`.timer` on the control plane of the lane the guests run on (Development, or
Production for the Platinum CI org on the EU fleet), independently of the
controller. The timer runs `infra/ci/expire.py` every minute and directly
deletes CI guests older than `CI_MAX_AGE_MINUTES` (default 360), including
running or stopped guests, without archiving. Its root-only
`/etc/platinum/ci-expire.env` supplies `PT_API_URL`, `PT_TOKEN` (a key limited
to `sandboxes:read,sandboxes:write` in the CI org), `CI_QA_ORG`, `GH_REPO` and
optionally `CI_MAX_AGE_MINUTES`. The script accepts only the Development or
Production API, refuses an age under 250 minutes (the controller's 240-minute
run deadline plus setup, so it never deletes a live run's guest), and verifies
the CI org identity, repository tag, and CI-generated name before deleting.
Ordinary runs still delete immediately on completion; the age cap is a
controller-loss fallback.

## A job its `if` leaves out

Some jobs never run on some events: `api-coverage` (quality.yml) runs nightly and
on demand, never on a push or a pull request (a pull request's coverage comment
comes from tests.yml's `gate`). The controller still posts
the job's context, and a run that passed with no error but has no result for it
reports `success`, "skipped: not run for this event" (`contextStatus` in
`run.ts`). A context with no result because its run broke stays `error`, "Did not
run: <reason>".

A restart drops a push that the old controller queued while it drained, and the
new one treats that head as handled. After a redeploy, check that the branch
head has its statuses. If it has none, the next push to the branch runs every
workflow changed since the last pipeline that ran.

## Low-overhead backups and rollout order

CI sends `backup_interval_min: 0` to disable periodic recovery backups. Other
sandboxes still default to 60 minutes. Deploy the API support before updating the
controller: the runner reads `backupIntervalMin` back and refuses to run a job
if the server ignored the opt-out. No database migration is required.

## Verification

```sh
bun test infra/ci
bun run test:flows
```

The live failure suite uses only `https://api-dev.platinum.dev` and the dedicated
QA org. Supply `PT_QA_API_KEY` through the environment and build the shared CI
template in that org first. `PT_E2E_RECEIPT` records the sandbox IDs.

```sh
bun tests/test.ts run ci-lifecycle-live
```

HTTP DELETE success (or subsequent 404) proves delete admission. Independently
check the recorded IDs in the regional database for `state=deleted`, completed
`sandbox.delete`, no pending commands, then check their hosts for VM directories,
processes and mounts. Do not describe an accepted delete as physical cleanup.
