---
icon: GithubLogo
title: Runners
description: Run GitHub Actions jobs on Platinum. Each job gets its own fresh sandbox, and you change one line per job.
---

Platinum Runners run your GitHub Actions jobs on Platinum. Each job gets its own fresh sandbox with a single-use runner, and Platinum deletes the sandbox when the job ends.

Manage runners in the **Runners** tab of the [dashboard](https://www.platinum.dev/dashboard#runners). If the dashboard has no **Runners** tab and every `/v1/runners` call returns `404 not_found`, Runners are switched off on your deployment.

## Quickstart

Connect GitHub once, then set `runs-on:` to a Platinum label.

```yaml
jobs:
  build:
    runs-on: platinum-4vcpu-ubuntu-2404
    steps:
      - uses: actions/checkout@v4
      - run: make test
```

The next push runs `build` on a 4 vCPU Platinum sandbox. Jobs with other labels keep running where they run today.

## Connect GitHub

Connect GitHub by installing the Platinum Runners app. Only an owner or admin of your Platinum organization can do this.

1. In **Runners**, click **Connect GitHub**.
2. On GitHub, install the app on your account or organization. Choose the repositories that the app can see.
3. GitHub sends you back to Platinum, which links the installation to your organization.
4. In **Settings › Repositories**, check that each repository whose jobs must run on Platinum is turned on.

Platinum links an installation only when your GitHub account is an admin of every repository that it grants. If you are not, ask an owner of that GitHub account to link it.

A repository that the app can see starts turned on. Platinum takes a job only from a turned-on repository whose job asks for a Platinum label. To add repositories later, click **Add repositories**. To read the grant from GitHub again, click **Sync with GitHub**.

On a public repository, jobs from pull requests opened from a fork do not run on Platinum.

## Pick a machine size

Pick a size with the `<N>vcpu` part of the label. A label has the form `platinum-<N>vcpu-ubuntu-<release>`, where `<release>` is `2404` (Ubuntu 24.04) or `2204` (Ubuntu 22.04).

| Label | vCPU | Memory | Free disk for the job |
| --- | --- | --- | --- |
| `platinum-2vcpu-ubuntu-2404` | 2 | 8 GB | 14 GB |
| `platinum-4vcpu-ubuntu-2404` | 4 | 16 GB | 28 GB |
| `platinum-8vcpu-ubuntu-2404` | 8 | 32 GB | 56 GB |
| `platinum-16vcpu-ubuntu-2404` | 16 | 64 GB | 112 GB |
| `platinum-32vcpu-ubuntu-2404` | 32 | 128 GB | 150 GB |

Every size has 4 GB of memory per vCPU. Free disk is 14 GB per 2 vCPU, to 150 GB at most. If a job lists more than one label, Platinum uses the first Platinum label in the list.

The largest size you can use depends on your tier's limit for one sandbox. **Machines › Labels** shows each label with its price per minute, and marks a label that is over your limit.

### When a job stays queued

A job stays queued, and does not run, in these cases:

- The label ends in `-arm`. Platinum has no arm64 machines.
- The size is over your organization's limit for one sandbox.
- Your organization already has its maximum number of live runners. The job starts when a runner is free.

GitHub cancels a job that waits for a runner for 24 hours.

## Migrate a repository

Migrate a repository with **Runners › Migrate a repository**. It rewrites the `runs-on:` lines in the repository's workflows:

- `ubuntu-latest` and `ubuntu-24.04` become an Ubuntu 24.04 label.
- `ubuntu-22.04` becomes an Ubuntu 22.04 label.
- GitHub's larger runners, such as `ubuntu-latest-8-cores`, become the nearest Platinum size at or above them.
- Windows, macOS, self-hosted labels and `${{ }}` expressions stay as they are.

A dry run shows each change first. Then Platinum opens one pull request on the branch `platinum/migrate-runners`. It never writes to your default branch. The pull request needs the app to have write access to contents, pull requests and workflows. Without that access, paste a workflow into the converter on the same page, and copy the result.

## Use the tools in the runner image

The image is close to GitHub's Ubuntu 24.04 and 22.04 images. It includes Docker with Buildx and Compose, git with Git LFS, Node.js 22, Bun, Python 3 and Go. It also includes Java 17 with Maven and Gradle, Rust, Ruby, and the C/C++ toolchain. It has the AWS, Azure and Google Cloud CLIs, kubectl, Helm, Terraform, and the GitHub CLI.

The tool cache has GitHub's layout. `setup-node`, `setup-python`, `setup-java` (Temurin) and `setup-go` find a preinstalled version instead of downloading one. The job runs as the `runner` user.

## Keep build caches on a sticky disk

Keep a repository's build caches between jobs by turning on its sticky disk in **Settings › Repositories**. The disk holds Docker's data, including images, layers and the BuildKit cache.

Each job mounts its own copy of the disk at `/mnt/sticky`, so two jobs at once never share one. Platinum keeps a job's copy as the next version only when all of these are true:

- The job succeeded.
- The job ran on the default branch, from a `push`, `schedule`, `workflow_dispatch`, `merge_group`, `repository_dispatch` or `release` event.
- The job shut down the disk cleanly.

Platinum discards every other copy, so a pull request never writes the disk. A problem with the disk never fails the job: the job runs without it. A sticky disk is a [volume](volumes.md) of your organization, and it counts against your volume limits.

To start from an empty disk, delete it in **Cache › Sticky disks**.

## Debug a failed job

Debug a failed job by keeping its sandbox and opening a shell in it. Only an owner or admin of your organization can open the shell.

1. In **Settings › Repositories**, set **Keep failed VM** on the repository to 15 minutes, 30 minutes or 1 hour.
2. When a job fails or times out, open **Machines › Live** or the run's job list.
3. Click **Shell** on the job's runner to open a root shell. The job's files are in `/home/runner/work`.
4. Click **Release VM** to delete the sandbox before the hold ends.

**Run history** lists each workflow run and job, with its queue time and duration. **Logs** shows a job's log, which Platinum reads from GitHub when you open it. **Rightsize** shows the CPU and memory each job used, and the size it should ask for.

## Limits

| Limit | Value |
| --- | --- |
| Job run time | 6 hours at most. Your tier can set it lower. |
| Idle runner | Deleted after 10 minutes with no job |
| Debug hold | 60 minutes at most |
| Platforms | Linux x64 only. Windows, macOS and arm64 are not available. |
| Size of one runner | Your tier's limit for one sandbox. Read it with `GET /v1/auth/orgs/quota`. |

## Billing

A runner is billed as an ordinary [sandbox](sandboxes.md) of its size, per second, with no minimum:

- Compute and memory are billed while the sandbox runs. This includes boot and the wait for a job.
- Disk is billed at the sandbox's full size until Platinum deletes it. The full size is the free disk plus the runner image.
- Network egress is billed at the egress rate.

**Settings › Billing** and **Analytics › Usage** show your runner spend. See [Billing](billing.md) for rates.
