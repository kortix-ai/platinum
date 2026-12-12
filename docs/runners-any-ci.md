---
icon: Hammer
title: Runners for any CI
description: Start a fresh CI machine with one API call, run your build on it, keep its caches when the build passes.
---

A runner is a fresh Ubuntu VM sized for CI work. You start one with one API call, run your build on it, and finish it. Caches carry over from one build to the next, and every runner deletes itself at its time limit.

Use runners from any CI system, a script or your own tooling. GitLab CI and Buildkite have ready-made integrations. For GitHub Actions, use [Runners](runners.md) instead: you change one line per job.

## Quickstart

Start a runner, run the build, then finish it.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const runner = await client.runners.create({ size: "4vcpu" }, { waitForRunning: true });

const r = await runner.sandbox.exec(["bash", "-lc", "git clone https://github.com/acme/app && cd app && make test"]);
await client.runners.finish(runner.id, { success: r.exit_code === 0 });
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
runner = client.runners.create(size="4vcpu", wait_for_running=True)

r = runner.sandbox.exec(["bash", "-lc", "git clone https://github.com/acme/app && cd app && make test"])
client.runners.finish(runner.id, success=r.exit_code == 0)
```
```bash
ID=$(pt runner create --size 4vcpu -o json | jq -r .id)
pt runner run $ID "git clone https://github.com/acme/app && cd app && make test"
pt runner finish $ID --success
```

`finish` deletes the runner. A runner is an ordinary [sandbox](sandboxes.md), so [exec](exec.md), [processes](processes.md), [files](filesystem.md) and the [terminal](terminal.md) all work on it.

## Pick a size and image

Pick the size with `size` and the Ubuntu release with `image`.

| Size | vCPU | Memory | Free disk for the build |
| --- | --- | --- | --- |
| `2vcpu` | 2 | 8 GB | 14 GB |
| `4vcpu` | 4 | 16 GB | 28 GB |
| `8vcpu` | 8 | 32 GB | 56 GB |
| `16vcpu` | 16 | 64 GB | 112 GB |
| `32vcpu` | 32 | 128 GB | 150 GB |

`image` is `ubuntu-2404` (the default) or `ubuntu-2204`. Both are the same images that [Runners](runners.md) use for GitHub Actions jobs.

## Set a time limit

Every runner has a hard time limit. When it runs out, Platinum deletes the runner, even if your CI system crashed and never called `finish`.

```ts
const runner = await client.runners.create({ size: "8vcpu", ttl_seconds: 2 * 3600 });
```
```python
runner = client.runners.create(size="8vcpu", ttl_seconds=2 * 3600)
```
```bash
pt runner create --size 8vcpu --ttl 2h
```

The default is 1 hour. The limit can be 60 seconds to 24 hours. The create response says when the runner ends in `expires_at`.

## Keep caches between builds

A cache is a named disk that each runner gets its own copy of. Mount one by tag and path.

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

Point your tool at the path, for example `npm_config_cache=/cache/npm`. What happens to the runner's writes depends on how it ends:

| How the runner ends | The cache |
| --- | --- |
| `finish` with `success: true` | The runner's copy becomes the cache's next version |
| `finish` with `success: false` | The copy is thrown away. The cache keeps its last version. |
| Deleted without `finish`, or the time limit ran out | The copy is thrown away |

Runners that build at the same time never see each other's writes. When two of them pass, the one that finishes last wins.

The first runner to use a tag starts with an empty cache, made at `size_gb` (1 to 1000). A runner can mount up to 8 caches.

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

## Log in from CI without a key

Your CI job can trade its own OIDC token for a short-lived Platinum key. No long-lived key sits in your CI settings.

First, an owner or admin creates a trust that says which jobs may log in:

```bash
curl -X POST "$PT_API_URL/v1/auth/oidc/trusts" \
  -H "authorization: Bearer $PT_TOKEN" -H "content-type: application/json" \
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
pt auth oidc exchange "$PLATINUM_ID_TOKEN"
```

The key only has the trust's scopes, and it expires after `ttl_seconds`. Deleting a trust revokes every key it made.

## Use GitLab CI

The Platinum GitLab executor runs each GitLab job on its own runner. `gitlab-runner` stays on a small machine of yours, and only the jobs run on Platinum.

Pick the machine per job with variables:

```yaml
build:
  variables:
    PLATINUM_RUNNER_SIZE: 8vcpu
    PLATINUM_RUNNER_CACHES: "npm:/cache/npm:20"
    npm_config_cache: /cache/npm
  script:
    - npm ci && npm run build
```

| Variable | Values | Default |
| --- | --- | --- |
| `PLATINUM_RUNNER_SIZE` | `2vcpu` to `32vcpu` | `2vcpu` |
| `PLATINUM_RUNNER_IMAGE` | `ubuntu-2404`, `ubuntu-2204` | `ubuntu-2404` |
| `PLATINUM_RUNNER_CACHES` | `none`, or `tag:/path[:size_gb]`, comma-separated | The executor's list |
| `PLATINUM_RUNNER_TTL` | Seconds, or `90m`, `2h` | The job's timeout plus 15 minutes |

A job that passes keeps its cache writes. A failed or cancelled job throws them away. To log in with OIDC, give jobs an id token named `PLATINUM_ID_TOKEN`.

## Use Buildkite

The Platinum Buildkite scaler watches a queue and starts one runner per job. Each runner takes exactly one job and is finished when the job ends.

```bash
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

By default, only a passed job on a protected branch keeps its cache writes. Run one scaler per size, each on its own queue.

## Limits

| Limit | Value |
| --- | --- |
| Live runners | 2 at once for a new organization. Ask support to raise it. |
| Largest size | `4vcpu` for a new organization. Ask support to raise it. |
| Time limit | 60 seconds to 24 hours. 1 hour by default. |
| Caches per runner | 8 |
| Open cache copies | 64 per organization |
| Platforms | Linux x64 only |

### Errors

| Code | Status | What to do |
| --- | --- | --- |
| `runner_limit_reached` | 429 | Finish or delete a runner, or ask support to raise the limit |
| `runner_size_over_cap` | 403 | Pick a smaller size, or ask support to raise the limit |
| `runner_spawn_rate` | 429 | Too many runners started in the last minute. Retry after `retry_after` seconds. |
| `cache_copies_exhausted` | 429 | Finish or delete runners that mount caches |
| `runner_image_unavailable` | 503 | Retry after `retry_after` seconds |
| `runners_disabled` | 404 | Runners are not turned on for this deployment |

## Billing

A runner is billed as an ordinary [sandbox](sandboxes.md) of its size, per second, with no minimum. It's billed from the moment it starts until it's deleted, so finish it as soon as the build ends.

By default, every organization gets 3,000 free `2vcpu` runner minutes each month. Platinum gives back what your runners cost, as a credit, up to what 3,000 `2vcpu` minutes cost. See [Billing](billing.md) for rates.
