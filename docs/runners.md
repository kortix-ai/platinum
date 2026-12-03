---
icon: GithubLogo
title: Runners
description: Run GitHub Actions jobs on Platinum. Each job gets its own fresh sandbox, and you change one line per job.
---

Platinum Runners run your GitHub Actions jobs on Platinum. Each job gets its own fresh sandbox with a single-use runner, and Platinum deletes the sandbox when the job ends. To move a job, change its `runs-on:` line.

Manage runners in the **Runners** tab of the [dashboard](https://www.platinum.dev/dashboard#runners). If the dashboard has no **Runners** tab, runners are not enabled on your deployment.

## Set up

Only an owner or admin of your Platinum organization can connect GitHub and change runner settings.

1. In **Runners**, click **Connect GitHub**.
2. On GitHub, install the Platinum Runners app on your account or organization. Choose the repositories that the app can see.
3. GitHub sends you back to Platinum, which links the installation to your organization.
4. In **Settings › Repositories**, turn on each repository whose jobs must run on Platinum.

Platinum links an installation only when your GitHub account is an admin of every repository that it grants. If you are not, ask an owner of that GitHub account to link it.

A repository that the app can see starts turned on. Platinum takes a job only from a turned-on repository. The job must also ask for a Platinum label. Other jobs keep running where they run today.

To add repositories later, click **Add repositories**. To read the grant from GitHub again, click **Sync with GitHub**.

## Use a runner in a workflow

Set `runs-on:` to a Platinum label.

```yaml
jobs:
  build:
    runs-on: platinum-4vcpu-ubuntu-2404
    steps:
      - uses: actions/checkout@v4
      - run: make test
```

A label has the form `platinum-<N>vcpu-ubuntu-<release>`. `<N>` is 2, 4, 8, 16 or 32. `<release>` is `2404` (Ubuntu 24.04) or `2204` (Ubuntu 22.04).

If a job lists more than one label, Platinum uses the first Platinum label in the list.

### Migrate a repository

**Runners › Migrate a repository** rewrites the `runs-on:` lines in a repository's workflows for you:

- `ubuntu-latest` and `ubuntu-24.04` become an Ubuntu 24.04 label.
- `ubuntu-22.04` becomes an Ubuntu 22.04 label.
- GitHub's larger runners (for example `ubuntu-latest-8-cores`) become the nearest Platinum size at or above them.
- Windows, macOS, self-hosted labels and `${{ }}` expressions stay as they are.

A dry run shows each change first. Then Platinum opens one pull request on the branch `platinum/migrate-runners`. It never writes to your default branch. The pull request needs the app to have write access to contents, pull requests and workflows. Without that access, paste a workflow into the converter on the same page, and copy the result.

## Machine sizes

| vCPU | Memory | Free disk for the job |
| --- | --- | --- |
| 2 | 8 GB | 14 GB |
| 4 | 16 GB | 28 GB |
| 8 | 32 GB | 56 GB |
| 16 | 64 GB | 112 GB |
| 32 | 128 GB | 150 GB |

Every size has 4 GB of memory per vCPU. Free disk is 14 GB per 2 vCPU, to 150 GB at most. The **Machines › Labels** page shows each label with its price per minute.

A job stays queued, and does not run, in these cases:

- The label ends in `-arm`. Platinum has no arm64 machines yet.
- The size is over your organization's limit for one sandbox.
- Your organization already has its maximum number of live runners. The job starts when a runner is free.

GitHub cancels a job that waits for a runner for 24 hours.

## The runner image

The image is close to GitHub's Ubuntu 24.04 and 22.04 images. It includes Docker with Buildx and Compose, git with Git LFS, Node.js 22, Bun, Python 3 and Go. It also includes Java 17 with Maven and Gradle, Rust, Ruby, and the C/C++ toolchain. It has the AWS, Azure and Google Cloud CLIs, kubectl, Helm, Terraform, and the GitHub CLI.

The tool cache has GitHub's layout. `setup-node`, `setup-python`, `setup-java` (Temurin) and `setup-go` find a preinstalled version instead of downloading one. The job runs as the `runner` user.

## Sticky disks

A sticky disk keeps Docker's data between jobs of one repository: images, layers and the BuildKit cache. Turn it on per repository in **Settings › Repositories**.

Each job mounts its own copy of the disk at `/mnt/sticky`, so two jobs at once never share one. Platinum keeps a job's copy as the next version only when all of these are true:

- The job succeeded.
- The job ran on the default branch, from a `push`, `schedule`, `workflow_dispatch`, `merge_group`, `repository_dispatch` or `release` event.
- The job shut down the disk cleanly.

Platinum discards every other copy. A pull request never writes the disk. A sticky disk is a [volume](volumes.md) of your organization, and it counts against your volume limits. A problem with the disk never fails the job: the job runs without it.

To start from an empty disk, delete it in **Cache › Sticky disks**.

## Run history and logs

- **Run history** lists each workflow run and job, with its queue time and duration.
- **Logs** shows a job's log. Platinum reads it from GitHub when the job finishes, so it does not store logs.
- **Analytics** shows success rate, queue time, duration, and spend compared with GitHub-hosted runners.
- **Rightsize** shows the CPU and memory each job used, and the size it should ask for.
- **Machines › Live** shows each runner while it starts, runs a job, or waits for one.

## Debug a failed job

To keep the sandbox of a failed job, set **Keep failed VM** on the repository. Choose 15 minutes, 30 minutes or 1 hour. This applies to jobs that fail or time out.

Open a root shell in the sandbox from **Machines › Live** or a run's job list. You can also use the CLI. Give the GitHub job ID or the job URL.

```bash
pt runner ssh https://github.com/acme/app/actions/runs/123/job/456
```

The shell needs an org owner or admin and a credential with `sandboxes:write`. The job's files are in `/home/runner/work`. To delete the sandbox before the hold ends, click **Release VM** in the shell panel.

## Billing

Platinum bills a runner as an ordinary [sandbox](sandboxes.md) of its size. Billing is per second, with no minimum:

- Platinum bills compute and memory while the sandbox runs. This includes boot and the wait for a job.
- Platinum bills disk at the sandbox's full size until it deletes the sandbox. The full size is the free disk plus the runner image.
- Platinum bills network egress at the egress rate.

**Settings › Billing** and **Analytics › Usage** show your runner spend. See [Billing](billing.md) for rates.

## Limits

- A job runs for 6 hours at most.
- Platinum deletes a runner that waits 10 minutes with no job.
- Only Linux x64 jobs run. Windows, macOS and arm64 are not available.
- A debug hold lasts 60 minutes at most.
