# Platinum — project memory

Hardware-isolated sandboxes: one Cloud Hypervisor microVM per sandbox, on our own
bare metal. Drop-in for E2B / Daytona / Modal.

## Layout

| path | what |
| --- | --- |
| `apps/api` | control plane (Bun + Hono + drizzle/Postgres) |
| `apps/web` | the live Vercel frontend (Next 16). **There is no `apps/web-next`** |
| `apps/edge` | edge proxy |
| `hosts/host-agent` | per-host Go agent: builds, VM lifecycle, S3/CAS |
| `hosts/invm-agent` | agent **inside** each guest, reached over vsock |
| `infra/` | deploy scripts, env rendering, host install |

## Agents

`engineer` (default — codes, tests, opens PRs) · `kortix` (admin) · `qa` (verification).

## Deploy

- **CP auto-deploys** on push to `main` (blue-green). Nothing to run by hand.
- **Release flow is `main` → `staging` → `prod`, fast-forward only** (AGENTS.md):
  `promote-staging.yml`, then `promote-prod.yml` dispatched from `prod`. A ruleset
  lets **only the promotion deploy key** update `prod`; a direct push or merge
  into `prod` is refused, by people, agent tokens and `GITHUB_TOKEN` alike.
- **Hosts roll MANUALLY**, and only when host/invm-agent code changed:
  `gh workflow run deploy-hosts.yml --ref prod -f environment=Production`
- Vercel tracks `prod`, so the frontend ships on promote too.

Prod: EU CP `root@51.158.243.127`, US CP `root@23.227.187.215`, EU hosts
`ubuntu@51.158.248.121`…`.126` and `.138` (node-7), fast host `45.81.254.124`
(Allen's Redfox box), US host `23.29.127.142`. There is **no shared prod key**
any more (see "Access and keys" below). Read the prod DB on a CP with
`PT_DBURL=$(grep -m1 '^DATABASE_URL=' /etc/platinum.env | cut -d= -f2- | tr -d '"')`.

## Non-obvious things that have burned us

- **Auth cache headers need their own evidence, not a DYNAMIC assumption** (KRTX-3971,
  2026-12-21): the opt-in Giga `meta.private_response_cache` check records the served
  git build, anonymous/invalid/valid `/v1/me` status and cache-policy booleans, plus
  the public `/openapi.json` contrast. It never writes flags/resources or records
  bodies/credentials. Set `meta.private_response_cache: true` in a private Giga
  target config using `key_env: PLATINUM_DEV_API_KEY`, then run
  `GIGA_TARGETS=/workspace/out/cache-targets.json python3 verify/giga/giga.py run --target dev --check meta.private_response_cache --parallel 1 --out /workspace/out/cache-dev.jsonl`.
  Dev run `20261221T223831-4373c7` on `git:c0f253888be9` observed 401/401/200,
  `missing_cache_directives=3`, and public OpenAPI 200 with public caching. All
  three private variants were DYNAMIC. This is a missing-policy baseline, not a
  leak or a remediation claim. Ordinary targets skip the check until opted in;
  `verify/giga/test_private_response_cache.py` tests the real runner/HTTP boundary.
  Runtime cache-header remediation remains separate; no enabled candidate-Dev
  proof is claimed and no release-evidence requirement is bypassed.

- **A webhook retry must read the global writer, not a regional replica** (KRTX-4610,
  2026-12-21): `flags.webhook_create_idempotency` (off) commits its webhook and
  org/key receipt in one global transaction. The 24-hour receipt stores the
  original public fields, not another secret; replay opens the webhook row.
  A deleted hook returns 409 until expiry. `webhooks.idempotency.int.test.ts`
  proves concurrent replay, quota-boundary retries, expiry, commit rollback and
  a regional database with no replica rows. Sandbox/compat shared-namespace
  work remains KRTX-5887: do not wrap a regional commit in a global transaction
  and call that atomic. Production verification is not performed here.

- **Zombie reaper events need their own context** (KRTX-5496, 2026-12-21):
  console breadcrumbs are disabled. The aggregate's `pids`/`reportOnly` cannot
  distinguish idle, aborted-transaction and active/ClientRead backends.
  `flags.db_zombie_evidence` (off) retains up to 20 query-free samples with
  fixed pool labels, ages and outcomes. `db/zombieBackends.test.ts` proves the
  actual Sentry envelope; `db/zombieBackends.int.test.ts` proves Postgres recovery.
  This diagnostic does not establish or fix the stuck-connection root cause.

- **Wait evidence must precede the error** (2026-12-31 Apps investigation):
  an error-triggered snapshot can miss a five-second burst. The default-off
  `flags.db_wait_sampling_until_ms` sampler retains fixed aggregate wait classes
  locally on the region leader; no root cause or Production rollout is claimed.
  TCP close is not immediate backend cancellation: keep collector admission closed
  through the server statement budget before replacing its socket. Enforced by
  `dbWaitSampling.int.test.ts` (real PostgreSQL phase offsets, timeout and recovery).
  See `docs/internal/db-wait-sampling.md` for limits and operator-only activation.

- **`invm-agent` is baked into the rootfs at build time.** Fixing it reaches
  sandboxes only when a template is **rebuilt** — existing boxes keep the old
  agent. Roll hosts so new builds pick it up.
- **`go test` cannot build `cmd/host-agent` on macOS** (`st.Atim` undefined).
  Cross-compile and run it on a host:
  `GOOS=linux GOARCH=amd64 go test -c -o /tmp/x.test ./cmd/host-agent/`
- **podman 4.9 / buildah 1.33 cannot parse Dockerfile heredocs**, and Ubuntu
  noble has no newer podman. The builder expands them itself (`heredoc.go`) —
  don't "simplify" that away.
- **Host binaries are stripped (`-s -w`)**, so `strings` proves nothing about
  what is deployed. Check mtime, or run a real e2e.
- **`host_events` timestamps live in `ts`, not `created_at`.**
- **`sandboxes` has no `updated_at`;** `host_commands` uses `picked_at`, not
  `claimed_at`.
- **The API create field is `template`** (or `templateID`), never `template_id` —
  a wrong key silently falls back to `pt-base` and 404s.
- **The prod `Caddyfile` is hand-maintained** at `/etc/caddy/Caddyfile` and
  drifts from the repo.
- **CP env is rendered from committed dotenvx ciphertext**
  (`apps/api/.env.{dev,prod}`) by `infra/env.sh`; keys live only in `.env.keys`
  and GH secrets.

## Credentials in this project

Secrets are injected into the session sandbox as env vars at boot.

**Env values are NOT duplicated here.** `apps/api/.env.{dev,prod}` are committed
dotenvx CIPHERTEXT; the project holds only the decryption keys, so values can
never drift from the repo:

```sh
cd apps/api
DOTENV_PRIVATE_KEY_PROD=$DOTENV_PRIVATE_KEY_PROD \
  npx @dotenvx/dotenvx get --env-file=.env.prod          # 38 keys, JSON
# ...or _DEV against .env.dev. Package is @dotenvx/dotenvx — plain `dotenvx` 404s.
```

`PLATINUM_DEV_SSH_KEY_B64` is the dev-host key (base64: a PEM does not survive
env injection).

### Access and keys

**There is no shared prod SSH key.** The old one (`SHA256:OPYs…`, formerly
`PLATINUM_PROD_SSH_KEY_B64` here) was retired on 2026-11-03. It is refused on
every box, deleted from Scaleway, and its Kortix secret is gone. Access is now
per person and per lane:

- **people:** each engineer's own key, on the boxes they need. Ask an owner to add
  your public key; never share a private key;
- **CI:** one key per GitHub Environment (`CP_DEPLOY_SSH_KEY`), readable only by
  workflows on that lane's branch;
- **agents in this project hold no prod SSH key.** If a task needs a prod shell,
  ask the user.

**`DOTENV_PRIVATE_KEY_PROD` is production access:** it decrypts `DATABASE_URL`,
`ADMIN_TOKEN`, the S3 keys and every other prod value. kortix.yaml still grants
`secrets: all`, so run `kortix secrets ls` to see what this sandbox actually
holds. Read prod freely; think before you write, and never run a destructive
statement against it without being asked to.

## Security rules (learned 2026-11-03/04)

- **Never put a login private key in an env profile or a project secret.** The
  prod profile is rendered into `/etc/platinum.env` on every CP. Anyone holding
  `DOTENV_PRIVATE_KEY_PROD` can read every value in it, including through Dotenv
  Armor team `kortix`. Keep operator SSH keys on the operator's own machine, or in
  an environment-scoped GitHub secret.
- **A Scaleway project SSH key becomes root on that project's Instances at their
  next boot.** `scw-fetch-ssh-keys` rewrites `/root/.ssh/authorized_keys` on the EU
  CP, the CI-runner app instance and kdrive-1. Add an install key to the project only for the
  install, then delete it. Put permanent keys in `/root/.ssh/instance_keys`.
- **After onboarding a host, list its keys.** Run `ssh-keygen -lf` on root's and
  ubuntu's `authorized_keys` and compare with the fleet. `SHA256:OPYs…` (the old
  shared key) and `SHA256:n3Tz…` (`cp-deploy`, the retired Dev CI key) must never
  appear. node-7 got `cp-deploy` from the installer before #2628.
- **CP ports 3000, 7000 and 8081 refuse everything but loopback** on both CPs
  (`pt-cp-portguard.service`). Call `https://api.platinum.dev` or
  `https://us-east.api.platinum.dev`, never a CP IP on :3000. For a Hivelocity PXE
  install, `systemctl stop pt-cp-portguard` on the US CP, because the installer
  reports to `pxe-report` on :8081, then start it again.
- **Never take identity or role from Better Auth's `getSession()` payload
  alone.** Its 30 s cookie cache is an HMAC keyed by `PT_BAUTH_SECRET` and is read
  without the database, so bind it to its `bauth_session` row (#2609).
- **Nobody is paged until alerting is wired.** `PT_ALERT_WEBHOOK_URL` (CP
  `/etc/platinum/alert.env`) and `PT_ONFAILURE_URL` must point at a live Slack
  webhook. Until then, don't assume anyone was alerted.
- **A host that answers ping but not TCP is usually a network-side problem** (the
  fast host, 2026-11-03). Probe from a CP with `timeout 6 bash -c
  "</dev/tcp/IP/22"`, not from a laptop network that may answer handshakes itself.

## Concurrency limits that exist for a reason

Three gates bound host byte-movers, each added after a real incident:
`archiveGate(2)` (archive + backup), `heavyOpsGate(2)` (downloads, materialize,
restore), `buildGate(2)` — plus a host-wide cap on in-flight S3 PUTs, because
per-upload parallelism multiplied across concurrent uploads and saturated the
NIC. Raising any of them re-opens a storm that has already taken prod down.

## Working agreements

- **Done means a real end-to-end proved the user path.** Merged ≠ done.
- **Prove it in isolation, fix it in isolation.** Reproduce first — a test that
  passes before the fix proves nothing.
- **No warm pools**, ever. The fast path is stateful snapshots forked on demand
  plus ephemeral auto-stop.
- **No invented env-var knobs.** Hardcode a sensible value inline.
- **Commit each tested fix on its own,** with a message that says what broke.
- **Ask "what changed, and when"** on any incident — dated `git log` and row
  timestamps, not just symptoms.
- **Never recursively unlink a template directory CAS is publishing into**
  (KRTX-4556): a held chunk GET reproduced `rename ... ENOENT`. Template
  eviction waits for the writer, then moves the dir to vms-trash; that part is
  behind `flags.template_eviction_serialized` (default off). The revalidation of
  a cached rootfs after the freshness HEAD (inode, size, mtime, ETag) is always
  on. Tests: internal/cas `TestEvictDirDefersDuringMaterializePublication`,
  `TestEvictDuringFreshnessHEAD`; giga `template.delete_during_materialize`.

### 2026-12-08 — stateful warm refresh must project only its config (KRTX-5534)
The Dev egress alert attributed 98.4% (2.532 MB/s) to the baker's full-template
refresh. Template build specifications are not warm configs: a synthetic 1 MB
build_spec made one refresh receive 1,002,516 bytes. Select only the eight
statefulCfgFor input columns. seedBaker.retention.int.test.ts checks measured
driver bytes and preserved capture settings; dbEgress.guard.test.ts freezes the
remaining full-template reads at three. Deployed 24-hour quietness is unverified.

- **A Git clone's exit 128 is not a diagnosis** (KRTX-3840, 2026-12-14): two Dev
  events had no breadcrumbs/extra/build output. Do not suppress that wrapper.
  `flags.git_clone_failure_reason` (default off) adds only a fixed reason tag to
  its existing page; no repo, ref, credential or raw output. Command-boundary
  test: `TestGitFailureReasonAtCommandBoundary`; giga isolated-handler replay:
  `template.git_failure_reason_candidate`. Neither proves the old incident fixed.

### 2026-12-14 — guest heartbeat alerts need probe-time evidence (KRTX-4390)

The `guest_unreachable` event had a count and a SQL instruction, but no affected
probe. The org-scoped Dev sandbox list did not include the fleet-wide affected
guest, and the original Better Stack hash stopped while a newer hash continued
(130 events in seven days). Search the message across all states, not one hash.
`flags.guest_unreachable_evidence` (off by default) attaches at most three
sandbox/host IDs, misses and timestamps, from the same SQL snapshot as the count.
It exports no names, runtime reason or arbitrary metadata and changes no recovery
or paging. Regression: `src/alert-cron-guest-unreachable.int.test.ts` (real
Postgres); transport: `scripts/alert-cron.evidence.test.ts`; lane:
`ops.guest_unreachable_evidence`. The original guest wedge is not yet diagnosed.
## CH death investigations: preserve the grouped event's wait status (KRTX-3466, 2026-12-14)

`watchCHExit` knows the child wait status; `watchCHByPid` can only say recovered/unknown. The synthetic `/commands/complete` used to discard both: `ch_died` had only `synthetic=true`. A seven-day Dev read found 45 grouped CP events and only 11 detailed host messages, all `exit status 0`. The recurring pattern (27 occurrences in three days after PR #4552) was the giga sysrq-o guest power-off: a clean exit status 0 is expected and must stay failed-start/failed cleanup, but is not a crash to page. `cleanExit: true` now rides the completion unconditionally (only an exact boolean true; abnormal exits and re-adopted PIDs omit it), and the CP records that event at warn, which never pages. Host-agent also skips its Sentry `captureErr` for clean exits. `flags.ch_exit_evidence` (default off) still only adds the bounded wait-status text (`chExit`), not guest-controlled ch.log. Enforced by `TestCHDeathCompletionEvidence`, `hosts.ch-exit-evidence.int.test.ts` and `hosts.ch_exit_evidence`; live 24h quiet window remains unverified until rollout.

### 2026-12-21 — refusal pages need aggregate causes, not suppression (KRTX-5495)

Better Stack application 2597178 mixes Dev and Production events. Filter event
`environment` when measuring recurrence: seven days held 7 Dev and 1 Production
`user_denied` events; their extra had no refusal class. An org-scoped `/v1/audit`
empty result cannot establish fleet health. Preserve critical detection.
`flags.user_denied_evidence` (default off) records at most 5 aggregate categories
with status, fixed resource/pool/fallback classes and count from the same SQL
snapshot. No raw action, pool/region name, reason, identity or metadata blob is
exported. Tests: `src/alert-cron-denials.int.test.ts` (real Postgres, red without
change) and `scripts/alert-cron.evidence.test.ts`; lane replay:
`ops.user_denied_evidence`. The original fleet refusal root cause and 24-hour quiet
window remain unverified; this is the missing-evidence slice, not a capacity fix.

- **A shared-volume 503 does not name its metadata cause** (KRTX-5758):
  `flags.sharedfs_metadata_evidence` (off) explicitly captures list/stat
  refusals with fixed outcome/phase/cause labels, elapsed/timeout, attempts,
  endpoint index and safe status/code. No volume/path/endpoint or inherited
  request context is sent. Bounded to one event per operation/outcome/phase
  per minute, with suppression count. `vol/sharedfsEvidence.test.ts` proves
  the real loopback transport with tracing on/off and the volume HTTP error
  adapter; `sharedfsEvidenceCold.test.ts` proves no cold DB import. This is
  refusal evidence, not metad/FDB root-cause or recovery proof. Successful
  HTTP responses whose JSON later fails are outside this diagnostic's scope.

- **Pregrow cleanup must spare active copies** (KRTX-6218): both the stale
  variant sweep and template eviction could unlink a `.grown-*.tmp` between
  guestfs commands. Track active copy paths under the cleanup mutex; let the
  builder remove its own copy, and retain the final template-identity check.
  `TestPregrowCleanupSparesActiveCopy` reproduces both deletion paths and
  verifies eviction does not publish an obsolete variant. The exact Dev
  event's interleaving and post-deploy 24-hour quietness remain unverified.

- **A regional control plane's global-database breaker could stay half-open for
  ever**: `db/breaker.ts` handed back the bare query from `.values()`, so when a
  drizzle select was the half-open trial its outcome was never recorded and every
  later global write was refused against a healthy database. Production us-east
  2026-12-29, about 21:12-23:58 UTC: template builds answered 503 `database
  connection reset`, some creates 500 `.values is not a function` (a refusal was a
  bare rejected promise), both outboxes grew. `platinum_global_db_circuit_open`
  read 0 all along, while `_circuit_refused_total` climbed. A wrapper around a
  lazy query must return itself from every chainable method, and any single-flight
  permit needs an expiry. `src/db/breaker.test.ts` holds both (9 tests red without
  the fix). What broke the link the first time is unverified.

- **A clone consumes its source's snapshot, not its destination's** (KRTX-6421):
  destination busy tracking does not protect source files against source deletion.
  The host regression `TestCloneSnapshotSurvivesConcurrentSourceCleanup` holds
  disk-open and proves source cleanup otherwise removes the active clone disk.
  `flags.snapshot_read_fence` fences clone/restore reads against source cleanup,
  explicit snapshot deletion, orphan cleanup and delayed warm cleanup. Historical
  missing-config causation and the post-deploy 24-hour recurrence check remain
  unverified. Dev snapshot proof was refused by the org's existing snapshot limit;
  never delete unrelated snapshots to make a test fit.
