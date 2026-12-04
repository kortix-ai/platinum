# Platinum runners for Buildkite

`platinum-buildkite-scaler` watches a Buildkite queue and, for every job on it,
starts a fresh Platinum runner VM that runs `buildkite-agent` for exactly that
one job, then finishes the VM. No VM is reused between jobs; nothing persists
except the named caches you opt into.

```
Buildkite queue ──(poll)──► scaler ──POST /v1/sandboxes {runner:{…}}──► runner VM
                                    ──POST /:id/processes  (agent)──►   buildkite-agent start --acquire-job <id>
                                    ◄──GET /:id/processes/:h (exit)──   job's exit status
                                    ──POST /:id/runner/finish {success}──► caches promoted (passed job of a protected
                                                                           branch) or discarded, VM deleted
```

The scaler is a single process with no dependencies. Run it anywhere that can
reach both the Buildkite API and the Platinum API: a small VM, a container, a
systemd unit, or a long-lived Platinum sandbox.

## Quick start

```bash
export PLATINUM_API_KEY=pt_...            # org API key
export BUILDKITE_AGENT_TOKEN=...          # Agents → Reveal agent token
export BUILDKITE_API_TOKEN=bkua_...       # API access token with read_builds
export BUILDKITE_ORG=my-org               # organization slug

npx @platinum-dev/ci-buildkite --queue platinum --size 4vcpu
# or: bun packages/ci-buildkite/src/cli.ts …
# or: a single binary: bun run build:binary → dist/platinum-buildkite-scaler
```

Then target the queue from a pipeline:

```yaml
steps:
  - label: ":hammer: test"
    command: make test
    agents:
      queue: platinum
```

## Two modes

| | **acquire** (default when `BUILDKITE_API_TOKEN` is set) | **metrics** (agent token only) |
|---|---|---|
| Reads | REST `GET /v2/organizations/:org/builds` (scheduled jobs) | Agent `GET /v3/metrics/queue?name=:queue` (counts) |
| VM per | each scheduled job id | each scheduled job not covered by an idle or booting agent |
| Agent runs | `start --acquire-job <id> --reflect-exit-status` | `start --disconnect-after-job --disconnect-after-idle-timeout 60` |
| Idle VMs | never | possible for up to `--idle-timeout` when another agent took the job |
| `{pipeline}` in cache tags | yes | no (the VM does not know its job in advance) |
| Cache promotion (`--cache-promote protected`, the default) | passed jobs of protected branches | never (the scaler does not know which build a VM ran) |
| Jobs asking for other tags | skipped (each rule must match the VM's agent tags) | counted (the metrics are per queue) |

To serve several sizes, run one scaler per size on its own queue (or with
`--tag`s that jobs select on, in acquire mode).

Acquire mode is the better fit: each VM is told exactly which job to take, so a
job is never served twice by the scaler and no VM waits around. A job that
another agent took first makes the VM's agent exit with code 27; the VM is
finished (caches discarded) and the job is not retried. A job that is locked
(code 28) is retried after `--retry-cooldown`.

## Job outcome and caches

The VM's agent exits with the job's own exit status (acquire mode uses
`--reflect-exit-status`; both modes also record it with a `pre-exit` agent hook,
because in metrics mode the agent exits 0 even when the job fails). The scaler
then calls `POST /v1/sandboxes/:id/runner/finish`:

| Outcome | `success` | Caches |
|---|---|---|
| job passed (exit 0), build trusted by `--cache-promote` | `true` | this VM's forks become the next cache version |
| job passed, build not trusted (see below) | `false` | discarded |
| job failed / cancelled | `false` | discarded |
| job taken by another agent, locked, or agent idled out | `false` | discarded |
| agent install or start failed, VM timed out | `false` | discarded |

If `finish` fails, the scaler deletes the VM (discarding the forks). If the
scaler itself dies, every VM still has a hard lifetime (`--ttl`) after which
the API deletes it, so nothing leaks. With `--state-file`, a restarted scaler
picks up the VMs the previous run started and finishes them properly.

### Named caches

```bash
--cache 'deps-{pipeline}:/cache/deps:20' \
--cache 'git-mirrors:/cache/git-mirrors:10' \
--agent-env BUILDKITE_GIT_MIRRORS_PATH=/cache/git-mirrors
```

`tag:/path[:size_gb]`, at most 8. Each VM mounts its own fork of the latest
version of the tag at `path`. `{pipeline}` and `{queue}` are filled per job; a
filled tag longer than the API's 63 characters is shortened and ends in a hash
of the full tag, so two pipelines never share a cache by accident. The second
example points the agent's git mirrors at a cache, so checkouts after the first
one fetch only new objects.

The API mounts no volume under `/bin /boot /dev /etc /lib /lib64 /proc /root
/run /sbin /sys /usr /var`, so the scaler refuses such a path at startup; mount
the cache elsewhere and point the tool at it (`npm_config_cache`, `GOMODCACHE`,
...). Manage caches with `GET /v1/runners/caches` and
`DELETE /v1/runners/caches/:tag` (or `pt runner caches ls|rm`).

### Who may write a cache

Caches belong to the Platinum organization and are keyed by tag only. The
cache list is the operator's: it comes from the scaler's own flags, and
nothing in a pipeline or a job can add, replace or rename a cache. Every job
the scaler serves reads the caches it is given; what limits the damage a job can
do is who may write them back:

| `--cache-promote` | A passed job promotes its caches when |
|---|---|
| `protected` (default) | acquire mode, the build is not a pull request build, a `--protected-source` made it (default: a webhook, a schedule, the UI or the REST API), and its branch matches a `--protected-branch` glob (default: the pipeline's default branch) |
| `always` | always: any branch, pull requests from forks included |
| `never` | never; caches are read-only |

The decision is made when the VM starts, from the Buildkite REST listing of the
job's build (`branch`, `pull_request`, `source`, `pipeline.default_branch`),
and saved in the state file with the VM. Nothing inside the VM can change it. A
build whose listing lacks any of these fields does not promote, nor does a job
whose build has no pipeline slug when a tag uses `{pipeline}`.

A job can make a new build of any branch and commit with a trigger step
(`buildkite-agent pipeline upload`), so a pull request's job could make a
build that is not a pull request build and is on the default branch. Such a
build's `source` is `trigger_job`, which `protected` does not trust unless you
add it with `--protected-source trigger_job` (and every source you trust must
be listed: the flag replaces the default). In metrics mode the scaler
does not know which build a VM ran, so `protected` promotes nothing; the
scaler says so at startup.

Anyone who can create a build of a protected branch on the pipeline (a push,
the Buildkite UI or API) can write its caches, as with any CI cache. A tag
without `{pipeline}` is shared by every pipeline on the queue: use one only
for content every such pipeline may read and write.

## Configuration

Every flag has an environment equivalent (`--help` lists them all).

| Flag | Env | Default |
|---|---|---|
| `--platinum-key` | `PLATINUM_API_KEY` | required |
| `--platinum-url` | `PLATINUM_API_URL` | `https://api.platinum.dev` |
| `--agent-token` | `BUILDKITE_AGENT_TOKEN` | required |
| `--api-token` / `--org` | `BUILDKITE_API_TOKEN` / `BUILDKITE_ORG` | unset → metrics mode |
| `--queue` | `BUILDKITE_QUEUE` | `platinum` |
| `--size` | `PT_BK_SIZE` | `4vcpu` (`2vcpu`…`32vcpu`) |
| `--image` | `PT_BK_IMAGE` | `ubuntu-2404` (or `ubuntu-2204`) |
| `--cache` | `PT_BK_CACHES` (comma-separated) | none; at most 8 |
| `--cache-promote` | `PT_BK_CACHE_PROMOTE` | `protected` (`protected`, `always` or `never`) |
| `--protected-branch` | `PT_BK_PROTECTED_BRANCHES` (comma-separated) | the pipeline's default branch; `*` matches anything |
| `--protected-source` | `PT_BK_PROTECTED_SOURCES` (comma-separated) | `webhook,schedule,ui,api` (also `trigger_job`) |
| `--ttl` | `PT_BK_TTL` | `1h` (60 s to 24 h); the agent is killed 60 s before it |
| `--max-runners` | `PT_BK_MAX_RUNNERS` | `4` |
| `--poll-interval` | `PT_BK_POLL_INTERVAL` | `5s` |
| `--tag` | `PT_BK_AGENT_TAGS` | none; `queue=`, `platinum=true`, `platinum-size=`, `platinum-image=` are always set |
| `--agent-env` | `PT_BK_AGENT_ENV` | none |
| `--agent-version` | `PT_BK_AGENT_VERSION` | `4.11.0`, installed only if the image has no `buildkite-agent` |
| `--ssh-key` | `PT_BK_SSH_KEYS` (newline-separated) | none; added to each VM for `pt runner ssh` |
| `--state-file` | `PT_BK_STATE_FILE` | none |
| `--once` | `PT_BK_ONCE` | one pass, wait for its VMs, exit (useful from cron or a test) |
| `--no-drain` | `PT_BK_NO_DRAIN` | on SIGTERM, exit without waiting for in-flight jobs |

`--max-runners` is the scaler's own limit. The Platinum org's runner caps
(concurrent runners, vCPU per VM, credit) still apply; a refused create is
logged and the job is tried again on a later pass.

`examples/` has a systemd unit, an env file and a pipeline.

## Security notes

- The agent registration token is passed to the VM in the agent process's
  environment, never in its argv. Jobs themselves get the agent's per-session
  access token, as on any Buildkite agent, not the registration token.
- The scaler needs a Platinum API key that can create sandboxes. Jobs inside
  the VM do not get it. To call Platinum from a job, mint a short-lived key from
  the job's OIDC token:
  `pt auth oidc exchange --token "$(buildkite-agent oidc request-token --audience https://api.platinum.dev)"`
  (needs an OIDC trust for `https://agent.buildkite.com` on the org).
- Each VM is deleted after one job; a job cannot see another job's files except
  through a cache it was given. Only passed jobs of protected branches write
  caches back by default (see [Who may write a cache](#who-may-write-a-cache)).

## Development

```bash
cd packages/ci-buildkite
bun install
bun test             # mock Buildkite + mock Platinum API; runs the real bootstrap script under bash
bun run typecheck
bun run build        # dist/scaler.js (node >= 18)
```
