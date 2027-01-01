---
title: "Depot runner alternatives for GitHub Actions"
sidebarTitle: vs Depot
description: "Compare Platinum and Depot GitHub Actions runners: price per minute, plans, per-second billing, platforms, caches and where runners can run."
---

Platinum is a Depot alternative for Linux x64 GitHub Actions jobs. It lists a lower price per minute at every matching size, with no monthly plan.

Stay on Depot when you need macOS, Arm, Windows or 64 vCPU runners. Platinum runs Linux x64 up to 32 vCPU.

## Switch a job

Change the label in `runs-on:`. The vCPU count moves from the end of the Depot label into the Platinum one:

```yaml
jobs:
  build:
    runs-on: platinum-8vcpu-ubuntu-2404   # was: depot-ubuntu-24.04-8
    steps:
      - uses: actions/checkout@v4
      - run: make test
```

`depot-ubuntu-22.04` labels map to `platinum-<N>vcpu-ubuntu-2204` in the same way.

## Compare the price per minute

Both products give Linux x64 runners 4 GB of memory per vCPU. Prices are USD per minute.

| vCPU | Memory | Platinum | Depot | GitHub larger runner |
|---|---|---|---|---|
| 2 | 8 GB | 0.00252 | 0.006 | 0.006 |
| 4 | 16 GB | 0.00504 | 0.012 | 0.012 |
| 8 | 32 GB | 0.01008 | 0.024 | 0.022 |
| 16 | 64 GB | 0.02016 | 0.048 | 0.042 |
| 32 | 128 GB | 0.04032 | 0.096 | 0.082 |

Platinum prices come from [Runners](../runners.md#pick-a-size), and its disk and egress bill on top. Depot prices come from its [runner types](https://depot.dev/docs/github-actions/runner-types) (checked December 2026). GitHub prices come from its [runner pricing](https://docs.github.com/en/billing/reference/actions-runner-pricing) (checked December 2026).

Depot sells plans. Developer costs $20 a month with 2,000 minutes, and Startup $200 with 20,000 ([pricing](https://depot.dev/pricing), checked December 2026). Usage past the allowance bills at the listed rate. Platinum has no plan fee: you add credit and pay for what runs. Its GitHub Actions labels need [tier t2](../runners.md#check-the-sizes-your-tier-allows), reached after $25 of paid credit.

## Compare how jobs run

| Requirement | Platinum | Depot |
|---|---|---|
| Isolate each job | A fresh [sandbox](../runners.md), an isolated microVM, deleted when the job ends | An ephemeral EC2 instance that is never reused ([docs](https://depot.dev/docs/github-actions/overview), checked December 2026) |
| Bill a job | [Per second, no minimum](../runners.md#billing), including boot and the wait for a job | Per second, with no one-minute minimum ([docs](https://depot.dev/docs/github-actions/overview), checked December 2026) |
| Run on other platforms | [Linux x64 only](../runners.md#limits) | Arm on Graviton4, Windows, and macOS on Apple M4 or M2 ([runner types](https://depot.dev/docs/github-actions/runner-types), checked December 2026) |
| Largest size | 32 vCPU, after support raises your [limit](../runners.md#check-the-sizes-your-tier-allows) | 64 vCPU with 256 GB ([runner types](https://depot.dev/docs/github-actions/runner-types), checked December 2026) |
| Keep build caches | A [sticky disk](../runners.md#keep-build-caches-on-a-sticky-disk) per repository, written only by passing default-branch jobs | A faster GitHub Actions cache on every plan, 25 GB on Developer ([pricing](https://depot.dev/pricing), checked December 2026) |
| Debug a failed job | Keep the failed sandbox and [open a root shell](../runners.md#debug-a-failed-job) | Not compared here |
| Run outside GitHub | [GitLab CI, Buildkite, or one API call](../runners-any-ci.md) | Not compared here |
| Run in your infrastructure | [Self-host the whole platform](../self-hosting/index.md) on machines you control | Depot Managed runs the data plane in your AWS account, on the Business plan ([docs](https://depot.dev/docs/github-actions/overview), checked December 2026) |

Both products bill by the second, so a short job costs the same way on each. The difference is the rate, and Depot's monthly plan.

## When to pick Depot

Pick Depot when jobs need macOS, Arm or Windows. Its Arm runners cost the same per minute as its x86 runners. Its macOS runners cost $0.08 per minute ([runner types](https://depot.dev/docs/github-actions/runner-types), checked December 2026). Platinum leaves an `-arm` label queued.

Pick Depot when a job needs 64 vCPU, or when runners must run inside your own AWS account under a vendor's management. Depot's plans also cover its remote Docker builds ([pricing](https://depot.dev/pricing), checked December 2026). That matters if you already use them.

## Related reading

- [GitHub Actions runner providers](github-actions-runners.md): prices and terms for all providers on one page.
- [Runners](../runners.md): labels, sizes, sticky disks and limits.
- [Self-hosting](../self-hosting/index.md): run Platinum on machines you control.
