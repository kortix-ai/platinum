# Platinum agent operating contract

These instructions apply to the entire repository. A more specific `AGENTS.md`
may add rules for its subtree.

## North star

Storage is the product and compute is disposable. Platinum separates compute
from a distributed, versioned (copy-on-write) storage layer whose source of
truth is object storage. Compute is elastic both ways and always safe. Read
[`docs/internal/north-star.md`](docs/internal/north-star.md) before designing
anything in storage, volumes, scheduling, hosts, PTXP or the agent sandbox.

## Read before changing environments or releases

- Read [`docs/development-release-runbook.md`](docs/development-release-runbook.md).
- Read [`docs/env-management.md`](docs/env-management.md) before touching env
  profiles, dotenvx keys, GitHub secrets, or `/etc/platinum.env`.
- Read [`docs/prod-rollout-scaleway.md`](docs/prod-rollout-scaleway.md) before
  replacing or expanding production infrastructure.

## Canonical release flow

Platinum has three ordered release lines:

```text
feature branch -> pull request -> main -> staging -> prod
                                   dev      staging    production
```

- `main` is the development integration branch. A push deploys Development.
- Promote `main` to `staging` with `promote-staging.yml`.
- Promote `staging` to `prod` with `promote-prod.yml`, dispatched from `prod`.
- Never merge arbitrary commits directly into `staging` or `prod`.
- Promotions are fast-forward only. Do not force-push or rewrite release lines.
- Roll back with a new revert on `main`, then promote that revert through both
  downstream lanes.
- A commit reaches `prod` only with its release proof, on that exact commit:
  the pre-prod gate's commit status `preprod-gate` is `success` (the dynamic
  tests and latency on the load lane) and its staging `deploy-cp` run succeeded
  (the blocking test suite). `promote-prod.yml` refuses anything else. Do not
  try to get around a refusal; gate the commit.
- A green promotion means its exact downstream deployment passed. Do not claim
  an environment is live from branch state alone.
- The bench's load lane gates prod, not main: a PR merges on CI and its rules,
  and the pre-prod gate runs the light suite and every feature's dynamic tests
  on the lane against staging's head, all merged changes together.

| Lane | Branch | GitHub Environment | API | Web | dotenvx profile |
| --- | --- | --- | --- | --- | --- |
| Development | `main` | `Development` | `https://api-dev.platinum.dev` | `https://dev.platinum.dev` | `apps/api/.env.dev` |
| Staging | `staging` | `Staging` | `https://api-staging.platinum.dev` | `https://staging.platinum.dev` | `apps/api/.env.staging` |
| Production | `prod` | `Production` | `https://api.platinum.dev` | `https://platinum.dev` | `apps/api/.env.prod` |

## Secrets and local development

- The named profiles above contain committed ciphertext. Plaintext never belongs
  in git.
- Local plaintext belongs only in ignored `apps/api/.env.local`.
- Never create a committed root `.env` or `apps/api/.env`.
- Never print, log, commit, paste into a PR, or place a secret in a command
  argument. Use stdin, an environment-scoped GitHub secret, Dotenv Armor, or the
  macOS Keychain as appropriate.
- Do not copy Production values into Development or Staging.
- Treat `bun run dev:prod-env` as production access. Keep it read-only unless the
  user explicitly authorizes a production mutation.
- Install the repository secret gate in each clone:
  `bash infra/install-git-hooks.sh`.
- Before development, run `bun install` and `bun run env:check` in `apps/api`.
  Use `bun run env:pull dev` to materialize the local development profile.
- A leaked value must be rotated at its provider. History cleanup is not a
  substitute for rotation.

## Deployment truth

`.github/workflows/deploy-cp.yml` is the control-plane deployment source of
truth. It maps the branch to exactly one GitHub Environment, runs the blocking
test suite (once per exact SHA; a promotion of an already-tested SHA reuses the
Platinum CI receipt, see `infra/ci/README.md`), renders the matching encrypted profile, applies migrations, performs
a blue-green rollout, proves the exact SHA on every node, and runs public plus
authenticated smoke checks.

The GitHub Environment owns its lane-specific:

- `CP_HOSTS` and `CP_KNOWN_HOSTS` variables;
- `DOTENV_PRIVATE_KEY` and `PT_SMOKE_TOKEN` secrets;
- optional environment-specific `CP_DEPLOY_SSH_KEY` override.

Do not hardcode control-plane hosts or private keys in workflows. Inspect the
GitHub Environment when infrastructure changes.

`.github/workflows/deploy-web.yml` is the web deployment source of truth. It
builds `apps/web` on a CI runner and uploads it to Vercel with
`vercel deploy --prebuilt`; Vercel only hosts it. `main` deploys on push, and
the promotions dispatch `staging` and `prod` after their API deploy:

- `main` -> `dev.platinum.dev`, `preview.platinum.dev`
- `staging` -> `staging.platinum.dev`
- `prod` -> `platinum.dev`, `www.platinum.dev`

Each GitHub Environment holds a `VERCEL_TOKEN` secret. Keep the Vercel git
builds on until CI has deployed all three lanes (see the runbook's Web, DNS, and
TLS section).

Cloudflare owns API and sandbox DNS. The current staging wildcard is
`*.sbx-staging.platinum.dev`. Keep sandbox wildcards DNS-only because Caddy on
the sandbox host terminates their TLS.

## Definition of done

For a release or infrastructure change, report these states separately:

1. commit or PR state;
2. branch promotion state;
3. deployment workflow result for the exact SHA;
4. live public API health, manifest, auth-gate, and authenticated smoke;
5. web deployment readiness when the web app changed:
   `bash infra/scripts/web-deploy-status.sh <main|staging|prod>` exits 0;
6. DNS and TLS proof when routing changed.

Preserve unrelated local edits. Use a clean worktree from current `origin/main`
for broad release, security, or infrastructure work.

## Feature evidence (required for every new feature)

A feature PR is not done until it carries `evidence/<pr>-<feature>.json` and
`python3 evidence/check.py --pr <pr> --git` passes. The spec is
[`evidence/README.md`](evidence/README.md). Label the PR `feature`; CI then
refuses it without valid evidence.

- Metrics are measured numbers with a unit, a sample size, a place (`prod`,
  `dev`, `lane`, …) and the exact command or query that produced them. Measure
  the problem before the change and the effect after it.
- At least one test must fail with the change reverted. Run it that way and
  write down what it saw. A test that passes either way proves nothing.
- Every new feature ships a **dynamic test**: a registered giga check,
  `@check("<area>.<what>", "<category>", kind="correctness", cost="light"|"heavy"|"destructive")`
  in a `verify/giga/checks_<area>.py` module, that drives the feature end to
  end against a live API and asserts what a user would see. Name it in
  `tests` with `kind: "giga"` and `id: "verify/giga/checks_<area>.py::<check id>"`. The pre-prod
  gate runs the release's own `verify/giga` on the load lane
  (`GIGA_FROM=candidate`), and the release-gate comment on staging reports it
  on every PR in the release. A feature that cannot run on the lane says why
  in `not_measured` (`what` starting with `dynamic test`). `check.py` refuses
  a new feature with neither (PRs from #2685 on).
- A feature that changes a latency or throughput path also states the metric
  it moves, measured on the lane by the gate (`latency_p50_ms`) or on prod, so
  the release report can show it beside the reference.
- Evals name the commit. For runtime changes (`apps/api/src`, `hosts/`, edge,
  guest), run the pre-prod gate on the PR head and paste
  `python3 evidence/gate_eval.py <run>/metrics.json` into `eval`. Until the gate
  is mandatory, a `live-dev` eval is the minimum, and the missing gate run goes
  in `not_measured` with its reason.
- No placeholders, no hedges ("should work", "probably"), and no "faster" or
  "improved" without the number. `check.py` rejects them.
- Report the evidence file in the PR body. A claim not in the file is not made.
- Read the PR report comment (posted by `tests.yml`'s `gate` job, `evidence/pr_report.py`) before calling a
  PR done: every CI job, the tests each really ran, the evidence and the gate, in one table.


## Agentic PR ownership

Canonical skills live in `.agents/skills/<name>/SKILL.md`; `.claude/skills/<name>`
and `.opencode/skills/<name>` link there. `CLAUDE.md` links to this contract.
Load create-pr for delivery, worktree for setup, testing for CI parity, agent-browser
for media, learnings for incident recall; contributing links the loop. Preserve the
existing platinum-flow-testing skill in `.opencode/skills/` for product journeys.

Agents own an approved task to MERGED with its merge SHA, or CLOSED with a one-line
reason comment (superseded, obsolete, wrong approach, fails the charter). No drafts,
parked PRs or required human review. Respect a person's explicit hold. Decide by
Secure > Reliable > Users happy > Scalable > Profitable; on a tie choose the smaller,
easier-to-undo change. Critical work (Production infrastructure, secrets, access,
money, public wording, irreversible actions) gets no PR: ask first.

Use a feature worktree from origin/main, CI-pinned tools, real test output and an
independent fresh-context review before opening ready into main. Follow the PR template:
Review in 60 seconds first, video and step screenshots for user-visible changes
(including CLI, SDK and API behavior), or `No demo video: code-only change` with commands
and real output. Synthetic media only, frame-checked, uploaded as GitHub attachments.
Behavior ships off by default behind a flag/per-org grant; name its exact Kortix-org
enable call. Existing feature evidence requirements above still apply.

Admit with ready-for-test, enable squash auto-merge (`gh pr merge <pr> --auto --squash`),
watch until merged and fix every failing job. Never bypass gate, force-push, edit the
bench queue or add bench-priority. Managed agents use `$PDEV pr` and the approved
agent-kortix identity helper. No deployment/promotion workflow dispatches or Staging/
Production writes by development agents. Merged is Dev integration, not release proof.
