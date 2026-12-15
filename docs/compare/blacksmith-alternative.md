---
title: "Blacksmith alternatives for GitHub Actions runners"
sidebarTitle: vs Blacksmith
description: "Compare Platinum and Blacksmith GitHub Actions runners: price per minute, billing, platforms, sticky disk caches, debugging and self-hosting."
---

Platinum is a Blacksmith alternative for Linux x64 GitHub Actions jobs. It costs less per minute at every matching size, and bills by the second.

Stay on Blacksmith when you need macOS, ARM or Windows runners. Platinum runs Linux x64 only.

## Switch a job

Both products take a label of the same shape, so a job moves by editing one line:

```yaml
jobs:
  build:
    runs-on: platinum-4vcpu-ubuntu-2404   # was: blacksmith-4vcpu-ubuntu-2404
    steps:
      - uses: actions/checkout@v4
      - run: make test
```

Platinum takes `2404` and `2204` releases only. Blacksmith also lists `ubuntu-2604` labels ([instance types](https://docs.blacksmith.sh/blacksmith-runners/overview), checked December 2026). Map a `2604` label to `2404` and test the job.

## Compare the price per minute

Both products give x64 Linux runners 4 GB of memory per vCPU. Prices are USD per minute.

| vCPU | Memory | Platinum | Blacksmith | GitHub larger runner |
|---|---|---|---|---|
| 2 | 8 GB | 0.00252 | 0.004 | 0.006 |
| 4 | 16 GB | 0.00504 | 0.008 | 0.012 |
| 8 | 32 GB | 0.01008 | 0.016 | 0.022 |
| 16 | 64 GB | 0.02016 | 0.032 | 0.042 |
| 32 | 128 GB | 0.04032 | 0.064 | 0.082 |

Platinum prices come from [Runners](../runners.md#pick-a-size), and its disk and egress bill on top. Blacksmith prices come from its [pricing page](https://www.blacksmith.sh/pricing) (checked December 2026). GitHub prices come from its [runner pricing](https://docs.github.com/en/billing/reference/actions-runner-pricing) (checked December 2026).

Blacksmith gives 3,000 free x64 2 vCPU minutes a month per organization ([instance types](https://docs.blacksmith.sh/blacksmith-runners/overview), checked December 2026). It also offers 40% off for jobs that can wait up to 24 hours to start. Platinum has neither. Platinum's GitHub Actions labels need [tier t2](../runners.md#check-the-sizes-your-tier-allows), reached after $25 of paid credit.

## Compare how jobs run

| Requirement | Platinum | Blacksmith |
|---|---|---|
| Isolate each job | A fresh [sandbox](../runners.md), an isolated microVM, deleted when the job ends | Ephemeral Firecracker microVMs for Linux and Windows ([docs](https://docs.blacksmith.sh/blacksmith-runners/overview), checked December 2026) |
| Bill a job | [Per second, no minimum](../runners.md#billing), including boot and the wait for a job | Billing granularity is not stated on the [pricing page](https://www.blacksmith.sh/pricing) (checked December 2026) |
| Run on other platforms | [Linux x64 only](../runners.md#limits) | ARM, Windows in public beta, and macOS on Apple M4 ([docs](https://docs.blacksmith.sh/blacksmith-runners/overview), checked December 2026) |
| Run many jobs at once | [20 live runners by default](../runners.md#limits) | No limit on jobs or vCPUs ([docs](https://docs.blacksmith.sh/blacksmith-runners/overview), checked December 2026) |
| Debug a failed job | Keep the failed sandbox and [open a root shell](../runners.md#debug-a-failed-job) for up to an hour | Not compared here |
| Run outside GitHub | [GitLab CI, Buildkite, or one API call](../runners-any-ci.md) | Not compared here |
| Self-host | [Run the whole platform on your machines](../self-hosting/index.md) | Not offered on the pages checked |

## Keep Docker caches

Both products keep Docker layer caches on a sticky disk. Platinum's `setup-docker-builder` action shares its name with Blacksmith's, and needs no cache key:

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: kortix-ai/platinum/actions/setup-docker-builder@main
  - uses: kortix-ai/platinum/actions/build-push-action@main
    with:
      tags: ghcr.io/acme/app:latest
      push: true
```

Turn the sticky disk on per repository first, as [Runners](../runners.md#keep-build-caches-on-a-sticky-disk) shows. The rules for writing the cache differ:

| Cache behavior | Platinum | Blacksmith |
|---|---|---|
| Which jobs write | A passing job on the default branch, from a push, schedule or similar event. A pull request never writes. | A job where no step failed or was cancelled ([docs](https://docs.blacksmith.sh/blacksmith-caching/docker-builds), checked December 2026) |
| Storage price | The [volume rate](../billing.md), $0.0599 per GiB-month of compressed data | $0.50 per GB-month ([docs](https://docs.blacksmith.sh/blacksmith-caching/docker-builds), checked December 2026) |
| Expiry | No idle expiry. Delete it in **Cache › Sticky disks** to start empty. | Evicted after 7 days with no Docker build ([docs](https://docs.blacksmith.sh/blacksmith-caching/docker-builds), checked December 2026) |

## When to pick Blacksmith

Pick Blacksmith when any job needs macOS, ARM or Windows. It lists M4 macOS runners at 6 and 12 vCPU, and ARM runners at every Linux size ([instance types](https://docs.blacksmith.sh/blacksmith-runners/overview), checked December 2026). Platinum cannot run those jobs: an `-arm` label stays queued.

Pick Blacksmith when a large burst of parallel jobs must start at once. It states no concurrency limit, while Platinum starts with 20 live runners. Pick it too when 3,000 free minutes a month cover your CI.

## Related reading

- [GitHub Actions runner providers](github-actions-runners.md): prices and terms for all providers on one page.
- [Runners](../runners.md): labels, sizes, sticky disks and limits.
- [Billing](../billing.md): the rates behind the runner price.
