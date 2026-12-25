---
title: DeepSeek Harness
description: Run DeepSeek Harness's bash and file tools in a Platinum sandbox with the dsh-platinum plugin.
---

The Platinum plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) runs the harness's `bash`, `read`, `write`, `edit` and `apply_patch` tools, and its background jobs, in a Platinum sandbox instead of on your machine. The harness process, model requests, session storage and your MCP servers stay where `dsh` runs.

The plugin replaces the three services those tools use underneath: the shell (`ctx.shell`), the filesystem (`ctx.fs`) and the store for oversized tool results (`ctx.spillStore`). The tools keep their names, arguments and results. File edits still go through the harness's own file rules, such as version guards and CRLF preservation.

Each `dsh` process gets one sandbox. It is created on first use and deleted when the process exits.

## Install

The plugin is open source: [kortix-ai/dsh-platinum](https://github.com/kortix-ai/dsh-platinum). It needs DeepSeek Harness `0.3.0-rc.4` or a later `0.3.x`, and pnpm 11 for the `dsh plugin` command.

```bash
dsh plugin --profile headless add github:kortix-ai/dsh-platinum
```

It was tested with the `headless` profile. The web app starts sessions in a directory on your machine, which does not exist in the sandbox.

## Configure

The plugin reads the key from `PLATINUM_API_KEY`, not from `PT_TOKEN`, and the API URL from `PLATINUM_BASE_URL`. A key with the `sandboxes:write` scope covers every call it makes. Get one on [API keys](../api-keys.md).

```bash
export PLATINUM_API_KEY=pt_live_...   # from your secret store
```

Settings go in the profile's `cordis.patch.yml` (`$DSH_HOME/profiles/<name>/cordis.patch.yml`):

```yaml
- id: platinum
  config:
    template: pt-base
    ttlSeconds: 3600
    keep: false
    workdir: /workspace
```

| Setting | Default | What it does |
| --- | --- | --- |
| `template` | `pt-base` | Template each new sandbox boots from. It needs bash and GNU coreutils. |
| `ttlSeconds` | `3600` | Hard lifetime of a new sandbox, so a crashed `dsh` leaves it for at most this long. |
| `keep` | `false` | `true` leaves the sandbox running when `dsh` exits. |
| `sandboxId` | none | Attach to an existing sandbox instead of creating one. The plugin never deletes it. |
| `workdir` | `/workspace` | Where commands start and relative paths resolve. |
| `internet` | `true` | `false` creates the sandbox with no outbound route. See [Egress](../egress.md). |
| `region`, `cpu`, `ramMb` | template's | Region and size of new sandboxes. |

## Run an agent

```bash
dsh --profile headless "run uname -a, then write hello.py that prints hello and run it"
```

Commands run as `root` in the sandbox, starting in `workdir`. Your project files are not copied in. Have the agent clone what it needs, or attach to a prepared sandbox with `sandboxId`.

## Limits

- The bundle turns off `glob` and `grep` (they run a local ripgrep), PowerShell and programmatic tool calling. In the sandbox, `bash` runs `grep` and `find`.
- `--permission-mode` and the permission presets are off. The harness's `read-only` and `workspace-write` modes are not enforced inside the sandbox.
- A command's background children (`cmd &`) end with the command. Use the harness's background jobs for servers.

## See also

- [Sandboxes](../sandboxes.md)
- [Processes](../processes.md)
- [Egress](../egress.md)
- [Agent frameworks](index.md)
