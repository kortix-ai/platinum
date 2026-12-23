---
title: Hermes Agent
description: Run Hermes Agent's terminal, file and code tools in a Platinum sandbox with the Platinum terminal backend plugin.
---

The Platinum plugin for [Hermes Agent](https://github.com/NousResearch/hermes-agent) adds `platinum` as a terminal backend. With `terminal.backend: platinum`, Hermes runs its terminal, background processes, `read_file`, `write_file`, `patch`, `search_files` and `execute_code` in a Platinum sandbox instead of on your machine. The model and the agent loop stay in Hermes.

Each Hermes task gets its own sandbox. Under a hosted scope, each agent gets one. The plugin passes Hermes's hosted-backend conformance checks.

## Install

The plugin is open source: [kortix-ai/hermes-platinum](https://github.com/kortix-ai/hermes-platinum). It needs Hermes Agent v1.0.8 or later.

```bash
hermes plugins install https://github.com/kortix-ai/hermes-platinum --enable
```

Hermes asks before it installs the plugin's one dependency, `platinum-sdk`.

## Configure

The plugin reads the key from `PLATINUM_API_KEY` in your Hermes profile's `.env`, not from `PT_TOKEN`. A key with the `sandboxes:write` scope covers every call it makes. Get one on [API keys](../api-keys.md).

```bash
echo 'PLATINUM_API_KEY=pt_live_...' >> ~/.hermes/.env
hermes config set terminal.backend platinum
```

Settings live under `plugins.entries.platinum.settings`:

| Setting | Default | What it does |
| --- | --- | --- |
| `platinum_template` | `pt-base` | Template each new sandbox boots from. |
| `platinum_persistent` | Hermes's `terminal.container_persistent` | `true` stops the sandbox at the end of a session and starts it again next time. `false` deletes it. |
| `platinum_auto_stop_minutes` | `30` | Stop a sandbox after this many idle minutes. The next command starts it again. |
| `platinum_internet` | `true` | `false` blocks all outbound traffic. |
| `platinum_allow_out` | `[]` | Allow only these hosts, wildcards or CIDRs. See [Egress](../egress.md). |
| `platinum_region`, `platinum_cpu`, `platinum_ram_mb`, `platinum_disk_gb` | template's | Region and size of new sandboxes. |

```bash
hermes config set plugins.entries.platinum.settings.platinum_allow_out '["pypi.org", "*.pythonhosted.org"]'
```

## Run an agent

```bash
hermes chat
> run `uname -a`, then write hello.py that prints "hello from platinum" and run it
```

The commands run as `root` in the sandbox, starting in `/root`. Hermes's dangerous-command approval is skipped there, because nothing the agent runs reaches your machine. Hermes skills, cache and credential files are not copied into the sandbox.

## See also

- [Sandboxes](../sandboxes.md)
- [Auto-stop & cleanup](../sandboxes-auto-stop.md)
- [Egress](../egress.md)
- [Agent frameworks](index.md)
