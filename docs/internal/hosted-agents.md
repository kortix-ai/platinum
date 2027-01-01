---
icon: Bot
title: Hosted agents
sidebarTitle: Overview
description: Run PI coding agents on Platinum. Define an agent once, start sessions over REST, stream their events, and keep every transcript on a volume you own.
---

> **Beta, enabled per organization.** Hosted agents are off by default, and an organization without them gets `404` on every route. An operator turns them on for one organization with `limits.org_overrides[orgId].agents = true` (`PATCH /internal/admin/org-overrides/<org_id>` with `{"set": {"agents": true}}`), or for every organization with `flags.agents_enabled`; `agents = false` turns one organization off while the flag is on.

A hosted agent is a [PI](https://pi.dev) coding agent that Platinum runs for you. You define the agent once: its model, system prompt, tools, MCP servers, skills and PI extensions. Then you start sessions and talk to them over REST and server-sent events.

A session is its messages and its files. Underneath, it is two volumes of its own, any volumes you mount into it, and a sandbox:

| Resource | What it holds | Read it through |
|---|---|---|
| **State volume** | The session's messages: PI's own session file and the event log, mounted at `/state`, root only. | `/v1/sessions/{id}/events` |
| **Workspace volume** | The session's files, mounted at `/workspace`. | `/v1/sessions/{id}/files` |
| **Mounted volumes** (optional) | Any volumes of your organization, mounted at paths you choose, shared with every session that mounts them. Never deleted with a session. | `/v1/sessions/{id}/files` |
| **Sandbox** | The session's computer. Stock PI runs here, with your extensions, the way it runs on a laptop, and the agent's tools act here too. Default size: 2 vCPU, 4 GB, 10 GB of disk, held to your plan's per-sandbox limit. | |

The session's own volumes are the session. The sandbox is disposable: when it is lost, broken, or built from an image that is out of date, Platinum builds a new one on the same two volumes, and the session continues where it was. That is also how every update reaches a session (see [Updates](#updates)).

All three are an ordinary sandbox and volumes in your organization. They show up in your usage and billing like any other.

Inside the sandbox, PI and its extensions run as root, and every bash command and file operation of the built-in tools runs as the unprivileged user `agent`. A command the agent runs can change `/workspace` and its home, but cannot read or change `/state`, and cannot reach the worker that drives the session.

## Quickstart

With the CLI (internal builds while this is a beta):

```bash
printf 'Bearer %s' "$LINEAR_KEY" | pt secret create linear --allow mcp.linear.app --header authorization
printf %s "$ANTHROPIC_API_KEY" | pt secret create anthropic --allow api.anthropic.com --header x-api-key

pt managed create coder --model anthropic/claude-opus-5-5 --secret anthropic --system "You are a careful software engineer."
pt managed connect coder linear https://mcp.linear.app/mcp --secret linear
pt managed chat coder                              # talk to it; Ctrl-C stops the agent, an empty line ends the chat
pt managed chat ses_… -m "And the tests?" --yes    # go on with a session, from a script
```

With the TypeScript SDK. A custom tool is a function in your own process:

```ts
const agent = await pt.agents.create({
  name: 'support', model: { provider: 'anthropic', id: 'claude-opus-5-5' }, model_secret: 'anthropic',
  tools: [{ type: 'agent_toolset' }, { type: 'custom', name: 'find_order', description: 'Looks up an order', input_schema: { type: 'object', properties: { id: { type: 'string' } } } }],
});
const session = await pt.sessions.create({ agent: agent.id });
const { text } = await session.run('Where is order 42?', {
  tools: { find_order: ({ id }) => db.orders.get(id) },
  approve: (call) => call.name !== 'bash',        // tools that ask first
  onText: (t) => process.stdout.write(t),
});
```

`run()` sends the message, answers tool calls and approvals with your functions, and returns when the agent is done. A lost connection resumes, and a message is never run twice. `send()` and `events()` are the two halves, for a server that streams to its own clients.

Over HTTP:

```bash
# 1. Store the model key as an org secret. The egress proxy injects it; nothing in the sandbox sees it.
curl -X POST "$PT_API_URL/v1/secrets" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "anthropic", "value": "'"$ANTHROPIC_API_KEY"'", "allow": ["api.anthropic.com"], "headers": ["x-api-key"]}'

# 2. Define the agent.
curl -X POST "$PT_API_URL/v1/agents" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{
  "name": "coder",
  "model": {"provider": "anthropic", "id": "claude-opus-5-5"},
  "model_secret": "anthropic",
  "system": "You are a careful software engineer.",
  "tools": [{"type": "agent_toolset", "configs": [{"name": "bash", "permission_policy": "always_ask"}]}]
}'

# 3. Start a session, send the first message, and follow the stream.
SES=$(curl -s -X POST "$PT_API_URL/v1/sessions" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"agent": "agt_..."}' | jq -r .id)
curl -X POST "$PT_API_URL/v1/sessions/$SES/events" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"events": [{"type": "user.message", "content": [{"type": "text", "text": "Create a Bun HTTP server in server.ts"}]}]}'
curl -N "$PT_API_URL/v1/sessions/$SES/events/stream?deltas=true" -H "Authorization: Bearer $PT_TOKEN"
```

The first message waits until the sandbox is up. The first session of an image also builds it, which takes a few minutes. After that, sessions boot from the cached image.

## Agents

`POST /v1/agents` creates version 1. `POST /v1/agents/{id}` updates the agent:

- **Versions.** An update creates a new version only when the configuration changed. Resending the same body does nothing.
- **Partial updates.** Omitted fields keep their value. Arrays are replaced in full. `null` clears a nullable field. `metadata` merges per key, and `null` deletes a key.
- **Optimistic concurrency.** Send `"version": N` to require that the agent is still at version N. Otherwise the call answers `409 version_conflict`.
- **Unversioned fields.** `name`, `description` and `metadata` describe the agent and are not part of a version.

| Field | Meaning |
|---|---|
| `model` | `{provider, id}` for a model PI knows (`anthropic`, `openai`, `google`, …). Any other endpoint takes `{provider, id, base_url, api}`, where `api` is `anthropic-messages`, `openai-completions` or `openai-responses`. Optional: `thinking` (`off` to `high`). |
| `model_secret` | The org [secret](secrets.md) that holds the model credential, in header mode (the default). It is bound to the session's sandbox, and the egress proxy writes it onto requests to the model host. Nothing in the sandbox can read it, but any process there can make a request it is written onto, so a command the agent runs can call the model host on your key. Binding a secret needs an org owner or admin, so a session of such an agent must be started by one (otherwise `403 owner_admin_only`). |
| `system` | The system prompt. |
| `tools` | One `agent_toolset` (the built-ins, below) plus any number of `custom` tools. |
| `mcp_servers` | Connectors: `[{name, url, headers?, secret?, permission_policy?}]`, HTTPS MCP servers the agent may call. `secret` names the org secret that holds the server's key, bound as `model_secret` is. Their tools ask before each call; `"permission_policy": "always_allow"` lets one server's run without asking. |
| `skills` | `[{name, description, content}]`, PI skills, written into the session as `SKILL.md` files. |
| `extensions` | PI packages, pinned: `npm:<name>@<exact version>` or `git:<repo>@<ref>`. They are installed once per session onto its state volume. See [Extensions](#extensions). |
| `sandbox` | The session's sandbox: `image`, `setup`, `cpu`, `ram_mb`, `disk_gb`, `cwd`. See [The sandbox](#the-sandbox). An update replaces the whole object. |

`GET /v1/agents/{id}/versions` lists the versions. `POST /v1/agents/{id}/archive` stops new sessions from using the agent, forks included; running sessions continue.

### Built-in tools

All of them act in the session's sandbox, as the user `agent`.

| Tool | Notes |
|---|---|
| `bash` | PI's bash tool. At most 80 s per call. |
| `read`, `write`, `edit`, `ls` | PI's own tools. |
| `grep`, `glob` | ripgrep where the image has it, else `grep -rn` and `find`. |
| `web_fetch` | An HTTP GET through the sandbox's egress policy. |

Turn a tool off with `{"name": "bash", "enabled": false}` in `configs`, or set `permission_policy` to `always_ask` on one tool or in `default_config`.

### Custom tools

A custom tool is one your client runs:

1. Define it as `{"type": "custom", "name", "description", "input_schema"}`.
2. The agent emits `agent.custom_tool_use`, and the session goes idle with `stop_reason.type: "requires_action"`.
3. Send `user.custom_tool_result` with `custom_tool_use_id` and `content`. The agent continues.

### The sandbox

| Field | Default | Meaning |
|---|---|---|
| `image` | Platinum's agent image | An OCI image, pinned (`python:3.12-slim`, or a digest; not `latest`). The default is Debian with Bun, Node, Python, git, ripgrep, fd, jq and build tools. |
| `setup` | `[]` | Up to 20 shell commands run as root when the image is built, after the image's own steps: packages, CLIs, anything every session needs. |
| `cpu`, `ram_mb`, `disk_gb` | 2, 4096, 10 | The sandbox's size. The defaults are held to your plan's per-sandbox limit (2 GB of RAM on the free plan); a size you name is used as it is. |
| `cwd` | `/workspace` | The tools' working directory, owned by `agent`. |

Platinum adds the worker to the image: Bun if the image has none (from apt or apk), the user `agent`, and the worker itself. The image must be Linux with `setpriv` (util-linux, on every Debian and Ubuntu image) or apk. Each distinct `image` and `setup` is built once and cached.

The agent's commands run as `agent`, so they cannot install system packages with `apt-get`. Put those in `setup`. Package managers that install into the project or the user's home (`npm`, `bun`, `pip --user`, `uv`) work as usual.

### Extensions

Extensions are PI code, and run inside PI the way they do on a laptop: in the session's sandbox, as root, with `/workspace` as `ctx.cwd`. An extension's `fs` calls, `child_process` and `pi.exec` act on the same machine the agent's tools act on, so an extension written for local PI works unchanged.

Because they run as root, extensions are trusted code: they can read the transcript on `/state` and anything the worker holds. Pin them to versions you have read.

## Sessions

`POST /v1/sessions` takes `{"agent": "agt_..."}`, or `{"agent": {"id": "agt_...", "version": 3}}` to pin a version, plus optional `title`, `metadata`, `initial_events`, `mounts`, `version_policy` (see [Updates](#updates)) and [what this session changes of its agent](#one-agent-many-sessions). A session runs the version it started with until you [move it](#updates).

### One agent, many sessions

A session can differ from its agent without a new agent or version. Every field is optional, at create, on `POST /v1/sessions/{id}` and on a fork:

| Field | Meaning |
|---|---|
| `env` | Variables for the commands the agent runs: `{"PROJECT_ID": "p_1"}`. Merged per name, `null` removes one. Stored encrypted, never read back (`env_names` lists the names). A change reaches a running session's next command, without a restart. The agent can read them: put a credential in `secrets` instead where you can. Up to 100 variables and 128 KB; `HOME`, `USER`, `LOGNAME`, `LD_*`, `PT_AGENT_*` and `PI_WORKER_*` are refused. |
| `secrets` | Names of org [secrets](secrets.md) bound to this session's sandbox, besides the model's. The egress proxy writes them onto requests; the sandbox never holds them. Needs an org owner or admin, as `model_secret` does. |
| `model`, `model_secret` | This session's model and its key, instead of the agent's. |
| `instructions` | Text added after the agent's system prompt. |

Changing `secrets`, `model`, `model_secret` or `instructions` on a live session works like a [version move](#updates): the session must be idle. The running worker takes the change at once; new `secrets` need a new sandbox, which the next request builds. A change that is saved but cannot run (a model PI does not know) answers `409 config_refused`, and the session takes no message until it is changed again. `change_not_applied` means saved, not running yet; the message says when it applies. `null` goes back to the agent's value.

### Fork

`POST /v1/sessions/{id}/fork` answers `201` with a new session that starts as a copy of this one: the model's context, the files in `/workspace`, the event history and its blobs, all as of the same moment.

- Both volumes are forked copy-on-write, so nothing is copied up front. From then on neither session sees the other's changes, and deleting one leaves the other whole.
- The session must be idle (`409 session_busy`). A running one is forked in place, a stopped one without being started; one stopped a moment ago waits until its files are saved. A message that reaches the source while it is being forked is not in the fork.
- Processes are not copied: the fork gets a sandbox of its own, built after the answer. A dev server that ran in the source has to be started again.
- Shared `mounts` stay shared: the fork mounts the same volumes, not copies.
- The body takes `title`, `metadata`, `initial_events` and the fields above; anything left out is the source's. A source with secrets needs an owner or admin to fork it.
- The fork's first event of its own is `session.forked`, with `from: {session_id, at_seq}`. `GET` answers the same as `forked_from`.

### Mounts

`mounts` attaches volumes of your organization to the session, up to 8:

```json
{"agent": "agt_...",
 "mounts": [{"volume": "vol_user_marko", "path": "/mnt/home"},
            {"volume": "vol_team_docs", "path": "/mnt/docs", "read_only": true}]}
```

- One agent, many users: give each user a volume of their own ([volumes](volumes.md)) and mount it into each of their sessions. Their files are there in every conversation.
- A mounted volume is shared: every session that mounts it sees the same files, at the same time. Two sessions writing the same file is yours to avoid.
- A writable mount needs the caller's own `volumes:write`, a read-only one `volumes:read`.
- A path is absolute and in normal form, and may not be at, under or above the system (`/usr`, `/etc`, `/opt`, …), `/state`, `/tmp`, the working directory, or another mount. The agent is told where its mounts are.
- A session's own volumes (its state and workspace) cannot be mounted into another session.
- Anyone who can use the session (`agents:read` / `agents:write`) reaches its mounts through the files API, as its agent does.
- Mounts are fixed for the session's life, and stay mounted across restarts and new sandboxes. Deleting the session leaves them as they are.

### Files

| Call | What it does |
|---|---|
| `GET /v1/sessions/{id}/files?path=` | A directory: `{"type": "directory", "path", "entries": [{name, type, size, modified_at}]}`. A file: its bytes. |
| `PUT /v1/sessions/{id}/files?path=` | The request body becomes the file. Missing directories are made. Up to 100 MB. |
| `DELETE /v1/sessions/{id}/files?path=` | Deletes a file or a directory tree. |

`path` is relative to the working directory, or absolute inside it or inside a mount. Every operation runs as the agent's user, so the API reaches exactly what the agent reaches: never `/state`. A read-only mount answers `403 read_only` to a write. Like any request, a files call wakes a stopped session.

| Call | What it does |
|---|---|
| `GET /v1/sessions/{id}` | `worker_status` (`provisioning`, `ready`, `stopped`, `failed`) and `status` (`idle`, `running`, `requires_action`), read live from the worker. `resources` names the sandbox, both volumes and the sandbox's `image_key`. |
| `POST /v1/sessions/{id}` | Change the session: `agent.version` (a number or `"latest"`), `version_policy`, `title`, `metadata` (merged per key, `null` deletes one). See [Updates](#updates). |
| `POST /v1/sessions/{id}/start` | Up now, if it is not. Never cuts a run: call it when a user opens a chat, before their first message. Answers once the worker is up. |
| `POST /v1/sessions/{id}/fork` | A new session with this one's transcript, files and history. See [Fork](#fork). |
| `POST /v1/sessions/{id}/restart` | Restart now: a fresh PI process (the sandbox boots again, its kept memory is dropped), in a new sandbox if the current one is out of date. `{"agent": {"version": "latest"}}` moves it first (reboot to latest). Answers once the worker is up. |
| `GET /v1/sessions/{id}/logs?tail=` | What explains the session: its lifecycle log and its worker's log. See [Logs](#logs). Never wakes a stopped session. |
| `POST /v1/sessions/{id}/events` | Send 1 to 50 events. Answers with the events as they were recorded, each with its `seq`. |
| `GET /v1/sessions/{id}/messages?before=&limit=` | The session as messages, newest page first. See [History](#history). |
| `GET /v1/sessions/{id}/events?after=&limit=&types=` | The recorded events after a `seq`; `order=desc&before=` for newest first; `types=a,b` to filter. |
| `GET /v1/sessions/{id}/events/stream?after=&deltas=&view=` | SSE. Replays the events after `after`, then follows live. Each frame's `id` is the event's `seq`, so `Last-Event-ID` resumes a dropped stream exactly. `deltas=true` adds `agent.message_delta` and `agent.thinking_delta` text chunks, which are streamed but never recorded. `view=messages` streams whole messages instead (see [History](#history)). |
| `POST /v1/sessions/{id}/blobs`, `GET /v1/sessions/{id}/blobs/{blob}` | Large content by reference. See [Large content](#large-content). |
| `POST /v1/sessions/{id}/stop` | Stops the sandbox. The volumes stay, and so does its memory: the next request resumes the same processes, on whatever was changed meanwhile. |
| `DELETE /v1/sessions/{id}` | Deletes the sandbox, both volumes and the journaled history. The session is `deleting` until all of it is gone; a failed teardown keeps it `deleting` with the error, and the same call retries it. |

A session's sandbox also stops by itself after 30 idle minutes. The next request to its session starts it again, or builds a new one on the session's volumes if it is gone or out of date.

### Events

You send:

| Event | Fields |
|---|---|
| `user.message` | `content`: text blocks `{type: "text", text}` and image blocks: `{type: "image", data, mime_type}` (inline base64), `{type: "image", blob}` (uploaded first) or `{type: "image", path}` (a file in the session). A message sent while the agent is running steers the current run. Optional `client_id`: your own id for it. The same id again is answered with the event it was recorded as and never run twice, and nothing else in that batch is applied again, so a send can be retried safely. A fork starts with no used ids. |
| `user.interrupt` | Stops the current run. Answered at once; `session.status_idle` says when the run is over. |
| `user.tool_confirmation` | `tool_use_id`, `result` (`allow` or `deny`), optional `deny_message`. |
| `user.custom_tool_result` | `custom_tool_use_id`, `content` (as in `user.message`), optional `is_error`. |

The session records:

| Event | Fields |
|---|---|
| `session.status_running`, `session.status_idle` | Idle carries `stop_reason`: `end_turn`, `requires_action` (with `event_ids`), `interrupted` or `error`. |
| `session.status_rescheduled` | The sandbox restarted during a run. The run was cut, and the session is idle again. |
| `session.updated` | The session is on another agent version (`agent_version: {from, to}`) or worker release (`worker: {from, to}`). |
| `agent.message`, `agent.thinking` | The model's text and its thinking, once per model response. |
| `agent.tool_use`, `agent.tool_result` | A tool call with `evaluated_permission` (`allow` or `ask`), and its result. |
| `agent.custom_tool_use` | A custom tool call for your client to run. |
| `span.model_request_end` | The model and its token usage. |
| `session.forked` | The first event of a fork's own: every event before it is the history it came with. |
| `session.error` | A run failed. The message says why. |

Every recorded event has an `id`, a `seq` (1, 2, 3… with no gaps) and `processed_at`. Recorded content never holds bytes: an image is `{type: "image", blob, mime_type, size}`, and a text over 256 kB is a 16 kB preview with `truncated: true`, `blob` and `size`.

### History

The event log is the record; `GET /v1/sessions/{id}/messages` is how a chat reads it. A message is something the user said, or one model response:

```jsonc
{"id": "msg_0000000012", "seq": 6, "role": "assistant", "status": "complete",   // streaming | complete | error | interrupted
 "blocks": [
   {"type": "reasoning", "text": "…"},
   {"type": "text", "text": "Running the tests."},
   {"type": "tool_call", "id": "call_9", "name": "bash", "input": {"command": "npm test"}, "custom": false,
    "permission": "ask", "status": "completed",                                  // pending | running | completed | error | denied
    "result": [{"type": "text", "text": "…"}]}
 ],
 "usage": {"input_tokens": 1411, "output_tokens": 51, "…": 0}, "model": "anthropic/claude-opus-5-5",
 "created_at": "…", "updated_at": "…", "rev": 14, "first_event_seq": 12, "last_event_seq": 14}
```

- Pages come newest first: `?limit=40` (the default; 200 at most) answers the last 40 messages, oldest first, with `has_more`. The next page back is `?before=<the first message's seq>`. A page also stops at about 2 MiB; its newest message is always whole.
- Every page carries `last_event_seq`: open the stream with `after=<last_event_seq>` and nothing between the page and the stream is lost.
- History never wakes a stopped session. Its worker copies every event and blob to the control plane as it records them (`/state/journal.json` says how far), and a stopped session's events, messages, blobs and stream are served from that copy. A session the platform stopped while idle is found stopped first, never resumed by a read. While the sandbox runs, reads come from its worker, exact to the last event. A stream of a stopped session ends when the session wakes or after 10 minutes; reconnect with `Last-Event-ID`.
- `rev` is the seq of the last event that changed the message. `view=messages` on the stream sends a message whole each time it changes, with `id: <rev>`: keep the highest rev per message. `Last-Event-ID` resumes it exactly.

A typical chat: load `/messages`, render it, open `/events/stream?view=messages&deltas=true&after=<last_event_seq>`, and render `agent.message_delta` text until the message it belongs to arrives.

### Large content

Bytes never go into the log. Upload them once, and refer to them:

```bash
curl -X POST "$PT_API_URL/v1/sessions/$SES/blobs" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: image/png" --data-binary @screenshot.png
# {"blob": "sha256:…", "mime_type": "image/png", "size": 48213}
```

- `{type: "image", blob}` in a message refers to it. Inline base64 (`data`) still works, up to 10 MB an image, and is stored as a blob the same way; `{type: "image", path}` takes a file from the session (read as the agent).
- The same bytes are one blob, however often they are sent.
- `GET /v1/sessions/{id}/blobs/{blob}` returns the bytes with their media type, cacheable for good. Every blob and file is served inert (`X-Content-Type-Options: nosniff`, a sandboxing CSP); a type a browser would run (HTML, SVG, script) is an attachment.
- The model still gets the real image and the whole text: the worker reads the blobs back when it hands content to PI.
- A blob holds up to 50 MB. One `POST /events` carries up to 25 MB (`413 body_too_large`): send larger content as a blob.
- Blobs live on the state volume (`/state/blobs`, root only), with the session.

## Updates

A session runs one agent version at a time, and a sandbox built from one image. A change that needs no other sandbox is taken by the running worker, in the same process and with the conversation. One that does (image, setup, size, bound secrets) replaces the sandbox on the same volumes, at the next request.

| Change | How it reaches a session |
|---|---|
| A new agent version (prompt, tools, model, MCP servers, skills, extensions) | New sessions take the latest version. A running session keeps its own until you move it: `POST /v1/sessions/{id}` with `{"agent": {"version": "latest"}}` or a version number. The session must be idle (`409 session_busy` otherwise). Its running worker takes the version at once; a stopped session has it before its next message. |
| A new version whose `sandbox` differs (image, setup, size, cwd) | As above, but the sandbox is stopped, and the next request builds a new one from the new image, on the same volumes. The first session of a new image waits for its build. |
| A new release of the worker or of PI | Applied when a session's sandbox next starts after being stopped: idle sessions stop by themselves after 30 minutes, and `POST /restart` applies it now. A running sandbox is never replaced under a client. |
| A restart | `POST /v1/sessions/{id}/restart`. A run in flight is cut, and the session says so (`session.status_rescheduled`). With `{"agent": {"version": "latest"}}` it reboots onto the latest version in one call, idle or not. |

### Follow the latest version

A session's `version_policy` says how it takes new agent versions:

| Policy | Behavior |
|---|---|
| `pinned` (default) | The session keeps its version until you move it. |
| `latest` | Before a `user.message` is delivered, a session whose agent has a newer version moves to it, if the session is idle. A message sent while the agent is running or waiting on you is delivered at once, on the current version, and the move waits for a message that finds it idle. |

Set it at create (`"version_policy": "latest"`) or later with `POST /v1/sessions/{id}`. Each move is a `version_moved` entry in the session's lifecycle log (`by: "auto"`), and a `session.updated` event in its event log.

Each time a session gets another agent version or worker release, its event log records `session.updated`, with `agent_version: {from, to}` and `worker: {from, to}` (either may be null).

## Logs

`GET /v1/sessions/{id}/logs?tail=200` answers:

```jsonc
{
  "session_id": "ses_…", "worker_status": "ready", "error": null,
  "lifecycle": [            // what the control plane did, and why, newest last (the last 100 are kept)
    {"at": "…", "op": "created", "agent_version": 1, "version_policy": "latest", "mounts": []},
    {"at": "…", "op": "volumes_created", "ms": 640},
    {"at": "…", "op": "ready", "sandbox_id": "sbx_…", "how": "built", "ms": 5200, "total_ms": 5840},
    {"at": "…", "op": "version_moved", "from": 1, "to": 2, "by": "auto"},
    {"at": "…", "op": "sandbox_built", "reason": "outdated", "replaced": "sbx_…", "ms": 7100}
  ],
  "worker": {"source": "worker", "lines": [   // the worker's own log, JSON lines
    {"at": "…", "event": "booted", "agent_version": 2, "worker": "…", "model": "anthropic/claude-opus-5-5", "extensions": [], "tools": ["bash", "read"]},
    {"at": "…", "event": "session_event", "seq": 14, "type": "agent.tool_result", "tool": "bash", "is_error": false, "ms": 812},
    {"at": "…", "event": "request", "method": "POST", "path": "/v1/events", "status": 200, "ms": 3},
    {"at": "…", "event": "error", "where": "run", "message": "…"}
  ]}
}
```

| Lifecycle `op` | Meaning |
|---|---|
| `created`, `volumes_created`, `ready`, `provision_failed` | The session's start, with timings and the error if it failed. |
| `woke`, `sandbox_built`, `wake_failed` | A stopped session coming back. `sandbox_built` says why a new sandbox was made: `first`, `gone`, `broken`, `would_not_start`, `outdated`. |
| `version_moved`, `auto_update_deferred`, `version_policy` | Version changes, `by` `request`, `auto` or `restart`; a deferred move says why. |
| `forked`, `overrides_changed` | A fork, with the volume versions it was made at; a change of model, secrets or instructions. |
| `sync_failed` | The worker did not take a changed configuration, and why. |
| `restarted`, `stopped`, `deleted` | The calls of the same name. |

The worker's log lives on the state volume (`/state/logs/worker.log`, capped at 5 MB, one previous file kept), so it reaches back past sandboxes that were replaced. It records what happened: boots, extension installs, every recorded event with tool durations, requests, refusals, errors. It never records message text, tool input or output, or credentials. When the worker cannot answer, `worker.source` is `sandbox`: the sandbox's own log of the worker's output.

## Where the transcript lives

Nothing of a conversation is stored in the control plane's database. The state volume holds it:

```text
/state/sessions/*.jsonl   PI's own session file: the model's context, in PI's native format
/state/events.jsonl       the event log above, one JSON line per event, fsynced before it is sent
/state/pi-agent/          the session's installed PI extensions
/state/boot.json          the agent version and worker release it last booted on
/state/logs/worker.log    the worker's log (see Logs)
/state/blobs/             large content by sha256 (see Large content)
```

The workspace volume holds `/workspace`: whatever the agent and its tools wrote there.

Both volumes are ordinary [volumes](volumes.md) in your organization. While the session is stopped, you can mount them in a sandbox of your own and read the files. `DELETE /v1/sessions/{id}` deletes them with the session.

## Limits

- 200 sessions running per organization at a time. Stopped sessions do not count; each still holds two volumes.
- One `bash` call runs at most 80 s.
- Images in `user.message` are PNG, JPEG, GIF or WebP: inline up to 10 MB each, as a blob up to 50 MB.
- One `POST /events` carries up to 25 MB; a blob up to 50 MB; a file through the files API up to 100 MB.
- Up to 8 mounts per session.
