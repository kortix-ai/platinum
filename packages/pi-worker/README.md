# pi-worker

The worker behind [hosted agents](../../docs/internal/hosted-agents.md): one stock PI session (`@earendil-works/pi-coding-agent` 1.4.0) per session sandbox, configured entirely by its agent version. The sandbox is also the agent's computer: PI runs there the way it runs on a laptop.

```text
client ──REST/SSE──▶ control plane ──private URL──▶ session sandbox
                          ▲                          ├─ worker + PI + extensions   (root)
                          └── /agent-worker/v1 ◀─────┤  boot config, heartbeat
                                                     ├─ bash, read, write, …       (user `agent`, in /workspace)
                                                     └─ /state                     (the state volume, root 0700)
```

- **State.** Everything the session knows is under `PI_WORKER_STATE_DIR` (`/state`, the session's state volume):
  - PI's own session JSONL, resumed with `SessionManager.continueRecent`;
  - `events.jsonl`, the API event log, fsynced per event;
  - installed extension packages.
- **Tools.** PI's built-in tool definitions, with their `operations` run as the unprivileged `PI_WORKER_RUN_AS` user (`setpriv`), so a command the agent runs cannot touch `/state` or the worker. Extensions run inside PI, as root, like PI's own code.
- **Its API.** It answers the control plane only: the session's worker token, and (on Platinum) never a request from inside its own sandbox.
- **Permissions and custom tools.** A `tool_call` hook records `agent.tool_use` or `agent.custom_tool_use` and waits on the client when the policy is `always_ask` or the tool is a custom one.

## Run it by hand

```bash
bun install
cat > /tmp/boot.json <<'EOF'
{"session_id": "ses_local", "computer": {"cwd": "/workspace"},
 "agent": {"agent_id": "agt_local", "version": 1, "name": "local",
   "model": {"provider": "anthropic", "id": "claude-opus-5-5"},
   "system": "You are helpful.", "tools": [{"type": "agent_toolset"}],
   "mcp_servers": [], "skills": [], "extensions": []}}
EOF
mkdir -p /tmp/computer/workspace
PI_WORKER_BOOT_FILE=/tmp/boot.json PI_WORKER_COMPUTER_DIR=/tmp/computer PI_WORKER_STATE_DIR=/tmp/state \
  PT_AGENT_TOKEN=dev PI_WORKER_MODEL_API_KEY=$ANTHROPIC_API_KEY bun src/main.ts

curl -s localhost:7700/v1/events -H 'authorization: Bearer dev' -H 'content-type: application/json' \
  -d '{"events":[{"type":"user.message","content":[{"type":"text","text":"list the files here"}]}]}'
curl -N localhost:7700/v1/events/stream -H 'authorization: Bearer dev'
```

`"model": {"provider": "platinum-test", "id": "scripted"}` with `PI_WORKER_TEST_MODEL=1` runs the deterministic test model (`src/testmodel.ts`) instead.

## Change it

```bash
bun test          # worker behaviour, plus the embed drift check
bun run embed     # after any change: regenerates apps/api/src/agents/workerImage.generated.ts
```

The control plane copies the embedded bundle into the worker image (`apps/api/src/agents/workerImage.ts`). The image is content-addressed, so a changed worker means a new image on the next session.
