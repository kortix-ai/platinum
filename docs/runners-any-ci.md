---
icon: Hammer
title: Runners for any CI
description: Start a fresh CI sandbox with one API call, run your build in it, keep its caches when the build passes.
---

A runner is a fresh Ubuntu sandbox sized for CI work. You start one with one API call, run your build in it, and finish it. Caches carry over from one build to the next, and every runner deletes itself at its time limit.

Use runners from any CI system, a script or your own tooling. GitLab CI and Buildkite have ready-made integrations. For GitHub Actions, use [Runners](runners.md) instead: you change one line per job.

## Quickstart

Start a runner, run the build as a [managed process](processes.md), then finish the runner with the result.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const runner = await client.runners.create({ size: "4vcpu" }, { waitForRunning: true });

const build = await runner.sandbox.process.start("git clone https://github.com/acme/app /tmp/app && cd /tmp/app && make test");
let code = 1;
for await (const ev of build.stream()) {
  if (ev.type === "stdout" || ev.type === "stderr") process.stdout.write(ev.text);
  if (ev.type === "exit") code = ev.exit_code;
}
await client.runners.finish(runner.id, { success: code === 0 });
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
runner = client.runners.create(size="4vcpu", wait_for_running=True)

build = runner.sandbox.process.start("git clone https://github.com/acme/app /tmp/app && cd /tmp/app && make test")
code = 1
for ev in build.stream():
    if ev.type in ("stdout", "stderr"):
        print(ev.data, end="")
    if ev.type == "exit":
        code = ev.exit_code
client.runners.finish(runner.id, success=code == 0)
```
```bash
ID=$(pt runner create --size 4vcpu -o json | jq -r .id)
if pt runner run "$ID" "git clone https://github.com/acme/app /tmp/app && cd /tmp/app && make test"; then
  pt runner finish "$ID" --success
else
  pt runner finish "$ID" --failure
fi
```
```curl
ID=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"runner":{"size":"4vcpu"}}' | jq -r .id)

# Run the build with the processes API (POST /v1/sandboxes/$ID/processes), then:
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$ID/runner/finish" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"success":true}'
```

`pt runner run` streams the output and exits with the command's status. `finish` deletes the runner. A runner is an ordinary [sandbox](sandboxes.md), so [processes](processes.md), [files](filesystem.md) and the [terminal](terminal.md) all work in it.

> **Warning:** Run a build as a managed process, not with [`exec`](exec.md). One `exec` call waits about 85 seconds at most.

## Pick a size and image

Pick the size with `size` and the Ubuntu release with `image`.

| Size | vCPU | Memory | Free disk for the build |
| --- | --- | --- | --- |
| `2vcpu` | 2 | 8 GB | 14 GB |
| `4vcpu` | 4 | 16 GB | 28 GB |
| `8vcpu` | 8 | 32 GB | 56 GB |
| `16vcpu` | 16 | 64 GB | 112 GB |
| `32vcpu` | 32 | 128 GB | 150 GB |

`image` is `ubuntu-2404` (the default) or `ubuntu-2204`. Both are the same images that [Runners](runners.md#use-the-tools-in-the-runner-image) use for GitHub Actions jobs.

A runner must also fit your tier's limit for one sandbox. [Check the sizes your tier allows](runners.md#check-the-sizes-your-tier-allows).

## Set a time limit

Set a hard time limit with `ttl_seconds`. When it runs out, Platinum deletes the runner, even if your CI system crashed and never called `finish`.

```ts
const runner = await client.runners.create({ size: "4vcpu", ttl_seconds: 2 * 3600 });
```
```python
runner = client.runners.create(size="4vcpu", ttl_seconds=2 * 3600)
```
```bash
pt runner create --size 4vcpu --ttl 2h
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"runner":{"size":"4vcpu","ttl_seconds":7200}}'
```

The default is 1 hour. The limit can be 60 seconds to 24 hours. The create response gives the end time in `expires_at`.

## Keep caches between builds

Mount a named cache by tag and path. A cache is a disk of your organization, and each runner gets its own copy of it.

```ts
const runner = await client.runners.create({
  size: "4vcpu",
  caches: [{ tag: "npm", path: "/cache/npm", size_gb: 20 }],
});
```
```python
runner = client.runners.create(
    size="4vcpu",
    caches=[{"tag": "npm", "path": "/cache/npm", "size_gb": 20}],
)
```
```bash
pt runner create --size 4vcpu --cache npm:/cache/npm:20
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"runner":{"size":"4vcpu","caches":[{"tag":"npm","path":"/cache/npm","size_gb":20}]}}'
```

Point your tool at the path, for example `npm_config_cache=/cache/npm`. How the runner ends decides what happens to its writes:

| How the runner ends | The cache |
| --- | --- |
| `finish` with `success: true` | The runner's copy becomes the cache's next version |
| `finish` with `success: false` | The copy is discarded. The cache keeps its last version. |
| Deleted without `finish`, or the time limit ran out | The copy is discarded |

Runners that build at the same time never see each other's writes. When two of them pass, the one that finishes last wins. `finish` reports each cache's `outcome`: a copy that did not stop cleanly is discarded, even with `success: true`.

The first runner to use a tag starts with an empty cache of `size_gb` (1 to 1000). A tag is 1 to 63 letters, digits, `.`, `_` or `-`, and starts with a letter or digit. A runner can mount up to 8 caches.

> **Warning:** A cache path can't be under `/bin`, `/boot`, `/dev`, `/etc`, `/lib`, `/lib64`, `/proc`, `/root`, `/run`, `/sbin`, `/sys`, `/usr` or `/var`. Mount it somewhere like `/cache/npm` and point your tool there.

### Manage caches

List your caches, or delete one with every version of it.

```ts
const caches = await client.runners.caches.list();
await client.runners.caches.delete("npm");
```
```python
caches = client.runners.caches.list()
client.runners.caches.delete("npm")
```
```bash
pt runner caches ls
pt runner caches rm npm
```
```curl
curl -sS "$PT_API_URL/v1/runners/caches" -H "Authorization: Bearer $PT_TOKEN"
curl -sS -X DELETE "$PT_API_URL/v1/runners/caches/npm" -H "Authorization: Bearer $PT_TOKEN"
```

## Log in from CI without a key

Trade your CI job's OIDC token for a short-lived Platinum key. No long-lived key sits in your CI settings.

First, an owner or admin creates a trust that says which jobs may log in:

```ts
await client.request("POST", "/v1/auth/oidc/trusts", {
  issuer: "https://gitlab.com",
  audience: "https://api.platinum.dev",
  subject_pattern: "project_path:acme/app:ref_type:branch:ref:*",
  scopes: ["sandboxes:*"],
  ttl_seconds: 7200,
});
```
```python
client.request("POST", "/v1/auth/oidc/trusts", json={
    "issuer": "https://gitlab.com",
    "audience": "https://api.platinum.dev",
    "subject_pattern": "project_path:acme/app:ref_type:branch:ref:*",
    "scopes": ["sandboxes:*"],
    "ttl_seconds": 7200,
})
```
```bash
pt auth oidc trusts create --issuer https://gitlab.com --audience https://api.platinum.dev \
  --subject 'project_path:acme/app:ref_type:branch:ref:*' --scope 'sandboxes:*' --ttl 2h
```
```curl
curl -sS -X POST "$PT_API_URL/v1/auth/oidc/trusts" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{
    "issuer": "https://gitlab.com",
    "audience": "https://api.platinum.dev",
    "subject_pattern": "project_path:acme/app:ref_type:branch:ref:*",
    "scopes": ["sandboxes:*"],
    "ttl_seconds": 7200
  }'
```

`subject_pattern` and each value in `claims` can use `*`. Then the job logs in with its token:

```ts
const client = await Platinum.fromOidc(process.env.PLATINUM_ID_TOKEN!, { url: process.env.PT_API_URL });
```
```python
client = Platinum.from_oidc(os.environ["PLATINUM_ID_TOKEN"], api_url=os.environ["PT_API_URL"])
```
```bash
pt auth oidc exchange --token '$PLATINUM_ID_TOKEN'
```
```curl
curl -sS -X POST "$PT_API_URL/v1/auth/oidc/exchange" \
  -H "Content-Type: application/json" \
  -d "{\"token\":\"$PLATINUM_ID_TOKEN\"}"
# {"api_key":"pt_live_…","expires_at":"…","scopes":["sandboxes:*"],…}
```

The key has only the trust's scopes, and it expires after `ttl_seconds`. Deleting a trust revokes every key it made.

## Use GitLab CI

The Platinum GitLab executor, `platinum-gitlab-executor`, runs each GitLab job on its own runner. `gitlab-runner` stays on a small machine of yours, and only the jobs run on Platinum.

Pick the size per job with a variable:

```yaml
build:
  variables:
    PLATINUM_RUNNER_SIZE: 4vcpu
    npm_config_cache: /cache/npm
  script:
    - npm ci && npm run build
```

| Variable | Values | Default |
| --- | --- | --- |
| `PLATINUM_RUNNER_SIZE` | `2vcpu` to `32vcpu` | The executor's setting, else `2vcpu` |
| `PLATINUM_RUNNER_IMAGE` | `ubuntu-2404`, `ubuntu-2204` | `ubuntu-2404` |
| `PLATINUM_RUNNER_CACHES` | `none` to mount no caches. More `tag:/path[:size_gb]` entries only when the executor's `PLATINUM_JOB_CACHES` allows it. | The executor's list |
| `PLATINUM_RUNNER_TTL` | Seconds, or `90m`, `2h` | The job's timeout plus 15 minutes |

The executor's `PLATINUM_RUNNER_CACHES` setting names the caches every job mounts. By default, only a passed job on a protected branch or tag keeps its cache writes. A failed or cancelled job discards them. To log in with OIDC, give jobs an id token named `PLATINUM_ID_TOKEN`.

## Use Buildkite

The Platinum Buildkite scaler watches a queue and starts one runner per job. Each runner takes exactly one job and is finished when the job ends.

```bash
export PLATINUM_API_KEY=pt_live_...
export BUILDKITE_AGENT_TOKEN=...
export BUILDKITE_API_TOKEN=bkua_...
export BUILDKITE_ORG=acme
platinum-buildkite-scaler --queue platinum --size 4vcpu \
  --cache 'deps-{pipeline}:/cache/deps:20'
```

Then send steps to that queue:

```yaml
steps:
  - label: ":hammer: test"
    command: make test
    agents:
      queue: platinum
```

By default, only a passed job on the pipeline's default branch keeps its cache writes. A pull request build never keeps them. Run one scaler per size, each on its own queue.

## Limits

| Limit | Value |
| --- | --- |
| Live runners | 2 at once by default. Ask support to raise it. |
| Largest size | `4vcpu` by default. Ask support to raise it. Your [tier](runners.md#check-the-sizes-your-tier-allows) also limits it. |
| Live runners, with GitHub Actions runners | 20 at once by default |
| Time limit | 60 seconds to 24 hours. 1 hour by default. |
| Caches per runner | 8 |
| Open cache copies | 64 per organization |
| Platforms | Linux x64 only |

### Errors

| Code | Status | What to do |
| --- | --- | --- |
| `spec_over_tier_cap` | 400 | The size is over your tier's limit for one sandbox. Pick a smaller size. |
| `runner_size_over_cap` | 403 | Pick a smaller size, or ask support to raise the limit |
| `runner_limit_reached` | 429 | Finish or delete a runner, or ask support to raise the limit |
| `runner_limit` | 429 | Your runners and GitHub Actions runners together are at their limit. Finish or delete one. |
| `runner_spawn_rate` | 429 | Too many runners started in the last minute. Retry after `retry_after` seconds. |
| `cache_copies_exhausted` | 429 | Finish or delete runners that mount caches |
| `runner_image_unavailable` | 503 | Retry after `retry_after` seconds |
| `runners_disabled` | 404 | Runners are not turned on for this deployment |

## Billing

A runner is billed as an ordinary [sandbox](sandboxes.md) of its size, per second, with no minimum. Billing runs from the moment it starts until it's deleted, so finish it as soon as the build ends.

By default, every organization gets 3,000 free `2vcpu` runner minutes each calendar month. Platinum gives back what your runners cost, as a credit, up to what 3,000 `2vcpu` minutes cost. See [Billing](billing.md) for rates, and [Runners](runners.md#pick-a-size) for the price per minute of each size.
