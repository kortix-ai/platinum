# Development and release runbook

This runbook defines Platinum's development, staging, and production flow. It is
the internal operator reference for humans and autonomous agents.

## Release model

Every change starts on a feature branch and reaches `main` through a pull
request. Each release branch corresponds to one isolated runtime environment.

```text
feature branch
      |
      v
 pull request
      |
      v
 main --------> staging --------> prod
 Development     Staging          Production
 automatic       manual promote   manual promote
```

| Lane | Branch | GitHub Environment | Public API | Public web | Sandbox domain | Profile |
| --- | --- | --- | --- | --- | --- | --- |
| Development | `main` | `Development` | `api-dev.platinum.dev` | `dev.platinum.dev` | `*.sbx-dev.platinum.dev` | `.env.dev` |
| Staging | `staging` | `Staging` | `api-staging.platinum.dev` | `staging.platinum.dev` | `*.sbx-staging.platinum.dev` | `.env.staging` |
| Production | `prod` | `Production` | `api.platinum.dev` | `platinum.dev` | `*.sbx.platinum.dev` | `.env.prod` |

The profiles live in `apps/api`. Each profile uses a distinct dotenvx keypair,
database, host inventory, public URL set, namespace, and smoke token.

GitHub Environment deployment policies bind:

- `Development` to `main`;
- `Staging` to `staging`;
- `Production` to `prod`.

`main` requires a pull request and resolved review threads. PR checks are optional and advisory.
`main`, `staging`, and `prod` block deletion and force-pushes.
The release branches remain a single fast-forward history.

## First-time setup

Install the local secret gate and authenticate to the team dotenvx vault:

```bash
bash infra/install-git-hooks.sh
curl -sfS https://dotenvx.sh/armor | sh
dotenvx-armor login
cd apps/api
bun install
bun run env:check
bun run env:pull dev
bun run dev
```

`env:check` must report that Development, Staging, and Production decrypt and
that their keypairs are distinct. `env:pull dev` writes plaintext only to the
ignored `apps/api/.env.local`.

Use `bun run dev:dev-env` when plaintext must not be materialized. Do not use
`dev:staging-env` or `dev:prod-env` for normal development. Those commands
connect local code to shared data and integrations.

Read [`env-management.md`](env-management.md) for key rotation, adding values,
drift checks, and leak response.

## Daily development

Start from the latest remote development line:

```bash
git fetch origin
git switch -c <type>/<short-name> origin/main
cd apps/api
bun install
bun run env:check
bun run env:pull dev
bun run dev
```

Make the narrowest change that solves the task. Run the relevant local tests,
then push the feature branch and open a pull request into `main`.

When an application or deployment change merges, the `main` push starts:

1. the blocking test workflow;
2. the Development control-plane deployment;
3. database migrations;
4. a sequential blue-green node rollout;
5. an exact-version check on every configured node;
6. public and authenticated Development smoke checks.

A `main` push that changes a web input also starts `deploy-web.yml`, which
builds `apps/web` on a CI runner and uploads it to Vercel for
`dev.platinum.dev` and `preview.platinum.dev`. See [Web, DNS, and TLS](#web-dns-and-tls).

### Platinum CI execution

Native GitHub Actions currently execute the workflow YAML. The `CI_RUNNER_*`
repository variables select the runner classes. The currently inactive Platinum
controller is not a prerequisite for PR checks; do not restart it to replace
missing GitHub Actions results.

Add `ready-for-test` to a non-draft PR for its first admission. Further pushes
run checks while that label remains. Preserve a failed run and repair the
source on a new SHA; do not toggle labels or rerun a failed SHA to obtain green.
Unadmitted opening events have isolated concurrency and cannot cancel admitted
checks. Empty guarded runs are not passing tests; the admitted workflows must
finish green for the exact head.

PR checks and main deployment gates are separate executions. `tests.yml` has no
standalone main-push trigger: the deployment workflows call its blocking suite.
Check both `deploy-cp.yml` and `deploy-hosts.yml` when their source paths apply;
one successful deployment does not qualify the other. A failed test blocks that
workflow's deployment.

```bash
gh pr checks <number> --watch
gh run list --commit <full-sha>
gh run view <run-id> --json headSha,status,conclusion,jobs
```

Record the exact SHA, workflow and job conclusions, per-node version proof,
public TLS health/manifest/auth-gate results and authenticated smoke. A green
PR, branch update or successful dispatch is not live deployment proof.
Push-only informational coverage skips are not passing tests.

## Promote Development to Staging

Promote a known `main` SHA. Blank `sha` means the current `main` head.

```bash
git fetch origin
target="$(git rev-parse origin/main)"
node infra/ci/dispatch.mjs --workflow promote-staging.yml --ref main --input "sha=$target" --wait
```

The workflow checks that the target belongs to `main`, fast-forwards `staging`,
dispatches `deploy-cp.yml` on `staging`, finds the downstream run for the exact
SHA, and waits for it. Once that run is green it dispatches `deploy-web.yml` on
`staging` and waits for it too. A failed Staging deploy, API or web, makes the
promotion red.

Do not continue to Production until:

- the promotion workflow is green;
- `origin/staging` equals the intended SHA;
- the linked Staging deploy is green;
- the Staging API serves the intended build, and
  `bash infra/scripts/web-deploy-status.sh staging` exits 0;
- any changed sandbox routing passes wildcard TLS and runtime checks.

## Promote Staging to Production

Production can only receive a commit already on `staging`. Dispatch this
workflow from the `prod` ref so it selects the Production lane and credentials.

```bash
git fetch origin
target="$(git rev-parse origin/staging)"
node infra/ci/dispatch.mjs --workflow promote-prod.yml --ref prod --input "sha=$target" --wait
```

The workflow first requires the commit's release proof
(`infra/scripts/require-release-proof.sh`), then fast-forwards `prod`, dispatches
`deploy-cp.yml` on `prod`, binds to the exact downstream run, and waits for all
deployment and smoke gates. It then dispatches `deploy-web.yml` on `prod` and
waits for the web deploy.

The release proof is mandatory and is checked on the exact commit:

| Proof | Where it comes from | Refused when |
|---|---|---|
| Dynamic tests and latency | Commit status `preprod-gate`, posted by the pre-prod gate after it runs the commit on the load lane | No status, `pending`, or `failure` (a FAIL or REVIEW verdict). The newest status wins |
| Blocking test suite | A successful staging `deploy-cp` run on that commit | No such run |

Break glass, for an incident only: pass `break_glass_reason`. It is honoured only
for an actor listed in the repository variable `RELEASE_BREAK_GLASS_ACTORS`, and
it is announced in the run's warnings and job summary. That variable stays empty:
every automation session shares one GitHub account, so listing it would let any
session bypass the gate. In an incident the owner sets the variable, promotes,
and clears it.

Never merge an unrelated commit directly to `prod`. Never release a candidate
because it is merely the latest commit. Confirm the candidate contains the
requested feature, fix, or exact pull request.

## The release train in GitHub Actions

The promotions and the Production host roll used to run as scripts on the
owner's laptop. On 2026-11-12 its disk filled at 18:10 and its link dropped, and
nothing could be promoted or rolled. With the repository variable
`RELEASE_TRAIN_CONTROLLER=on`, the scheduled `pr-dynamic.yml` pass (every
5 minutes) runs the train in `infra/ci/pr_dynamic_controller.py`
(`release_train_pass`). PR events never run it. Each pass reads the heads of
`main` (M), `staging` (S) and `prod` (P), dispatches at most one workflow, and
logs one line per rule with its reason:

| Order | Action | Every condition |
| --- | --- | --- |
| 1 | `promote-prod.yml` on `prod`, `sha=S` | S differs from P and P is an ancestor of S; the newest `preprod-gate` on S is `success`; a staging `deploy-cp` run on S succeeded; no `promote-prod` run is queued, waiting or running; P..S changes none of `promote-prod.yml`, `promote-staging.yml`, `deploy-web.yml`, `deploy-cp.yml` |
| 2 | `deploy-hosts.yml` on `prod`, `environment=Production`, blank `hosts` | P's prod `deploy-cp` run succeeded; the last successful Production `deploy-hosts` dispatch rolled H, not P; H..P changes a path in `deploy-hosts.yml`'s `on.push.paths` (read at P); a successful Development roll deployed P's host code, either on a commit that contains P or on one that P contains with no host path changed since; no `deploy-hosts` or `promote-prod` run is queued, waiting or running |
| 3 | `promote-staging.yml` on `main`, `sha=M` | M differs from S and S is an ancestor of M; a main `deploy-cp` run on M succeeded; S's gate is not running; no `promote-staging` run is queued, waiting or running |

Guards that apply to every rule:

- A head that is not 40 lowercase hex characters stops the pass.
- A GitHub read that fails stops the pass. An unreadable answer never counts as
  "nothing in flight" or "no change".
- A dispatch that ended other than success from the same branch head is not
  repeated. That covers a failed run, a cancelled run and a declined
  Production approval. The rule waits until the branch moves, which happens
  when the owner promotes or rolls by hand.
- If P..S changes a release workflow, the train logs `workflow change in range:
  the owner promotes it` and leaves prod alone. It does the same when GitHub
  lists its maximum of 300 files for the range, because a workflow change could
  be hidden past that limit.
- A missing `preprod-gate` on S counts as "not running" only after S's newest
  staging deploy has been finished for 30 minutes. `release_gate_pass` submits
  the gate as soon as that deploy is green, so a missing status usually becomes
  pending within one pass. With no staging deploy run of S at all, staging does
  not move.

The dispatched workflows keep their own checks. For example, `promote-prod.yml`
still runs `require-release-proof.sh`. A Production environment approval still
applies.

To stop the train, set `RELEASE_TRAIN_CONTROLLER` to any value other than `on`,
or delete it. The next pass dispatches nothing. Runs that were already
dispatched continue; cancel them in Actions if needed. Read a pass's decisions
in the `Submit heads and publish verdicts` step of the latest `pr-dynamic.yml`
run. Every line starts with `release train:`.

## What the deploy workflow guarantees

`.github/workflows/deploy-cp.yml` maps:

```text
main     -> Development -> profile dev
staging  -> Staging     -> profile staging
prod     -> Production  -> profile prod
```

Each GitHub Environment supplies:

| Setting | Type | Purpose |
| --- | --- | --- |
| `CP_HOSTS` | variable | `alias=user@address` control-plane targets |
| `CP_KNOWN_HOSTS` | variable | pinned SSH host keys |
| `DOTENV_PRIVATE_KEY` | secret | matching profile decryption key |
| `PT_SMOKE_TOKEN` | secret | lane-specific authenticated smoke |
| `CP_DEPLOY_SSH_KEY` | secret override | lane-specific deploy identity when needed |

The repository-level `CP_DEPLOY_SSH_KEY` is the default. Staging currently uses
an environment override.

The deploy renders the selected ciphertext profile to `/etc/platinum.env`,
applies both migration systems, and starts the inactive color. It only swaps
traffic after health and exact-version checks pass. A broken incoming color
leaves the old color serving.

The post-deploy smoke checks:

- `/health` returns `200` with `status: ok`;
- `/` returns the Platinum API manifest;
- unauthenticated `/v1/sandboxes` returns `401` or `403` with a machine code;
- authenticated `/v1/sandboxes` returns `200`;
- every control-plane node serves the requested git SHA.

## Web, DNS, and TLS

CI builds the web app and Vercel hosts it. `.github/workflows/deploy-web.yml`
builds `apps/web` on a CI runner and uploads the output with
`vercel deploy --prebuilt` (`infra/scripts/vercel-deploy-prebuilt.sh`). Vercel
runs no build for these deployments.

| Branch | GitHub Environment | Started by | Domains |
| --- | --- | --- | --- |
| `main` | `Development` | a push that changes a web input | `dev.platinum.dev`, `preview.platinum.dev` |
| `staging` | `Staging` | `promote-staging.yml`, after the Staging API deploy | `staging.platinum.dev` |
| `prod` | `Production` | `promote-prod.yml`, after the Production API deploy | `platinum.dev`, `www.platinum.dev` |

The web inputs are `apps/web`, `docs/`, `skills/platinum/SKILL.md`,
`ptxp/install.sh` and the build recipe (`WEB_INPUTS` in
`infra/scripts/web-lanes.sh`). A commit that changes none of them builds
nothing. On `main` the push filter skips it. On a promotion, the workflow skips
the build when every domain of the lane already serves a CI build of the same
inputs.

`main` and `staging` build with their branch-scoped Preview values
(`NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_API_ORIGIN`), pulled with
`vercel pull --environment=preview --git-branch=<branch>`. `prod` builds with
the Production values. Each GitHub Environment holds a `VERCEL_TOKEN` secret.
The build sets the two flags Vercel's own build machines set
(`NEXT_ENABLE_ADAPTER`, `VERCEL_IMMUTABLE_STATIC_FILES_ENABLED`) and a unique
Next `deploymentId` for Skew Protection. Before it moves a preview lane's
domains, the script requests the new deployment's home page and refuses it
unless the page is prerendered and loads its scripts from
`/_next/static/immutable/`. `vercel deploy --prod` moves the production domains
itself, so production gets the same check after the move.

To redeploy a lane without a code change, dispatch `deploy-web.yml` on its
branch with `force=true`. Roll the web app back like any change: revert on
`main` and promote the revert.

### Web release check

A lane's web app is current when every domain of the lane serves a READY
deployment built from a commit with the same web inputs as the branch head:

```bash
bash infra/scripts/web-deploy-status.sh main
bash infra/scripts/web-deploy-status.sh staging
bash infra/scripts/web-deploy-status.sh prod
```

Each command prints, per domain, the deployment, its commit and what built it,
and exits 0 only when the lane is current. It needs `vercel login` to the Kortix
AI Corp team, or `VERCEL_TOKEN`. All three must exit 0 before a release counts
as done.

### Vercel git builds

Off since 2026-11-11, after `deploy-web.yml` had deployed all three lanes. The
project's Ignored Build Step exits 0 for every branch, so a push still appears
in Vercel, as a CANCELED deployment that builds nothing and costs nothing. The
GitHub integration stays connected.

`deploy-web.yml` is now the only thing that deploys the web app. When it is red,
the lane keeps serving its previous deployment. Do not disable it without a
replacement: from 2026-11-08 00:24 to 2026-11-09 03:51 (CET) the git builds of
`main` and `staging` were cancelled with nothing else deploying them, and
`dev.platinum.dev` and `staging.platinum.dev` stayed frozen for 27 hours. To
bring the git builds back, set the Ignored Build Step (project Settings → Git)
to `exit 1`.

Cloudflare owns the public DNS zone. Current routing includes:

- `dev.platinum.dev`, `preview.platinum.dev` and `staging.platinum.dev` to Vercel;
- `api-dev.platinum.dev`, `api-staging.platinum.dev`, and `api.platinum.dev`
  through Cloudflare to their control planes;
- `*.sbx-staging.platinum.dev` directly to the Staging Scaleway sandbox host.

The Staging sandbox wildcard is DNS-only. Caddy on the host terminates TLS and
routes the API plus sandbox wildcard. Its Let's Encrypt wildcard certificate
renews through Certbot's systemd timer.

The current Staging sandbox host is the Scaleway machine at `51.159.165.90`.
The canonical control-plane target remains the Staging GitHub Environment's
`CP_HOSTS` value. Update GitHub and DNS together when the machine changes.

Host replacement has one known reproducibility gap: the current Caddy and
Certbot bootstrap is not fully encoded in repository provisioning automation.
Before deleting or replacing this machine, capture and codify that bootstrap.

## Safe verification

Confirm branch ancestry and exact heads:

```bash
git fetch origin
git rev-parse origin/main origin/staging origin/prod
git rev-list --left-right --count origin/staging...origin/main
git rev-list --left-right --count origin/prod...origin/staging
```

Confirm each Platinum promotion and deployment from its returned run receipt.
When using the GitHub Actions fallback, inspect its workflow runs instead:

```bash
gh run list --workflow promote-staging.yml --limit 5
gh run list --workflow promote-prod.yml --limit 5
gh run list --workflow deploy-cp.yml --limit 10
```

Confirm the public API contract:

```bash
for base in \
  https://api-dev.platinum.dev \
  https://api-staging.platinum.dev \
  https://api.platinum.dev
do
  curl -fsS "$base/health"
  curl -fsS "$base/"
  curl -sS -o /dev/null -w '%{http_code}\n' "$base/v1/sandboxes"
done
```

Use the manual `Smoke` workflow for a full authenticated and exact-version
check. Select the matching environment and provide the full expected SHA.

Inspect GitHub configuration without reading secret values:

```bash
gh api repos/kortix-ai/platinum/environments \
  --jq '.environments[].name'
gh api repos/kortix-ai/platinum/environments/Staging/secrets \
  --jq '.secrets[].name'
gh api repos/kortix-ai/platinum/environments/Staging/variables \
  --jq '.variables[].name'
```

### Host-agent process-test isolation

Run host-agent process tests on a Linux machine or VM where
`platinum-host-agent` is not active. The agent's orphan reaper deliberately
examines host-visible runtime processes; a container on the same live host does
not provide sufficient isolation because its processes remain visible from the
ancestor PID namespace. Do not stop a live agent just to run tests—use a
separate VM or test machine instead.

For race coverage, run the module as an unprivileged user with a real C
compiler available for cgo:

```bash
cd hosts/host-agent
CGO_ENABLED=1 GOMAXPROCS=2 go test -race -p 2 -count=1 ./...
```

Root filesystem parsers fail closed if the jail cannot be constructed. That
failure refuses the backup, restore or cold boot; it must not run the parser
unjailed. `PT_GUESTFS_JAIL=off` is an explicit unsafe operator override, not an
automatic recovery path.

Verify successful root-tool isolation separately on an inactive-agent Linux VM
with working mount/PID/network/IPC/UTS namespaces and e2fsprogs:

```bash
sudo env -u PT_GUESTFS_JAIL -u PT_SKIP_JAIL \
  CGO_ENABLED=1 GOMAXPROCS=2 go test -race -count=1 \
  -run '^TestGuestFS(ToolCannotReachTheHost|JailPreservesExitCodeAndOutput|JailRealE2fsckCorrectsAndClassifies)$' \
  ./cmd/host-agent
```

A restricted-container refusal proves fail-closed behavior, not successful
isolation or a working cold boot. Keep those evidence tiers separate.

Classifier fixtures inject the existing subprocess boundary for controlled exit
codes and long diagnostic output. They do not create images or prove isolation;
keep them independent of namespace availability and retain the real-root tests
above as the isolation/repair evidence.

Snapshot physical-sharing checks need FICLONE and usable FIEMAP extents. Their
byte-copy negative control must explicitly disable reflinks
(`cp --reflink=never`): plain `cp` can also CoW-clone by default. Unsupported
cloning or ambiguous physical evidence is unqualified, not a sharing proof.

## Failure and rollback

If a deploy fails, do not advance the next lane. Read the exact downstream
deploy linked by the promotion run. Fix the cause on a feature branch and merge
the fix into `main`.

To roll back application code:

1. revert the bad change on a new branch from `main`;
2. merge the revert through a pull request;
3. wait for Development proof;
4. promote the revert to Staging;
5. verify Staging;
6. promote the revert to Production.

Do not reset, rewrite, or force-push release branches. Database migrations are
append-only and expand-only. A code rollback must tolerate the migrated schema.

Retrying `deploy-cp.yml` on the same branch is valid when the code is correct
and the failure was transient. The workflow still reruns tests, exact-version
proof, and smoke checks.

### Break-glass: a fresh control-plane process

Use this when the live process is up but degraded and is not recovering. Signs:

- it is GC-bound at 100% CPU;
- the DB pool is starved and `[db.dropped]` lines are piling up;
- the event loop is wedged.

The code is fine, so a deploy's ~25-minute suite buys nothing. `cp-restart.yml`
replaces the process for the SHA that is already live in about two minutes:

```sh
gh workflow run cp-restart.yml --ref prod -f environment=Production \
  -f reason="GC-bound at 100% CPU since 20:10"
```

It is the same health-gated blue-green swap a deploy ends with. It goes through
`infra/cp-handover.sh` to `infra/cp-swap.sh`:

- The other colour starts on the code already on the node.
- It must pass its health gate before the old colour is drained.
- A failed gate leaves the old process serving.
- The workflow then proves that each node serves the same version from a new
  PID.

What it does not do:

- It never ships code, runs migrations, or replaces a rollback.
- It refuses while a CAS sweep holds its lease. `allow_sweep_interrupt` overrides
  that on Production only.
- It shares deploy-cp's concurrency group, so it never races a deploy.

### Scoped regional repair

Both deployment workflows accept optional `cp_alias`, naming one alias already
in the selected GitHub Environment's `CP_HOSTS`. It cannot introduce an arbitrary
SSH target. Blank retains the full configured CP set; normal promotions still
deploy every configured CP.

For a regional host repair, also supply explicit `hosts`. Before mutation the
workflow resolves each fresh host row against the selected CP's **active runtime
database**, verifies its API origin matches the host configuration, and reads
back the receipt from that same regional database. A missing/ambiguous owner or
wrong-region selection fails closed. HA CPs with the same region/origin can share
the same host row. A full-fleet roll unions inventory across configured CPs.

```bash
gh workflow run deploy-cp.yml --repo kortix-ai/platinum --ref prod \
  -f cp_alias=<configured-regional-alias>
gh workflow run deploy-hosts.yml --repo kortix-ai/platinum --ref prod \
  -f environment=Production -f cp_alias=<configured-regional-alias> \
  -f hosts='<regional-host-public-ip>'
```

Complete the regional public and authenticated smoke, database/region/storage
identity checks and any changed private-RPC/DNS/TLS proof after the scoped roll;
the lane's shared public smoke endpoint does not establish regional readiness.

## Credential handling

Never commit or document credential values. Do not put long-lived credentials
in `.zshrc`, shell history, command arguments, screenshots, or agent prompts.

The operator Mac stores the Cloudflare Global API Key in the macOS Keychain
under service `kortix.cloudflare.global-api-key`. Scripts should read it at
runtime without echoing it.

The Global API Key was exposed during setup. Replace it with a scoped Cloudflare
API token limited to Zone Read and DNS Edit for `platinum.dev`. Then:

1. replace the Staging Certbot credential with `dns_cloudflare_api_token`;
2. run a real `certbot renew --dry-run`;
3. rotate or revoke the exposed Global API Key;
4. update the Keychain entry if emergency global-key access remains necessary.

The current Staging Certbot credential file is root-only at
`/root/.secrets/certbot/cloudflare.ini`. Never copy it into this repository.

When a repository secret leaks, rotate every value at its provider first. Then
remove the file, confirm the ignore and secret-scan gates, and decide whether
history cleanup plus a GitHub Support object purge is warranted.

## Last verified baseline

This is a dated evidence snapshot, not a substitute for current verification.

On 2026-07-26:

- `main`, `staging`, and `prod` all pointed to
  `97ddd790a4a0c52332e69f0e163835a637dc39d5`;
- branch divergence was zero in both promotion steps;
- Development deploy
  [30203989955](https://github.com/kortix-ai/platinum/actions/runs/30203989955)
  passed;
- Staging promotion
  [30204071825](https://github.com/kortix-ai/platinum/actions/runs/30204071825)
  and deploy
  [30204078117](https://github.com/kortix-ai/platinum/actions/runs/30204078117)
  passed;
- Production promotion
  [30204175598](https://github.com/kortix-ai/platinum/actions/runs/30204175598)
  and deploy
  [30204183395](https://github.com/kortix-ai/platinum/actions/runs/30204183395)
  passed;
- all three public APIs passed health, manifest, auth-gate, and authenticated
  smoke checks;
- the Staging wildcard certificate and renewal dry-run passed;
- the Vercel deployments for all three branch SHAs were ready.

Refresh this section only after proving the complete flow again.
