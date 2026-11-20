# @platinum-dev/mastra

Platinum sandbox provider for [Mastra](https://mastra.ai) workspaces. Agent
commands, background processes and file tools run in a Platinum sandbox: a
hardware-isolated microVM that boots in about a second, keeps memory and running
processes across stop/start, and bills only its disk while stopped.

```bash
npm install @platinum-dev/mastra @mastra/core
```

## Usage

```ts
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { PlatinumSandbox } from '@platinum-dev/mastra';

const sandbox = new PlatinumSandbox({ cpu: 2, ramMb: 2048 }); // PT_TOKEN from the environment
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });

const agent = new Agent({
  id: 'dev-agent',
  name: 'dev-agent',
  instructions: 'You are a coding agent.',
  model: 'openai/gpt-5',
  workspace,
});

const result = await agent.generate('Write fib.py, run it and show me the output.');
await workspace.destroy(); // deletes the sandbox
```

Passing `sandbox.filesystem` as the workspace filesystem backs the file tools
(`read_file`, `write_file`, `list_files`, ...) with Platinum's files API, so
they see the same disk as the commands. Relative paths resolve against the
working directory (`/workspace` by default) in both.

The provider can also be used without an agent:

```ts
const r = await sandbox.executeCommand('python3', ['-c', 'print(6 * 7)']);
const server = await sandbox.processes.spawn('python3 -m http.server 8000');
const url = await sandbox.networking.getPortUrl(8000);
await sandbox.filesystem.writeFile('notes.txt', 'hello');
await sandbox.snapshot();
await sandbox._destroy();
```

## Options

| Option | Default | Description |
| --- | --- | --- |
| `apiKey` | `PT_TOKEN` | Platinum API key. |
| `apiUrl` | `PT_API_URL`, then `https://api.platinum.dev` | API URL. |
| `client` | | An existing `Platinum` client from `@platinum-dev/sdk`, used instead of `apiKey`/`apiUrl`. |
| `id` | generated | Logical id. `start()` reattaches to the active sandbox named `mastra-<id>`, else creates it. |
| `name` | `mastra-<id>` | Sandbox name (unique among the organization's active sandboxes). |
| `sandboxId` | | Platinum sandbox id (`sbx_…`) to reattach to. Read `sandboxId` after start to persist it. |
| `reattach` | `'best-effort'` | `'required'` makes `start()` throw `SANDBOX_REATTACH_FAILED` instead of replacing a gone `sandboxId`. |
| `template` | `pt-base` | Template name or id. `pt-base` is Debian 13 with Python 3.12, pip, bash and apt-get. |
| `image` | | An image to boot instead of a template, e.g. `{ base_image: 'node:22-bookworm-slim' }`. Platinum builds it on first use and caches it by content. Mutually exclusive with `template`. |
| `cpu`, `ramMb`, `diskGb` | template's | Shape of the sandbox. |
| `region` | | Region to place the sandbox in, e.g. `eu-west`. |
| `env` | | Environment variables set on the sandbox at create (every command, process and terminal sees them). Use `setEnv()` for values that change at runtime. |
| `secrets` | | Org secrets (names or ids, at most 16). The egress proxy writes each into requests to its allowed hosts; the value never enters the sandbox. |
| `autoStopMinutes` | `0` (never) | Idle minutes before Platinum stops the sandbox. The next command starts it again. |
| `allowInternetAccess`, `network` | open | Outbound access, or a fine-grained egress policy. |
| `volumes` | | Platinum volumes to mount at create, keyed by guest path. |
| `metadata` | | Metadata stored on the sandbox. |
| `workingDirectory` | `/workspace` | Where commands start and relative paths resolve. Created if missing. |
| `pauseOnStop` | `true` | `stop()` (and `Mastra.shutdown()`) stops the sandbox, keeping memory, processes and disk. `false`: `stop()` deletes it. |
| `timeout` | `300000` | Default `executeCommand` timeout, in ms. |
| `timeouts` | | `execSyncMaxMs` (80 000), `startMs` (120 000), `fileTransferMs` (600 000), `snapshotMs` (300 000). |
| `publicPorts` | `false` | `networking.getPortUrl()` publishes ports without a token. |
| `instructions` | built in | Replaces (string) or extends (function) `getInstructions()`. |
| `onStart`, `onStop`, `onDestroy` | | Mastra lifecycle hooks. |

## How the Mastra contract maps onto Platinum

| Mastra | Platinum |
| --- | --- |
| `start()` | Create (`POST /v1/sandboxes`, waits for `running`), or reattach and `POST /start`. Reports `created` / `connected`. |
| `executeCommand()` | Timeout up to 80 s and no `onStdout`/`onStderr`/`abortSignal`: one `POST /exec`. Otherwise a managed process followed through its output stream: the callbacks stream live and an abort kills the process in the guest, resolving with a failed result and the output so far. A timeout is exit code 124 with `timedOut: true`. |
| `processes` | Managed processes (`POST /processes`). `pid` is Platinum's process handle (`p_…`); `get(pid)` reattaches from another provider instance. |
| `filesystem` | The files API (`/files`). Append, copy, move, no-clobber writes and recursive listings run as one short command in the guest. |
| `writeFiles()` | `PUT /files` per file; an explicit `mode` is applied. |
| `networking.getPortUrl()` | `POST /expose` (a signed URL, or a public one with `publicPorts`). |
| `stop()` | `POST /stop`: memory, processes and disk are kept; the next `start()` resumes them. |
| `destroy()` | `DELETE /v1/sandboxes/:id`. |
| `snapshot()` | A disk snapshot of the running sandbox. Roll back with `restoreSnapshot()`, or boot a copy with `sandbox.platinum.clone({ snapshotId })`. |
| `setEnv()` | Mastra's per-command overlay, merged into every command and process. |

A sandbox that Platinum auto-stopped is started again by the next operation, and
one deleted behind the provider's back is replaced, as other providers do.
`sandbox.platinum` is the `@platinum-dev/sdk` handle for everything else
(fork, metrics, network policy, volumes).

## Limits

- `supportsCheckpoints` is `false`: a Platinum snapshot cannot be looked up by
  name, so Mastra's `checkpointName` / `seedCheckpointName` are not supported.
- No `computer` capability (`pt-base` has no desktop) and no FUSE `mount()`;
  mount Platinum volumes with the `volumes` option instead.
- A stop detaches process handles; the processes keep running in the stopped
  VM and `processes.get(pid)` reattaches after `start()`.

## Development

```bash
(cd ../sdk-ts && bun install && bun run build)   # the SDK is bundled from source
bun install
bun run typecheck && bun test                    # offline, against an in-memory API
PT_E2E=1 PT_API_URL=https://api-dev.platinum.dev PT_TOKEN=… bun test test/live.test.ts
```
