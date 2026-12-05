# platinum-gitlab-executor

A [GitLab Runner custom executor](https://docs.gitlab.com/runner/executors/custom.html)
that runs every GitLab CI job in its own Platinum runner VM: a fresh Cloud
Hypervisor micro-VM per job, sized per job, with named caches that persist
between jobs, deleted when the job ends.

```
gitlab-runner ──config──▶ executor ── JSON (builds dir, driver)
              ──prepare─▶ executor ── OIDC exchange / key ─▶ POST /v1/sandboxes {runner:{size,image,caches,ttl_seconds}}
              ──run ×N──▶ executor ── PUT files, POST processes, GET processes/:h/stream (SSE)
              ──cleanup─▶ executor ── POST /v1/sandboxes/:id/runner/finish {success}  (or DELETE)
```

gitlab-runner itself stays on a small host of yours (a VM, a container, a laptop);
only the jobs run on Platinum.

## Install

```bash
cd packages/ci-gitlab
bun install
bun run build        # dist/platinum-gitlab-executor.js (Node >= 20.3, no dependencies)
bun run build:bin    # or self-contained binaries: dist/platinum-gitlab-executor-linux-{x64,arm64}
sudo install -m 0755 dist/platinum-gitlab-executor.js /usr/local/bin/platinum-gitlab-executor
```

Then:

1. Register a runner in GitLab (project or group → Settings → CI/CD → Runners →
   New runner) and copy its `glrt-…` token.
2. Put [`examples/config.toml`](examples/config.toml) in `/etc/gitlab-runner/config.toml`
   with that token.
3. Put [`examples/gitlab-executor.conf`](examples/gitlab-executor.conf) in
   `/etc/platinum/gitlab-executor.conf` (mode 600, owned by the gitlab-runner user)
   with your API key, or set up OIDC below and leave the key out.
4. `gitlab-runner run` (or restart the service).

## Credentials

A job is authenticated one of two ways, never both:

**OIDC (no long-lived key on the runner host).** Create a trust once for the
project (an org admin):

```bash
curl -X POST https://api.platinum.dev/v1/auth/oidc/trusts \
  -H "authorization: Bearer $PT_ADMIN_KEY" -H 'content-type: application/json' -d '{
    "issuer": "https://gitlab.com",
    "audience": "https://api.platinum.dev",
    "subject_pattern": "project_path:my-group/my-project:ref_type:branch:ref:*",
    "scopes": ["sandboxes:*"],
    "ttl_seconds": 7200 }'
```

(the scope names a trust can grant are the API's key scopes; `sandboxes:*` here
is illustrative), and give jobs an id token (self-managed GitLab: use your GitLab URL as the issuer):

```yaml
default:
  id_tokens:
    PLATINUM_ID_TOKEN:
      aud: https://api.platinum.dev
```

`prepare` exchanges the token (`POST /v1/auth/oidc/exchange`) for a short-lived
key scoped by the trust, and every later stage of that job uses that key. The
token variable is `PLATINUM_ID_TOKEN` (rename with `PLATINUM_ID_TOKEN_VAR`).
`CI_JOB_JWT_V2` / `CI_JOB_JWT`, which older GitLab versions put in every job,
are used only when the executor has no key.

A job that brings a token runs with that token only. If the API refuses it, the
job fails (a job failure; a system failure when the API cannot be reached). It
never falls back to `PLATINUM_API_KEY`, since that fallback would let any
project on the runner get past the trust's `subject_pattern`.

**An API key** in `PLATINUM_API_KEY` (or a file named by `PLATINUM_API_KEY_FILE`),
for jobs that bring no token. To require OIDC of every job, configure no key.

## Choosing the VM per job

Job variables (in `.gitlab-ci.yml`):

| Variable | Values | Default |
|---|---|---|
| `PLATINUM_RUNNER_SIZE` | `2vcpu` `4vcpu` `8vcpu` `16vcpu` `32vcpu` (or `2`, `4`, …) | executor's `PLATINUM_RUNNER_SIZE`, else `2vcpu` |
| `PLATINUM_RUNNER_IMAGE` | `ubuntu-2404` `ubuntu-2204` | `ubuntu-2404` |
| `PLATINUM_RUNNER_CACHES` | `none`, or `tag:/path[:size_gb],…` where the executor allows it (`PLATINUM_JOB_CACHES`) | executor's list |
| `PLATINUM_RUNNER_TTL` | seconds, or `90m`, `2h` | the job's GitLab timeout + 15 min, else 1 h (60 s … 24 h) |

```yaml
build:
  variables:
    PLATINUM_RUNNER_SIZE: 8vcpu
    PLATINUM_RUNNER_CACHES: "npm:/ci-cache/npm:20"   # with PLATINUM_JOB_CACHES=project: tag p<project id>.npm
    npm_config_cache: /ci-cache/npm
  script:
    - npm ci && npm run build
```

A cache path cannot be under `/bin` `/boot` `/dev` `/etc` `/lib` `/lib64` `/proc`
`/root` `/run` `/sbin` `/sys` `/usr` or `/var` (the API mounts no volume there):
mount it elsewhere and point the tool at it, as `npm_config_cache` does above.
Two caches cannot share a path or sit one inside the other. These are the
API's own mount rules, checked before the VM is created, so a bad path fails
the job with its reason.

The TTL is a hard lifetime: the VM is deleted at it even if cleanup never ran
(a crashed runner host), so nothing is left running or billed.

## Caches

Each cache is a volume per (organization, tag). Every job mounts its OWN copy
of the latest version at the path, so concurrent jobs never see each other's
writes. At cleanup:

* the job succeeded, its script ran and the promote policy allows it →
  `finish {success: true}`: this job's copy becomes the next version (last writer wins);
* anything else (a failed stage, a cancel, prepare failed, a ref the policy
  does not trust) → `finish {success: false}`: the copy is discarded.

**What is verified about a job.** A job's variables are written by whoever can
push its `.gitlab-ci.yml`, and GitLab lets a job's own variables override the
predefined ones, `CI_PROJECT_PATH_SLUG` and `CI_COMMIT_REF_PROTECTED` among
them. So the executor never trusts them to decide which cache a job gets or
whether it may update it. It trusts only:

* the claims of the job's OIDC token, once the API has accepted that token
  (`project_id`, `project_path`, `ref_protected`);
* `PLATINUM_PROTECTED_RUNNER=1`, set by you for a runner registered in GitLab as
  *protected*, which GitLab only gives jobs from protected branches and tags.
  A job whose verified token says `ref_protected: false` is not protected even
  then: the token outranks the setting.

**Who names the caches.** Your `PLATINUM_RUNNER_CACHES` always applies. A job can
turn caches off with `PLATINUM_RUNNER_CACHES: none`. It can add caches of its
own only when `PLATINUM_JOB_CACHES` allows it:

* `none` (default): a job that lists caches fails, with a message saying why.
* `project`: the job's tags are namespaced under its verified project id
  (`npm` becomes `p43.npm`), so a project can never name another project's
  cache. This needs an OIDC-authenticated job. Under the shared key the job's
  list is refused.
* `any`: a job may name any tag in the organization. Use it only when every
  project that can run on this runner is trusted with every cache.

A job's caches are added to yours (a clashing tag or path fails the job), up to
8 per VM. `{project}` in a tag becomes `p<id>`, the `project_id` of the
verified token (project 43 gets `p43-deps` from `{project}-deps`), so one
executor-wide list gives every project its own cache. It is the id, not the
path slug: GitLab's slug turns every non-alphanumeric into `-`, so `grp/sub/app`
and `grp/sub-app` share one. A job under the shared key, or with a token that
has no `project_id`, has no verified project, so a `{project}` tag fails it: use
OIDC, or name the tag literally on a runner that serves one project.

**Who may update them.** `PLATINUM_CACHE_PROMOTE` (executor only):

* `protected` (default): only a job whose ref is verified as protected, by its
  token's `ref_protected` claim or `PLATINUM_PROTECTED_RUNNER=1`, so a merge
  request cannot poison what `main` builds with. Under the shared key, on a
  runner not marked protected, nothing is promoted, and the job log says so.
* `always`: any successful job. This is the setting for when you trust every
  job on the runner.
* `never`: the caches are read-only.

**Who may read them.** By default every job reads the caches it is given,
protected ref or not: a merge request builds with what `main` promoted but
cannot change it. `PLATINUM_CACHE_UNPROTECTED=none` mounts no caches for a job
whose ref is not verified as protected, for caches that may hold something
only protected jobs should see.

GitLab's own `cache:` keyword is archived by the `gitlab-runner` helper the
executor installs in the VM; it outlives the VM only with a distributed cache
configured in `[runners.cache]` (S3/GCS/Azure), since the VM's `/cache` is
deleted with it. (Not verified against a live gitlab-runner yet.)

## Executor settings

The gitlab-runner service's environment, or the `--config` file (`KEY=VALUE`
lines; the file wins). Jobs cannot change these: a job cannot redirect
`PLATINUM_API_URL` or read the key.

| Setting | Meaning | Default |
|---|---|---|
| `PLATINUM_API_URL` | API origin | `https://api.platinum.dev` |
| `PLATINUM_API_KEY` / `PLATINUM_API_KEY_FILE` | key (see Credentials) | none |
| `PLATINUM_OIDC=0` | never use the job's OIDC token | on |
| `PLATINUM_ID_TOKEN_VAR` | the id_tokens variable to exchange | `PLATINUM_ID_TOKEN` |
| `PLATINUM_RUNNER_SIZE` / `_IMAGE` / `_TTL` | defaults for jobs | see above |
| `PLATINUM_RUNNER_CACHES` | the caches every job mounts | none |
| `PLATINUM_MAX_SIZE` | largest size a job may ask for | `32vcpu` |
| `PLATINUM_CACHE_PROMOTE` | `protected`, `always`, `never` (see Caches) | `protected` |
| `PLATINUM_JOB_CACHES` | what a job's own `PLATINUM_RUNNER_CACHES` may add: `none`, `project`, `any` | `none` |
| `PLATINUM_CACHE_UNPROTECTED` | caches for a job whose ref is not verified as protected: `read` or `none` | `read` |
| `PLATINUM_PROTECTED_RUNNER=1` | this runner is registered as protected in GitLab: every job's ref counts as protected | off |
| `PLATINUM_REGION` | region to create VMs in | the API's default |
| `PLATINUM_TEMPLATE` | run jobs in plain sandboxes from this template (your own image), sized like the runner sizes; no named caches | off |
| `PLATINUM_POOL` | host pool (template mode, or a pool your org is granted) | the API's default |
| `PLATINUM_GITLAB_HELPER_URL` | where the VM downloads the `gitlab-runner` helper (artifacts, `cache:`); `none` to skip | the helper of the same version as the runner driving the job |
| `PLATINUM_START_DOCKER=0` | do not start dockerd in the VM | started when the image has it |
| `PLATINUM_BOOT_TIMEOUT` | seconds `prepare` waits for a VM (it retries while the org is at its runner cap) | `600` |
| `PLATINUM_BUILDS_DIR` / `PLATINUM_CACHE_DIR` | dirs in the VM | `/builds`, `/cache` |
| `PLATINUM_STATE_DIR` | per-job state on the runner host (0700) | `$TMPDIR/platinum-gitlab-executor` |

## How a job runs

* **config** prints the builds/cache dirs and the driver name. It never fails
  on a job's bad variable; `prepare` reports that as a job failure.
* **prepare** creates the VM (`Idempotency-Key` per attempt, so a retried
  create never makes two), waits for `running`, starts dockerd as its own
  managed process, makes the dirs and installs the helper. The VM id and the
  minted key go to a 0600 state file on the runner host.
* **run** (once per GitLab sub-stage: `get_sources`, `step_script`,
  `after_script`, `upload_artifacts_on_success`, …) uploads GitLab's script,
  runs it under bash with the image's baseline environment, and streams its
  stdout/stderr byte-exact (base64 on the wire). A cut stream is resumed from
  the last byte offsets, and the stream's 30-minute cap is reopened, so long
  jobs lose nothing. The script's exit code fails the job
  (`BUILD_FAILURE_EXIT_CODE`, and written to `BUILD_EXIT_CODE_FILE` when
  gitlab-runner provides one: not verified against a live gitlab-runner);
  an API or VM failure is a system failure (`SYSTEM_FAILURE_EXIT_CODE`).
* **cancel / timeout**: gitlab-runner's SIGTERM makes the executor TERM the
  script's process group in the VM, then KILL it after 10 s.
* **cleanup** ends a runner VM with `POST /v1/sandboxes/:id/runner/finish {success}`
  (with or without caches; the API settles the caches and deletes the VM), and
  deletes it directly when finish could not (or in template mode), then removes
  the state file.

Jobs run as root in the VM. Each VM is a separate kernel; nothing is shared
between jobs except the caches you name.

## Development

```bash
bun test          # stages against a mock API that runs the scripts with local bash
bun run typecheck
```
