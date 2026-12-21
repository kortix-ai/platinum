---
title: "Namespace alternatives for GitHub Actions runners"
sidebarTitle: vs Namespace
description: "Compare Platinum and Namespace GitHub Actions runners: unit-minute pricing, per-second billing, platforms, cache volumes and job limits."
---

Platinum is a Namespace alternative for Linux x64 GitHub Actions jobs. It bills by the second with no plan. At every shape with 4 GB per vCPU, it costs less than Namespace's prepaid rate.

Stay on Namespace when you need macOS, arm64 or Windows runners, or one cache shared across repositories.

## Switch a job

Replace the Namespace label in `runs-on:` with a Platinum label of the same vCPU count:

```yaml
jobs:
  build:
    runs-on: platinum-4vcpu-ubuntu-2204   # was: nscloud-ubuntu-22.04-amd64-4x8
    steps:
      - uses: actions/checkout@v4
      - run: make test
```

Namespace shapes are written vCPU by GB of memory ([runner configuration](https://namespace.so/docs/reference/github-actions/runner-configuration), checked December 2026). Every Platinum size has 4 GB per vCPU, so this job gets 16 GB instead of 8 GB. A `namespace-profile-<name>` label points at a profile set in Namespace. Read the profile's shape before you pick a Platinum size.

## Compare the price per minute

Namespace bills unit minutes: 1 vCPU with 2 GB for one minute is one unit. A shape with more memory bills by its memory ([pricing](https://namespace.so/pricing), checked December 2026). Prices below are USD per minute for Linux x64.

| Shape | Platinum | Namespace prepaid | Namespace overage |
|---|---|---|---|
| 2 vCPU | 0.00252, 8 GB | 0.002, 4 GB | 0.003, 4 GB |
| 4 vCPU, 16 GB | 0.00504 | 0.008 | 0.012 |
| 8 vCPU, 32 GB | 0.01008 | 0.016 | 0.024 |
| 16 vCPU, 64 GB | 0.02016 | 0.032 | 0.048 |
| 32 vCPU, 128 GB | 0.04032 | 0.064 | 0.096 |

Platinum prices come from [Runners](../runners.md#pick-a-size), and its disk and egress bill on top. Namespace prices come from its [pricing page](https://namespace.so/pricing) (checked December 2026). The listed Namespace 2 vCPU shape has half Platinum's memory, so that row is not like for like.

The prepaid rate applies inside a Team plan, $100 a month with 100,000 unit minutes. Business costs $250 a month with 250,000 ([pricing](https://namespace.so/pricing), checked December 2026). The overage rate applies past the allowance. Platinum has no plan fee. Its GitHub Actions labels need [tier t2](../runners.md#check-the-sizes-your-tier-allows), reached after $25 of paid credit.

## Compare billing and limits

| Requirement | Platinum | Namespace |
|---|---|---|
| Bill a short job | [Per second, no minimum](../runners.md#billing), including boot and the wait for a job | A 1-minute minimum, then 15-second steps rounded down ([pricing](https://namespace.so/pricing), checked December 2026) |
| Run a long job | [6 hours at most](../runners.md#limits) | 3 hours on Developer, 5 on Team, up to 24 on Business ([pricing](https://namespace.so/pricing), checked December 2026) |
| Run many jobs at once | [20 live runners by default](../runners.md#limits) | 32 vCPU of Linux on Developer, 64 on Team, 160 on Business ([pricing](https://namespace.so/pricing), checked December 2026) |
| Run on other platforms | [Linux x64 only](../runners.md#limits) | Linux arm64, Windows and macOS ([docs](https://namespace.so/docs/solutions/github-actions), checked December 2026) |
| Debug a failed job | Keep the failed sandbox and [open a root shell](../runners.md#debug-a-failed-job) | Not compared here |
| Run outside GitHub | [GitLab CI, Buildkite, or one API call](../runners-any-ci.md) | Not compared here |
| Self-host | [Run the whole platform on your machines](../self-hosting/index.md) | Not offered on the pages checked |

## Compare caches

Both products mount a disk that persists between jobs. They decide differently who shares it and who writes it.

| Cache behavior | Platinum | Namespace |
|---|---|---|
| Scope | One [sticky disk](../runners.md#keep-build-caches-on-a-sticky-disk) per repository, holding Docker's data | One cache volume per tag, shared across repositories ([runner configuration](https://namespace.so/docs/reference/github-actions/runner-configuration), checked December 2026) |
| Mount | Each job gets its own copy at `/mnt/sticky` | The volume appears at `/cache` |
| Writers | Only a passing job on the default branch. A pull request never writes. | Main and branch runs share it, unless you protect it to chosen branches ([docs](https://namespace.so/docs/solutions/github-actions), checked December 2026) |

For caches other than Docker's, [runners for any CI](../runners-any-ci.md#keep-caches-between-builds) mount named caches at a path you choose.

## When to pick Namespace

Pick Namespace when jobs need macOS, arm64 or Windows. It lists macOS shapes up to 16 vCPU with 56 GB ([pricing](https://namespace.so/pricing), checked December 2026). Its Ubuntu runners come in amd64 and arm64 ([runner configuration](https://namespace.so/docs/reference/github-actions/runner-configuration), checked December 2026). Platinum leaves an `-arm` label queued.

Pick Namespace when one cache must serve several repositories, or a job runs past 6 hours on its Business plan. Pick it too when its plan allowance covers your CI and remote Docker builds together.

## Related reading

- [GitHub Actions runner providers](github-actions-runners.md): prices and terms for all providers on one page.
- [Runners](../runners.md): labels, sizes, sticky disks and limits.
- [Runners for any CI](../runners-any-ci.md): named caches and API-started runners.
