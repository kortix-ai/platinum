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
  `/healthz` is 200 only while the cache can pass those calls on: with no
  results upstream, or GitHub's results service unreachable from the host, it
  is 503 and jobs talk to GitHub directly (and skip the cache).
  Upstream `actions/runner` takes the URL from the job message; with it
  (`PT_RUNNER_FLAVOR=upstream`) the cache simply goes unused.

### Over vsock (preferred when available)

The bridge path goes through the guest NIC, and every guest NIC carries the
host's per-VM speed cap (`PT_VM_NET_MBPS`, `vm_ratelimit.go`). That cap is for
the uplink, but it also throttles cache bytes that never leave the host: on
the rig (500 Mb/s cap) a 276 MiB `actions/cache` archive downloaded at
63 MB/s. So a runner VM reaches the cache over its vsock device, which has no
limiter:

```
 job ──► http://<VM address>:7470/ ── socat ──► vsock CID 2 :18060
     ──► CH ──► <jail>/vsock.sock_18060 (host-agent, internal/rcrelay)
     ──► /var/platinum/data/runner-cache/relay.sock (this service)
```

- `run-job.sh` starts `socat` from the VM's own address (so container jobs
  reach it too) to vsock port 18060, and uses that URL only once `/healthz`
  answers through it; otherwise the bridge, as above. `CI_RUNNER_CACHE_VSOCK=0`
  keeps a job on the bridge.
- The host agent serves `<jail>/vsock.sock_18060` for every VM on a host
  whose cache has its relay socket (`PT_RUNNER_CACHE_RELAY_SOCKET`, default
  `/var/platinum/data/runner-cache/relay.sock`, `0` turns it off on either
  side) and whose `pt_guest_in` lets guests open the cache's port
  (`PT_GUEST_HOST_TCP_PORTS` holds `PT_RUNNER_CACHE_PORT`, default 7470, or
  `PT_GUEST_INPUT=audit`). The relay is another way to the same host service,
  so it opens it to no guest the bridge path keeps out. It passes each HTTP request to the relay socket with the VM's guest
  address in `X-Platinum-Guest-Ip`, replacing any the guest sent, at most 64
  connections per VM.
- The host's firewall decides for the relay too. pt_guest_in is one of several
  chains the bridge connection crosses: the host's own `inet platinum_filter input`
  (01-bootstrap.sh; this installer's `--firewall` adds the cache rule to it),
  iptables-nft's raw and mangle `PREROUTING`, and any chain an operator adds
  see it as well, and any of them can drop it. The agent reads the live ruleset
  (`nft -j list ruleset`) and serves a VM's relay only when every IPv4 base
  chain on the path would admit that VM's new TCP connection to
  `10.42.0.1:<cache port>` on `pt-br0`: ip and inet chains on prerouting and
  input, netdev and inet chains on the bridge's ingress
  (`internal/rcrelay/fwpolicy.go`). Whatever it cannot evaluate (a named set,
  an `xt` match, a `fib` lookup) counts as a possible drop, and a mark that a
  rule on the path may set is unknown from then on, so the answer errs
  towards "no relay" and the job falls back to the bridge. Not read: the
  bridge family (pt_l2_v1's anti-spoofing, which drops only forged sources),
  the parameters of `xt` targets (an xt `CONNMARK` that sets the ct mark is
  not visible), and where a prerouting DNAT sends the connection. The ruleset is
  re-read on every 60 s reconcile: a relay the firewall now denies is closed.
  The agent logs each change of decision with the chain that denies.
- The relay's upstream pool has one key whatever `Host` the guest sends (the
  cache still sees that `Host`, for its blob URLs), keeps at most 8 idle
  connections (2 MiB of buffers each) and never more than 64 open, and is
  closed with the VM's relay.
- The cache believes that header on the relay socket only (mode 0600, the
  host agent is its only client); on the bridge listener the TCP peer is the
  VM, as before. Binding, tokens, tenancy and blob signatures are unchanged.
- Measured on the rig (2 vCPU runner VM, 500 Mb/s NIC cap): a 289 MB blob
  in 0.35-0.39 s instead of 3.7-4.6 s; `actions/cache` save of a Go
  module + build cache 5.1 s to 1.6 s, restore 6.0 s to 3.9 s.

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
before cache bytes can go in.

### The S3 tier (optional)

With `PT_RUNNER_CACHE_S3_ENDPOINT`, `_BUCKET`, `_ACCESS_KEY` and `_SECRET_KEY`
all set (`infra/runner-cache.env.example`), committed entries are also kept in
a bucket (`src/s3.ts`, `src/replicate.ts`). Unset, nothing changes: no extra
columns, no background work, the disk is the only copy.

- **Upload queue.** Every entry committed on this host is copied in the
  background: the blob to `blobs/<org>/<repo>/<blob>.bin`, then an index object
  at `index/<org>/<repo>/<h(scope)>/<h(version)>/<blob>.json` (key, size,
  sha256, trust). The queue is the SQLite rows with `s3_at` NULL, so it
  survives a restart; failures back off 1 s to 5 min, jittered. An upload is
  verified by the ETag S3 reports for exactly those bytes. Turning S3 on for a
  host with entries queues them all.
- **Cross-host lookups.** A lookup step that finds nothing in this host's
  SQLite lists the tenant's index directory for that scope and version, takes
  in the entries it has no row for, and looks again. The path carries the org
  and the repository, so another tenant's entries are never listed.
- **Fills.** A hit whose bytes are not on this disk streams from S3 into a
  temp file once (single flight per blob); every download of it reads that
  file as it grows. The sha256 recorded at upload is checked before the last
  byte is served; a missing or corrupt object drops the entry here and in S3.
- **Disk.** With S3, `PT_RUNNER_CACHE_MAX_TOTAL_GB` (or `_S3_LOCAL_MAX_GB`)
  bounds local copies instead of entries: the oldest-used copies of entries
  already in S3 go, never one whose only copy is here. The per-repository
  budget and idle eviction still drop rows, on this host only: the S3 copy
  stays for other hosts (and this one, through the index).
- **S3 retention.** A hit re-writes the entry's index object at most once a
  day, so its LastModified is its last use on any host. Every
  `PT_RUNNER_CACHE_S3_SWEEP_H` hours each host removes index objects (and
  their blobs) older than `PT_RUNNER_CACHE_S3_RETENTION_DAYS` (default: the
  local retention), and blobs with no index object older than an hour.
- **Metrics.** `runner_cache_s3_pending_entries` / `_bytes` /
  `_oldest_age_seconds`: what this host would lose if it died now.

## The other caches

Next to actions/cache the same process serves four caches the runner image's
scripts use. Each answers only a runner VM, by the same binding (no runtime
token: the VM asks before its job starts, or from tools that send no header),
and is keyed by `(org, GitHub repository id)` like every entry above.

| Prefix | Script in the VM | What it holds |
|---|---|---|
| `/git/v1` | `run-job.git.sh` | one bare mirror per tenant (its default branch alone), as a manifest and packs, served during the job's checkout to a token that can read it; checkout borrows it as an alternate |
| `/actions/v1` | `run-job.actions.sh` | public action tarballs (shared), a per-tenant manifest of what its jobs used, and the runner's report |
| `/releases/v1` | `run-job.actions.sh`, `release-redirect.cjs` | public release assets of the listed repositories; a miss is a 302 to GitHub |
| `/eslint/v1` | `run-job.eslint.sh`, `eslint-cache.cjs` | per-ref lint result files, written under the same trusted-event rules as actions/cache |

The git mirror is fetched with a token the control plane mints for that one
repository (`POST /internal/hosts/self/runner-cache/git-source`, contents:read),
and only for a repository whose runner VMs ran (or took a job of it) on this
host in the last day. It holds the repository's default branch alone (the
`defaultBranch` the control plane returns; unknown: no mirror): no other branch
and no tag. The job's own ref comes from GitHub in its checkout, with the job's
token. A mirror an earlier version made with every branch and tag is cut to
the default branch at its next refresh and repacked, so the other refs'
objects are gone too, and it is not served before that.

Who gets it, and when (`src/server.ts`, `src/checkout.ts`):

- Never at boot, nor when the job starts. `run-job.git.sh` gives the runner a
  git template whose `core.alternateRefsCommand` is its `on-fetch.sh`, which git
  runs when a fetch in a repository made from the template negotiates. It asks
  the cache only when that fetch is of the job's own repository
  (`remote.origin.url` is `$GITHUB_SERVER_URL/$GITHUB_REPOSITORY`) and carries a
  token (actions/checkout's `http.<server>/.extraheader`): that is, during the
  job's checkout. It names `GITHUB_REPOSITORY_ID` (`?repo=`) and forwards the
  token in `x-ci-git-authorization`.
- The cache serves only a VM whose binding's job (GitHub's webhook naming this
  runner) is of that repository, waiting up to `PT_RUNNER_CACHE_BINDING_WAIT_MS`
  for the webhook. Repository-scoped and organization runners are treated alike.
- And only when GitHub says the checkout's token can read that repository: the
  cache asks for the repository's git ref advertisement
  (`<upstream>/<owner>/<name>.git/info/refs?service=git-upload-pack`) with it,
  which answers 200 only to a token with contents: read. A job whose workflow
  gives its token no contents permission gets nothing. The job's token
  permissions are not in GitHub's webhook or anything the control plane
  records; they reach only the runner, inside the VM, which is why the token
  itself is checked. No token, a token that cannot, no answer, or a host with
  no way to check: no mirror (403). The answer is kept for 30 minutes per (VM,
  job, repository, token), and a job may try at most 4 tokens.

The download is on the checkout's clock, so `on-fetch.sh` gives up after
`CI_GIT_JOB_WAIT_S` (default 30 s) and takes a mirror only when its download,
the bytes of every file the manifest lists (each pack and its index), is
within the bound of the path it comes over. Where run-job.sh reaches the cache
over the host's vsock relay (that is then the job's cache URL), it asks there
first, up to `CI_GIT_JOB_MAX_DOWNLOAD_MB` (default 4096), past the NIC's speed
cap. Over the bridge, the bound is `CI_GIT_JOB_BRIDGE_MAX_DOWNLOAD_MB` (default
1024): at the NIC cap a bigger mirror takes longer than the checkout it saves.
A relay that does not answer (no connection, or its 502) sends it to the
bridge, within the same wait. A 4xx from the cache (no job of that repository,
a token that cannot read it, no mirror) is an answer, and the bridge is not
asked again. Without the relay (a host agent or runner image without it), the
bridge is the only path, as before. A VM gets `CI_GIT_MIRROR` (`1` for a
repository-scoped runner, `job` for an organization's, handled alike) only when
the `git` lists name its repository (an organization runner: one of its org's
repositories or owners), or, with no lists, always; in auto mode, when the
repository (or org) is busy.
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
- S3 tier: a per-repository budget in the bucket (it is bounded by retention
  only), and one host at a time running the S3 sweep.
- Warming (pre-seeding the default branch's entries on a new host).
- Usage and entries in the Runners dashboard (per-repository hits, bytes).
