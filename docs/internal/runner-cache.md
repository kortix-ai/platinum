# Runner cache

GitHub's `actions/cache` service for Runners, served on each host to the runner
VMs placed there. `actions/cache`, `setup-node`/`setup-go`/`setup-python`
`cache:` and BuildKit `type=gha` all speak GitHub's cache protocol to the job's
results URL; pointing that URL at the host keeps cache bytes on the host's NVMe
instead of a round trip to GitHub's storage. No workflow edits.

Code: `apps/runner-cache` (Bun), `apps/api/src/runners/cacheBinding.ts` (the
control plane's side), `infra/systemd/platinum-runner-cache.service`,
`infra/scripts/install-runner-cache.sh`.

## Where it runs and how a VM reaches it

```
 runner VM (guest 10.42.x.y)                         host                                control plane
 ┌──────────────────────────────┐   pt-br0    ┌──────────────────────────────┐  host key  ┌───────────────────────────┐
 │ runner: results URL =        │────────────►│ platinum-runner-cache        │───────────►│ POST /internal/hosts/self/│
 │   http://10.42.0.1:7470/     │  :7470      │  10.42.0.1:7470 (Bun)        │            │   runner-cache/binding    │
 │ actions/cache, setup-*,      │             │  CacheService + blob API     │            │   {ip} -> VM binding      │
 │ BuildKit type=gha            │             │  SQLite + files on NVMe      │            └───────────────────────────┘
 └──────────────────────────────┘             │  other results calls ──────────────► results-receiver.actions.githubusercontent.com
                                              └──────────────────────────────┘
```

- One process per host, a systemd unit next to the edge, run as `platinum`
  from the synced checkout (`/opt/platinum/apps/runner-cache`). It listens
  only on the bridge gateway. Guests reach it through both input chains:
  `pt_guest_in` (host-agent, `PT_GUEST_HOST_TCP_PORTS=7470`, the escape hatch
  that exists for exactly this) and the host's own input chain (one tagged
  rule, re-asserted by the unit's `ExecStartPre`).
- The VM gets no secret and runs no extra daemon. Its results URL is the
  cache; Cache calls are answered here, every other results call (artifacts,
  step summaries) is passed to GitHub's results service unchanged, so one URL
  serves both. The runner reads the URL from `CUSTOM_ACTIONS_RESULTS_URL`:
  the runner image installs a runner build that honours it
  (`apps/api/src/runners/images/options.ts`), and `run-job.sh` writes it into
  the runner's `.env` as `http://<default gateway>:7470/` only once `/healthz`
  answers there, so a dead cache never takes artifacts and logs down with it.
  Upstream `actions/runner` takes the URL from the job message; with it
  (`PT_RUNNER_FLAVOR=upstream`) the cache simply goes unused.

## Who is calling: the VM binding

The cache sees a VM as the source address of its requests on the bridge. The
host's anti-spoof sets pin each TAP to its allocated address
(`hosts/host-agent/internal/l2iso`, `PT_L2_ISOLATION=enforce`, what new hosts
are installed with), so the address names the VM. The cache asks the control
plane, as this host with the host's own key, which runner VM is there
(`cacheBindingFor`):

1. the one running, undeleted sandbox placed on **this host** with that
   `internal_ip` (two, or none: no answer);
2. its `runner_vms` row, in `booting`/`idle`/`busy`;
3. the job the runner took (`runner_jobs`, by job id or runner name) and that
   job's repository (an org's runner takes any of the org's repositories'
   jobs), with GitHub's repository and owner ids from `runner_repos`;
4. the run (`runner_runs`): the event, which the write gate needs.

Answers are cached 10 s. A VM the control plane does not know as a runner, a
host asking about another host's sandbox, or an unreachable control plane
past the cache all mean "unknown VM": every call is a miss, the job runs on.

## Auth and tenancy

Each Twirp call carries the job's `ACTIONS_RUNTIME_TOKEN`. The cache verifies
it (RS256 against the issuer's JWKS) and requires its `repository_id` (and
`repository_owner_id`, when present) to be the binding's. So a call needs both
the right address and that repository's live job token; a spoofed address
alone gets nothing.

Tenancy is `(org_id, repo_id)`: every entry is stored, found, budgeted and
evicted under the Platinum org the VM runs for **and** GitHub's repository id.
Two orgs that both run jobs of one GitHub repository never see each other's
entries; there are no cross-org or cross-repository reads.

Blob URLs are `…/blob/{u|d}/{128-bit id}?exp=…&sig=HMAC(kind|id|org|repo|sandbox|exp)`
and are honoured only for requests from that same sandbox, so a URL copied
to another VM is useless.

## Scopes (GitHub's rules)

- **Read**: the token's `ac` scopes with the read bit, in token order (the
  job's ref, then the PR base, then the default branch). For each: the key
  exact, the key as a prefix (newest first), then each restore key exact and as
  a prefix. Byte-wise and case-sensitive; always filtered on `version`.
- **Write**: the first `ac` scope with the write bit. `refs/pull/*` may always
  write (a PR, fork or not, can only poison its own PR scope, which no branch
  reads). A branch or tag scope also needs the run's event to be one of
  `push, schedule, workflow_dispatch, merge_group, repository_dispatch,
  release`; `pull_request_target`, `workflow_run`, `issue_comment` never write
  shared scopes. Before the run is recorded a branch save waits up to
  `PT_RUNNER_CACHE_BINDING_WAIT_MS`, then fails closed.
- Committed entries are immutable; first finalize wins. Every Twirp answer is
  HTTP 200, failures are `{ok:false}`, so a cache problem is a warning in the
  job log, never a failed step.

## Where bytes live

Local NVMe only, in this slice: `/var/platinum/data/runner-cache`, metadata in
SQLite (WAL), blobs at `blobs/<org>/<repo>/<blob>.bin`. Per repository 25 GB
with PR scopes capped at 30% (a fork can never flush the default branch), 7
days idle, a host-wide cap and a free-space floor (50 GB) under which saves
stop.

Why not the CAS yet: Platinum's CAS (`hosts/host-agent/internal/cas`) is
fixed 1 MiB chunks with a global, cross-tenant dedupe namespace, owned by the
host agent. Cache archives are compressed tarballs (little dedupe across
saves), and a shared chunk namespace needs per-tenant reference accounting
before cache bytes can go in. Sharing entries across hosts through the
existing bucket is the follow-up below.

## The other caches

Next to actions/cache the same process serves four caches the runner image's
scripts use. Each answers only a runner VM, by the same binding (no runtime
token: the VM asks before its job starts, or from tools that send no header),
and is keyed by `(org, GitHub repository id)` like every entry above.

| Prefix | Script in the VM | What it holds |
|---|---|---|
| `/git/v1` | `run-job.git.sh` | one bare mirror per tenant, as a manifest and packs; checkout borrows it as an alternate |
| `/actions/v1` | `run-job.actions.sh` | public action tarballs (shared), a per-tenant manifest of what its jobs used, and the runner's report |
| `/releases/v1` | `run-job.actions.sh`, `release-redirect.cjs` | public release assets of the listed repositories; a miss is a 302 to GitHub |
| `/eslint/v1` | `run-job.eslint.sh`, `eslint-cache.cjs` | per-ref lint result files, written under the same trusted-event rules as actions/cache |

The git mirror is fetched with a token the control plane mints for that one
repository (`POST /internal/hosts/self/runner-cache/git-source`, contents:read),
and only for a repository whose runner VMs ran on this host in the last day.
Which VMs use which cache is the control plane's `runners.caches` (every cache
off by default; `runners/caches.ts`), sent to `run-job.sh` after the JIT config.
A host can take one off with `PT_RUNNER_CACHE_{GIT,ACTIONS,RELEASES,ESLINT}=0`.
The git cache needs `git`, the action cache `git` and `tar` on the host.

## Runtime token check (before turning it on)

Decode one real `ACTIONS_RUNTIME_TOKEN` per event type and pin
`PT_RUNNER_CACHE_JWKS_URL`, `_JWT_ISSUER`, `_JWT_AUDIENCE`. If real tokens
carry no `repository_id`, `PT_RUNNER_CACHE_REQUIRE_REPO_CLAIM=0` (tenancy then
rests on the control plane's binding alone).

## Install on a host

```bash
sudo PT_RUNNER_CACHE_JWKS_URL=… PT_RUNNER_CACHE_JWT_ISSUER=… PT_RUNNER_CACHE_JWT_AUDIENCE=… \
  /opt/platinum/infra/scripts/install-runner-cache.sh
sudo systemctl restart platinum-host-agent     # once: pt_guest_in reads PT_GUEST_HOST_TCP_PORTS at start
curl -s http://10.42.0.1:7470/healthz
```

`deploy-hosts.sh` refreshes and restarts it on every roll of a host where it
is enabled.

## Follow-ups

- Controller: release a reaped VM's upload leases at once instead of at lease expiry.
- Shared tier: committed entries copied to the region's bucket so a key saved
  on one host restores on another (spillover across hosts), and a read-through
  local copy.
- Warming (pre-seeding the default branch's entries on a new host).
- Usage and entries in the Runners dashboard (per-repository hits, bytes).
