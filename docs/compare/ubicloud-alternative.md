---
title: "Ubicloud alternatives for GitHub Actions runners"
sidebarTitle: vs Ubicloud
description: "Compare Platinum and Ubicloud GitHub Actions runners: price per minute, billing granularity, sizes, caches, debugging and self-hosting."
---

Platinum and Ubicloud both run each GitHub Actions job in its own fresh virtual machine. Both publish their source code. Ubicloud lists a lower price per minute. Platinum bills by the second and adds sticky disks, debug shells and runners for other CI systems.

Pick by what your jobs need beyond the price. Ubicloud also runs arm64. Platinum runs Linux x64 only.

## Switch a job

Replace the Ubicloud label in `runs-on:` with a Platinum label of the same vCPU count:

```yaml
jobs:
  build:
    runs-on: platinum-4vcpu-ubuntu-2404   # was: ubicloud-standard-4
    steps:
      - uses: actions/checkout@v4
      - run: make test
```

Ubicloud's largest x64 label has 30 vCPU ([runner types](https://www.ubicloud.com/docs/github-actions-integration/runner-types), checked December 2026). Map `ubicloud-standard-30` to `platinum-32vcpu-ubuntu-2404`, with 128 GB instead of 120 GB.

## Compare the price per minute

Both products give x64 runners 4 GB of memory per vCPU. Prices are USD per minute.

| vCPU | Memory | Platinum | Ubicloud standard | Ubicloud premium |
|---|---|---|---|---|
| 2 | 8 GB | 0.00252 | 0.00125 | 0.002 |
| 4 | 16 GB | 0.00504 | 0.0025 | 0.004 |
| 8 | 32 GB | 0.01008 | 0.005 | 0.008 |
| 16 | 64 GB | 0.02016 | 0.010 | 0.016 |
| 32 | 128 GB | 0.04032 | 30 vCPU, 120 GB: 0.01875 | 30 vCPU, 120 GB: 0.030 |

Platinum prices come from [Runners](../runners.md#pick-a-size), and its disk and egress bill on top. Ubicloud prices come from its [pricing page](https://www.ubicloud.com/docs/about/pricing) (checked December 2026). Ubicloud routes x64 jobs to premium runners by default, and to standard ones when premium is busy ([runner types](https://www.ubicloud.com/docs/github-actions-integration/runner-types), checked December 2026).

Ubicloud gives every account a $2.5 monthly credit, about 1,250 minutes ([pricing](https://www.ubicloud.com/docs/about/pricing), checked December 2026). Platinum's GitHub Actions labels need [tier t2](../runners.md#check-the-sizes-your-tier-allows), reached after $25 of paid credit.

## Compare billing for short jobs

Ubicloud measures usage by the minute ([pricing](https://www.ubicloud.com/docs/about/pricing), checked December 2026). Platinum bills [by the second, with no minimum](../runners.md#billing). Platinum also bills a runner's boot and its wait for a job. Compare a week of real job durations, not one list price.

## Compare how jobs run

| Requirement | Platinum | Ubicloud |
|---|---|---|
| Isolate each job | A fresh [sandbox](../runners.md), an isolated microVM, deleted when the job ends | A clean, ephemeral KVM VM for each job ([overview](https://www.ubicloud.com/use-cases/github-actions), checked December 2026) |
| Run on other platforms | [Linux x64 only](../runners.md#limits) | x64 and arm64 Ubuntu ([runner types](https://www.ubicloud.com/docs/github-actions-integration/runner-types), checked December 2026) |
| Ubuntu releases | 24.04 and 22.04 | 22.04, 24.04 and 26.04 ([runner types](https://www.ubicloud.com/docs/github-actions-integration/runner-types), checked December 2026) |
| Keep build caches | A [sticky disk](../runners.md#keep-build-caches-on-a-sticky-disk) per repository for Docker's data, written only by passing default-branch jobs | 30 GB of free cache storage on standard, 100 GB on premium ([overview](https://www.ubicloud.com/use-cases/github-actions), checked December 2026) |
| Debug a failed job | Keep the failed sandbox and [open a root shell](../runners.md#debug-a-failed-job) for up to an hour | Not compared here |
| Run outside GitHub | [GitLab CI, Buildkite, or one API call](../runners-any-ci.md) | Not compared here |
| Move a repository | **Runners › Migrate a repository** opens one pull request that [rewrites `runs-on:`](../runners.md#migrate-a-repository) | Not compared here |
| Source and self-host | Elastic License 2.0. [Self-host the whole platform](../self-hosting/index.md) on KVM machines you control. | AGPL-3.0 ([repository](https://github.com/ubicloud/ubicloud), checked December 2026) |

## When to pick Ubicloud

Pick Ubicloud when the lowest per-minute price decides. Its standard x64 rate is about half of Platinum's at each listed size ([pricing](https://www.ubicloud.com/docs/about/pricing), checked December 2026).

Pick Ubicloud when jobs need arm64 or Ubuntu 26.04. Platinum leaves an `-arm` label queued, and has no 26.04 image. Pick it too when an AGPL-3.0 license fits your plans better than the Elastic License 2.0.

## Related reading

- [GitHub Actions runner providers](github-actions-runners.md): prices and terms for all providers on one page.
- [Runners](../runners.md): labels, sizes, sticky disks and limits.
- [Self-hosting](../self-hosting/index.md): run Platinum on machines you control.
