---
title: "GitHub Actions runner providers compared (2026)"
sidebarTitle: All CI runners
description: "Compare GitHub Actions runner providers by price per minute, billing granularity, platforms, job isolation, caches and self-hosting."
---

Third-party GitHub Actions runners replace GitHub-hosted runners by changing the `runs-on:` label. This page compares Platinum, Blacksmith, Depot, Namespace, Ubicloud, RunsOn and GitHub's own larger runners.

Pick the platform first, then the price. Platinum runs Linux x64 jobs only. Several providers also offer arm64, Windows and macOS.

## Compare prices per minute

Prices are USD list rates per minute for Linux x64, without plan fees, storage or taxes. Every linked cell was checked December 2026, on December 15. This page is published by Platinum, one of the providers listed. Rows are sizes, not rankings.

| vCPU | Platinum | GitHub larger runners | Blacksmith | Depot | Namespace, prepaid / overage | Ubicloud, standard / premium |
|---|---|---|---|---|---|---|
| 2 | [0.00252](../runners.md#pick-a-size) | [0.006](https://docs.github.com/en/billing/reference/actions-runner-pricing) | [0.004](https://www.blacksmith.sh/pricing) | [0.006](https://depot.dev/docs/github-actions/runner-types) | [0.002 / 0.003, 4 GB RAM](https://namespace.so/pricing) | [0.00125 / 0.002](https://www.ubicloud.com/docs/about/pricing) |
| 4 | [0.00504](../runners.md#pick-a-size) | [0.012](https://docs.github.com/en/billing/reference/actions-runner-pricing) | [0.008](https://www.blacksmith.sh/pricing) | [0.012](https://depot.dev/docs/github-actions/runner-types) | [0.008 / 0.012](https://namespace.so/pricing) | [0.0025 / 0.004](https://www.ubicloud.com/docs/about/pricing) |
| 8 | [0.01008](../runners.md#pick-a-size) | [0.022](https://docs.github.com/en/billing/reference/actions-runner-pricing) | [0.016](https://www.blacksmith.sh/pricing) | [0.024](https://depot.dev/docs/github-actions/runner-types) | [0.016 / 0.024](https://namespace.so/pricing) | [0.005 / 0.008](https://www.ubicloud.com/docs/about/pricing) |
| 16 | [0.02016](../runners.md#pick-a-size) | [0.042](https://docs.github.com/en/billing/reference/actions-runner-pricing) | [0.032](https://www.blacksmith.sh/pricing) | [0.048](https://depot.dev/docs/github-actions/runner-types) | [0.032 / 0.048](https://namespace.so/pricing) | [0.010 / 0.016](https://www.ubicloud.com/docs/about/pricing) |
| 32 | [0.04032](../runners.md#pick-a-size) | [0.082](https://docs.github.com/en/billing/reference/actions-runner-pricing) | [0.064](https://www.blacksmith.sh/pricing) | [0.096](https://depot.dev/docs/github-actions/runner-types) | [0.064 / 0.096](https://namespace.so/pricing) | [30 vCPU, 120 GB: 0.01875 / 0.030](https://www.ubicloud.com/docs/about/pricing) |

Every cell has 4 GB of memory per vCPU, except where the cell says otherwise. Namespace's listed 2 vCPU shape has 4 GB, half of Platinum's 8 GB ([pricing](https://namespace.so/pricing), checked December 2026). Ubicloud's largest x64 size is 30 vCPU with 120 GB, not 32 vCPU ([pricing](https://www.ubicloud.com/docs/about/pricing), checked December 2026). The GitHub column is the larger-runner table, whose sizes match these RAM ratios ([specs](https://docs.github.com/en/actions/reference/runners/larger-runners), checked December 2026).

Read each column with its terms:

- **Platinum** prices vCPU and memory at the [sandbox rates](../billing.md). Disk and egress are billed on top, as [Billing](../runners.md#billing) says.
- **Namespace** charges the prepaid rate inside a $100 or $250 monthly plan, and the overage rate beyond it ([pricing](https://namespace.so/pricing), checked December 2026).
- **Depot** plans cost $20 or $200 a month, with 2,000 or 20,000 minutes included ([pricing](https://depot.dev/pricing), checked December 2026).
- **Ubicloud** sends jobs to premium runners by default, and falls back to standard ones when that fleet is busy ([runner types](https://www.ubicloud.com/docs/github-actions-integration/runner-types), checked December 2026).

RunsOn has no per-minute price. It sells a yearly license from €300, and AWS bills your own account for compute ([pricing](https://runs-on.com/pricing/), checked December 2026). RunsOn estimates a 4 vCPU x64 spot runner at $0.0016 per minute of AWS cost.

## Compare billing, platforms and isolation

| Provider | Billing granularity | Platforms | Job isolation | Self-host or your cloud |
|---|---|---|---|---|
| Platinum | [Per second, no minimum](../runners.md#billing) | [Linux x64 only](../runners.md#limits) | [A fresh sandbox per job](../runners.md), an isolated [microVM](../sandboxes.md) | [Self-host the whole platform](../self-hosting/index.md) |
| GitHub larger runners | [Each job rounded up to a whole minute](https://docs.github.com/en/billing/reference/actions-runner-pricing) | [Linux x64 and arm64, Windows, macOS, GPU](https://docs.github.com/en/billing/reference/actions-runner-pricing) | Not compared here | [Static IPs on Enterprise Cloud](https://docs.github.com/en/actions/reference/runners/larger-runners) |
| Blacksmith | Not stated on the [pricing](https://www.blacksmith.sh/pricing) or [runner](https://docs.blacksmith.sh/blacksmith-runners/overview) pages | [Linux x64 and ARM, Windows beta, macOS on M4](https://docs.blacksmith.sh/blacksmith-runners/overview) | [Firecracker microVMs for Linux and Windows](https://docs.blacksmith.sh/blacksmith-runners/overview) | Not offered on the pages checked |
| Depot | [Per second, no one-minute minimum](https://depot.dev/docs/github-actions/overview) | [Linux x86 and Arm, Windows, macOS](https://depot.dev/docs/github-actions/runner-types) | [An EC2 instance that is never reused](https://depot.dev/docs/github-actions/overview) | [Depot Managed in your AWS account, Business plan](https://depot.dev/docs/github-actions/overview) |
| Namespace | [1-minute minimum, then 15-second steps rounded down](https://namespace.so/pricing) | [Linux amd64 and arm64, Windows, macOS](https://namespace.so/docs/solutions/github-actions) | Not stated on the pages checked | Not offered on the pages checked |
| RunsOn | [AWS bills your account](https://runs-on.com/pricing/) | [Linux x64 and arm64, Windows, GPU](https://runs-on.com/pricing/) | Not compared here | [Runs in your own AWS account](https://runs-on.com/pricing/) |
| Ubicloud | [Per minute](https://www.ubicloud.com/docs/about/pricing) | [Linux x64 and arm64](https://www.ubicloud.com/docs/github-actions-integration/runner-types) | [A fresh KVM VM per job](https://www.ubicloud.com/use-cases/github-actions) | [Open source under AGPL-3.0](https://github.com/ubicloud/ubicloud) |

Granularity changes the bill for short jobs. A 40-second job costs 40 seconds on Platinum and Depot. GitHub bills it as one minute, and so does Namespace. Platinum also bills a runner's boot and its wait for a job.

## Compare caches and free use

| Provider | Build cache between jobs | Free use |
|---|---|---|
| Platinum | A [sticky disk](../runners.md#keep-build-caches-on-a-sticky-disk) per repository. Only a passing default-branch job writes it. | GitHub Actions labels need [tier t2](../runners.md#check-the-sizes-your-tier-allows) or higher |
| Blacksmith | [Sticky disks at $0.50/GB-month](https://docs.blacksmith.sh/blacksmith-caching/docker-builds), evicted after 7 idle days | [3,000 x64 2 vCPU minutes a month](https://docs.blacksmith.sh/blacksmith-runners/overview) |
| Depot | [25 GB of cache storage on Developer](https://depot.dev/pricing), then $0.20/GB-month | None; plans start at $20 a month |
| Namespace | [Cache volumes](https://namespace.so/docs/reference/github-actions/runner-configuration) shared by tag across repositories | No included minutes listed for Developer ([pricing](https://namespace.so/pricing)) |
| Ubicloud | [30 GB free cache storage on standard](https://www.ubicloud.com/use-cases/github-actions) | [$2.5 credit a month, about 1,250 minutes](https://www.ubicloud.com/docs/about/pricing) |

## When to pick each provider

- **Choose Blacksmith** when you need macOS or arm64 beside Linux, with free monthly minutes and no concurrency cap. See [Blacksmith alternative](blacksmith-alternative.md).
- **Choose Depot** when you also use Depot's remote Docker builds, or need 64 vCPU runners. See [Depot alternative](depot-alternative.md).
- **Choose GitHub larger runners** when you need GPU runners, or want CI on your existing GitHub bill.
- **Choose Namespace** when one shared cache volume must serve several repositories, or you need macOS. See [Namespace alternative](namespace-alternative.md).
- **Choose RunsOn** when compute must stay in your AWS account and you can operate it there.
- **Choose Ubicloud** when the lowest per-minute price in the table, or arm64, matters most. See [Ubicloud alternative](ubicloud-alternative.md).
- **Choose Platinum** for per-second Linux x64 jobs at under half GitHub's price, with a debug shell into failed jobs. The same runners also serve [GitLab CI, Buildkite and scripts](../runners-any-ci.md).

## Related reading

- [Runners](../runners.md): labels, sizes, sticky disks and limits.
- [Runners for any CI](../runners-any-ci.md): start a runner with one API call from any CI system.
- [Billing](../billing.md): the sandbox rates that set the runner price.
