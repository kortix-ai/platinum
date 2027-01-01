# Runner failover to GitHub-hosted runners

A job queued on a Platinum runner label (`platinum-4vcpu-ubuntu-2404` and the
rest of `runners/labels.ts`) waits for a Platinum runner. If Platinum Runners
is down, GitHub never sends that job anywhere else: it sits in the queue until
it times out after 24 hours. The failover watchdog notices that within about
30 to 60 minutes, moves the affected public repositories to GitHub-hosted
runners, moves the waiting runs over, and moves everything back once Platinum
Runners has been healthy for a while.

It only works for repositories that pick their runner through a repository
variable, which is the setup this repository uses itself:

```yaml
runs-on: ${{ vars.CI_RUNNER_M || 'ubuntu-latest' }}
```

with `CI_RUNNER_M=platinum-4vcpu-ubuntu-2404` set on the repository. Jobs with
a hard-coded `runs-on: platinum-…` cannot be moved; the watchdog reports them.

## How it works

`.github/workflows/runner-failover.yml` runs every 30 minutes (and on demand)
on `RUNNERS_FAILOVER_RUNS_ON` (default `ubuntu-latest`), never on a Platinum
runner label, so it keeps working while Platinum Runners is down (see
[Cost](#cost) for which to pick). One run at a time (`concurrency`). Each run is one *tick* of
`apps/api/scripts/runner-failover/`:

1. **Probe** `healthUrl`, by default `GET /v1/runners/readyz` on the
   Platinum API (`apps/api/src/server.ts`, `runners/ops/status.ts`
   `readiness`). Healthy means a 2xx answer with `{"ok": true}`, within 10 s,
   on one of two tries. readyz is `ok` when the database answers and the
   runner GitHub App and its webhook secret are configured; it answers 503
   otherwise, and 404 when Runners is off on that deployment (both count as
   bad).
2. **Scan the queue** of every managed repository: queued and in-progress
   workflow runs, then their jobs. A job counts as *stuck* when it is queued
   on a Platinum runner label for at least `stuckMinutes` (8). Stuck jobs make
   the tick bad even when readyz is fine: the API answering but the
   controller not picking up jobs is as bad as the API down. A Platinum runner
   label is exactly what `parseLabel` in `runners/labels.ts` accepts (the
   canonical prefix, the legacy prefix it still routes, the vCPU sizes and the
   Ubuntu images); anything else, such as a size that does not exist, is not
   ours and is left alone.
3. **Streaks.** A tick is good (probe fine, nothing stuck) or bad. A good tick
   resets the bad streak and the other way round.
4. **Fail over** after `failAfter` (2) bad ticks in a row, or after
   `stuckFailAfter` (1) when jobs are stuck (the 8 minutes already filtered
   blips). With the 30-minute schedule that is 30 to 60 minutes after Runners
   goes down.
   - Every configured variable that exists in a managed repository and holds
     a Platinum runner label is set to its GitHub-hosted label. The old value
     is recorded, to be restored later. Variables with any other value are
     left alone.
   - Every run with a job queued on a Platinum runner label is cancelled and
     re-run, oldest first, at most `maxRerunsPerTick` (20) per tick (the rest
     on the next tick). A run where nothing has started is re-run whole; a
     run where some jobs already finished gets *re-run failed jobs*, which
     keeps the finished ones. Skipped and reported: runs with a job running on
     a Platinum runner right now, runs on attempt `maxRunAttempt` (3) or
     later, and runs the watchdog already re-ran once. A cancel takes a few
     seconds; the tick waits up to `cancelWaitSeconds` (30) and leaves the
     rest for the next tick.
   - While in fallback, every tick does the same for runs that show up on a
     Platinum runner label.
5. **Fail back** after `recoverAfter` (2 in the committed config, so about 60
   minutes) good ticks in a row. Each variable the watchdog changed is put
   back to its recorded value, but only if it still holds the GitHub label
   the watchdog wrote. If someone changed it during the fallback, it is left
   as it is and reported. A restore that fails keeps the watchdog in fallback
   and is retried.

One bad tick never fails over, and any bad tick during recovery restarts the
count, so the repositories do not flap between the two.

Jobs that failed because their runner VM died mid-job are not re-run: GitHub
does not mark them in a way the API reliably exposes, so a wrong guess would
re-run real test failures. Re-run them by hand.

### Does a re-run pick up the new labels?

A re-run is a new attempt of the same run: the same commit and ref, and the
same workflow file
([Re-running workflows and jobs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)).
`runs-on` may use the `vars` context
([Contexts reference](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts)),
and contexts "will be interpolated and replaced by a string before the job is
sent to a runner"
([Store information in variables](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-variables)),
which happens again for each attempt's jobs. GitHub's docs do not say in so
many words that a re-run reads the variables' current values, so the
watchdog checks it rather than trusting it: a run it re-ran that is queued on
a Platinum runner label again is reported ("re-run … still queued on …") and
never re-run a second time. Confirm it once with the drill below before
turning dry run off.

If a re-run ever kept the old label, the variable flip still covers every new
push and pull request; the old runs would need a new commit (or, for
`workflow_dispatch` runs, a new dispatch) to run elsewhere.

### State

The watchdog's memory is one JSON value in the `RUNNERS_FAILOVER_STATE`
variable of the repository it runs in: the mode, the two streaks, every
variable it changed with its old value, cancelled runs still waiting to be
re-run, and the last 200 runs it re-ran per repository. One place, because
the decision is one decision for all managed repositories, it is written
every tick (the streaks), and it keeps the values to restore even if a
managed repository's variables are edited or deleted. The managed
repositories are only written when the watchdog actually flips them.

To reset it, delete the variable. Never edit it during a fallback unless you
mean to: removing an entry from `flipped` means that variable will not be
restored.

## Cost

A failover moves jobs to GitHub-hosted runners. In a public repository those
minutes are free. In a private repository they count against the
organization's included minutes, then they are billed.

So the watchdog moves only public repositories. Before it moves a repository
it reads `GET /repos/{repo}`. A private repository is still scanned: its
stuck runs count toward the verdict and show up as a warning (and a webhook
message), but its variables and runs are left alone and it waits for Platinum
Runners. A repository whose visibility cannot be read is not moved either.
`allowPrivate: true` turns this off. Leave it `false`: a private repository's
failover burns billed hosted minutes for as long as the fallback lasts.

The watchdog's own ticks cost too. On `ubuntu-latest` each tick is one billed
GitHub-hosted minute when the watchdog runs in a private repository: 48 a
day, about 1,440 a month, at the 30-minute schedule. So:

- in a **public** repository, leave `RUNNERS_FAILOVER_RUNS_ON` unset
  (`ubuntu-latest`, free);
- in a **private** repository, set `RUNNERS_FAILOVER_RUNS_ON` to a
  self-hosted runner label that does not depend on Platinum Runners (a runner
  registered on an ops box). Never a `platinum-*` label or a `CI_RUNNER_*`
  value: the watchdog would then be down exactly when it is needed.

## Configuration

`.github/runner-failover.json`:

| Key | Default | Meaning |
|---|---|---|
| `healthUrl` | `https://api.platinum.dev/v1/runners/readyz` | probe target (the `RUNNERS_FAILOVER_HEALTH_URL` variable overrides it, e.g. for another region's API or a drill) |
| `failAfter` | 2 | bad ticks in a row before failing over |
| `stuckFailAfter` | 1 | the same, when jobs are stuck |
| `recoverAfter` | 2 | good ticks in a row before failing back |
| `stuckMinutes` | 8 | queue time that makes a job stuck |
| `maxRerunsPerTick` | 20 | cancel and re-run cap per tick |
| `maxRunAttempt` | 3 | do not touch runs on this attempt or later |
| `cancelWaitSeconds` | 30 | how long a tick waits for cancels to land |
| `allowPrivate` | `false` | also move private repositories (their GitHub-hosted minutes are billed) |
| `repos` | `[]` | managed repositories, added to `RUNNERS_FAILOVER_REPOS` |
| `variables` | `CI_RUNNER_S/M/L/XL/M_2204/L_2204/DEPLOY` | `{name: {runner, github}}`: the GitHub-hosted label each variable gets |
| `repoVariables` | `{}` | per-repository additions or overrides of `variables` |

`runner` in the variable map is the expected value, used only to warn when a
repository holds a different Platinum runner label (the actual value is what
gets restored). Variables a repository does not have are skipped, so listing
`CI_RUNNER_XL` costs nothing for repositories without it. The GitHub labels
default to the standard `ubuntu-24.04` / `ubuntu-22.04` runners; point them
at larger GitHub runners if the organization has them.

The watchdog has no label prefix setting: what counts as a Platinum runner
label comes from `runners/labels.ts`, so a new size or image there is picked
up without a config change.

## Setup (repository owner)

### 1. A token

The watchdog needs, on **every managed repository and on the repository it
runs in** (for its state variable):

- **Variables**: read and write
- **Actions**: read and write (list runs and jobs, cancel, re-run)
- Metadata: read (implied)

Either:

- **GitHub App (preferred).** A dedicated App with only these permissions,
  installed on the managed repositories and this one. Add the secrets
  `RUNNERS_FAILOVER_APP_ID` and `RUNNERS_FAILOVER_APP_PRIVATE_KEY`; the
  workflow mints a short-lived installation token for the owner with
  `actions/create-github-app-token`. The Platinum runner App
  (`runners.github_app_id`) could be used instead only after adding
  *Variables: Read and write* to it, which every installing organization
  would then have to accept; a separate App keeps that App's permissions as
  they are.
- **Fine-grained personal access token.** Resource owner: the organization;
  repositories: the managed ones plus this one; permissions as above. Save it
  as the secret `RUNNERS_FAILOVER_TOKEN`. It expires; put the renewal in a
  calendar.

The workflow uses the App when both App secrets are set, otherwise the PAT.
With neither set, each tick logs that it is not configured and exits 0, unless
`RUNNERS_FAILOVER_ENABLED=true`, where a missing token fails the run.
Nothing is hard-coded; the token never leaves the job.

### 2. Variables and secrets in this repository

| Name | Kind | Value |
|---|---|---|
| `RUNNERS_FAILOVER_REPOS` | variable | managed repositories, comma separated: `my-org/app,my-org/web` |
| `RUNNERS_FAILOVER_ENABLED` | variable | `true` to let it act. Anything else: observe and report only, no state |
| `RUNNERS_FAILOVER_DRY_RUN` | variable | `false` to make real changes. Unset or anything else: dry run |
| `RUNNERS_FAILOVER_HEALTH_URL` | variable | optional, another region's readyz or a drill |
| `RUNNERS_FAILOVER_RUNS_ON` | variable | where the tick runs: unset (`ubuntu-latest`) in a public repository, a self-hosted label outside Platinum Runners in a private one (see [Cost](#cost)) |
| `RUNNERS_FAILOVER_WEBHOOK_URL` | secret | optional; receives `{"text": …}` (Slack-compatible) on failover, failback, and when the list of warnings changes |

### 3. Turn it on in stages

1. Set the token and `RUNNERS_FAILOVER_REPOS`. Leave the other two unset:
   each tick's job summary shows what it sees (probe, stuck runs, verdict).
2. `RUNNERS_FAILOVER_ENABLED=true`: dry run. It keeps its streaks and reports
   "would set …", "would cancel …", "would re-run …" without touching the
   managed repositories. Its only write is its own state variable, marked
   `simulated`.
3. Run the drill below.
4. `RUNNERS_FAILOVER_DRY_RUN=false`. The simulated state is discarded on the
   first real tick.

To stop it at once, set `RUNNERS_FAILOVER_ENABLED` to anything but `true`. It
then changes nothing, including not failing back; restore by hand from the
`flipped` entries in `RUNNERS_FAILOVER_STATE`, or re-enable it.

GitHub can start scheduled workflows several minutes late under load, runs
schedules only from the default branch, and disables schedules in
repositories with no activity for 60 days; the `workflow_dispatch` trigger
runs a tick by hand.

## Drill

Use a scratch repository you own, not a production one.

1. In the scratch repository, add `CI_RUNNER_M=platinum-4vcpu-ubuntu-2404`
   and a workflow with `runs-on: ${{ vars.CI_RUNNER_M || 'ubuntu-24.04' }}`
   and `on: workflow_dispatch`.
2. Here, set `RUNNERS_FAILOVER_REPOS` to the scratch repository and
   `RUNNERS_FAILOVER_HEALTH_URL` to an endpoint that fails (any URL answering
   503, or a host that does not resolve).
3. Dry run first: run the watchdog twice from the Actions tab. The second
   summary says it would fail over and lists the variable.
4. Real run (`RUNNERS_FAILOVER_DRY_RUN=false`), with the Platinum runner App
   not installed on the scratch repository so its job really waits: dispatch
   the scratch workflow, run the watchdog twice. Check that `CI_RUNNER_M` is
   now `ubuntu-24.04`, the queued run was cancelled, and its new attempt runs
   on a GitHub-hosted runner (this is the re-run check above).
5. Remove `RUNNERS_FAILOVER_HEALTH_URL`, cancel nothing, and run the watchdog
   twice. `CI_RUNNER_M` is back to `platinum-4vcpu-ubuntu-2404`. Repeat with
   the variable edited by hand during the fallback: it is left alone and the
   summary says so.
6. Restore `RUNNERS_FAILOVER_REPOS`.

## Tests

`cd apps/api && bun test scripts/runner-failover` (also part of the API unit
lane) runs the tick against an in-memory GitHub API and a fake readyz:
healthy does nothing, readyz down flips, cancels and re-runs, stuck jobs with
a healthy probe flip, flapping never flips, failback after the good streak, a
hand-edited variable is kept, dry run writes nothing, the per-tick cap,
private repositories wait, and only labels `parseLabel` accepts count.
