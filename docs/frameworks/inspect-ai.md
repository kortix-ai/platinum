---
title: Inspect AI
description: Run the sandboxed tools of an Inspect eval in Platinum sandboxes, one per sample.
---

`platinum` is an Inspect sandbox environment: each sample of an eval gets its own Platinum sandbox, and the eval's tools run in it.

## Install

```bash
pip install 'platinum-sdk[inspect-ai]'
```

Installing the package registers `platinum` with Inspect.

## Run an eval

Pass the sandbox on the command line.

```bash
inspect eval task.py --sandbox platinum
```

Or name it in the task.

```python
from inspect_ai import Task, task
from inspect_ai.agent import react
from inspect_ai.tool import bash

@task
def ctf():
    return Task(dataset=dataset, solver=react(tools=[bash()]), sandbox="platinum")
```

Each sample's sandbox is deleted when the sample ends.

## Choose what the sandbox boots from

| Config | Boots from |
| --- | --- |
| None | The `pt-base` template (Debian, Python 3.12) |
| `PlatinumSandboxEnvironmentConfig(template="my-eval")` | Your [template](../templates.md) |
| `PlatinumSandboxEnvironmentConfig(image="python:3.12-slim")` | A Docker image, built on first use and cached |
| `compose.yaml` with one service | The service's `image`, or the Dockerfile of its `build` |

Pass a config with `SandboxEnvironmentSpec`.

```python
from inspect_ai.util import SandboxEnvironmentSpec
from platinum.inspect_ai import PlatinumSandboxEnvironmentConfig

sandbox = SandboxEnvironmentSpec(
    "platinum", PlatinumSandboxEnvironmentConfig(image="python:3.12-slim", cpu=2, ram_mb=4096)
)
```

A Dockerfile becomes template steps: `FROM`, `RUN`, `ENV`, `ARG`, `WORKDIR`, `USER`, and `COPY` or `ADD` of local files up to 256 KiB each, minus what `.dockerignore` leaves out. A multi-stage build is refused.

Commands run as root in `/` unless you set `user` and `working_dir`. A Dockerfile's last `USER` and `WORKDIR` set them for you. The `USER`, `WORKDIR` and `ENTRYPOINT` built into a base image are not applied.

## Use a compose file

A compose service's `user`, `working_dir`, `environment`, `cpus`, `mem_limit` and `network_mode: none` apply to the sandbox. An `x-platinum` block sets any config field.

```yaml
services:
  default:
    build: .
    working_dir: /home/agent
    network_mode: none
    x-platinum:
      cpu: 2
      region: eu
```

## Cut the network

Set `allow_internet_access=False`, or `network_mode: none` in compose. The sandbox has no route out from its first boot.

## Clean up

Delete every sandbox Inspect made from this machine and user.

```bash
inspect sandbox cleanup platinum
inspect sandbox cleanup platinum sbx_01K...
```

## Limits

| Behavior | Detail |
| --- | --- |
| A command up to 70 s | One exec request |
| A longer command, or none | A managed process, its output read back from files |
| A timeout | Stops the command's process group. What it started in the background otherwise keeps running, as with Docker. |
| Users | A name or `name:group` switches with `runuser`, a UID or `uid:gid` with `setpriv`. The image needs util-linux. |
| Services | One per sample |

## See also

- [Templates](../templates.md), to build what a sample boots from once
- [Networking](../networking.md)
- [Python SDK](../sdk/python.md)
