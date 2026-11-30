# @platinum-dev/deepagents

LangChain Deep Agents JavaScript sandbox backend for Platinum microVMs.
Requires Node.js 22.13+ or Bun. Tested with `deepagents@1.17.1`; peer range
`>=1.17.1 <1.18.0` keeps the supported file-tool protocol explicit.

```sh
npm install @platinum-dev/deepagents deepagents
export PT_TOKEN=your_key
# Optional: export PT_API_URL=https://api-dev.platinum.dev
```

```ts
import { createDeepAgent } from 'deepagents';
import { PlatinumSandbox } from '@platinum-dev/deepagents';

const sandbox = await PlatinumSandbox.create({ cpu: 1, ramMb: 512 });
try {
  const agent = createDeepAgent({ backend: sandbox });
  await agent.invoke({ messages: [{ role: 'user', content: 'Write hello.py and run it.' }] });
} finally {
  await sandbox.close();
}
```

Configure your model and its credentials in the application, not the sandbox.
`create` accepts SDK client options (`token`, `apiUrl`, `fetch`, `retries`,
`timeoutMs`) plus `name`, `template`, `cpu`, `ramMb`, `env`, and
`commandTimeoutMs`. Commands default to 30,000 ms; the supported range is
100–80,000 ms. stdout is followed by stderr; nonzero exits are results, and
transport failures reject. Output is not locally truncated (`truncated: false`).
The SDK/API retain their own output limits.

`pt-base` has the POSIX utilities used by BaseSandbox file tools, but not Node
or git. Use another template for those. Binary uploads/downloads return one
result per input, in order, including partial successes. Errors use Deep Agents'
`file_not_found`, `permission_denied`, `is_directory`, and `invalid_path` codes.

## One sandbox per thread

Create once when the thread starts, save `sandbox.id` in your own thread state,
and use `await PlatinumSandbox.connect(id)` on later requests. `connect` does
not restart a stopped sandbox. **`close()` deletes connected sandboxes too.**
Only close when the thread is finished, not after every agent invocation.

`createPlatinumSandboxFactory(options)` is an async creation helper: each call
creates a new sandbox, not an automatic thread cache. For middleware requiring
a synchronous backend factory, use
`createPlatinumSandboxFactoryFromSandbox(sandbox)`. It returns the same backend
and leaves lifecycle management to you, matching Daytona's factory conventions.

This is an opt-in library, with no changes to existing Platinum consumers.
Install and pass the backend only where wanted. No server feature flag is needed.

## Tests

```sh
bun install
bun run typecheck
bun test test/sandbox.test.ts  # fake API, offline
# Creates and deletes one small Development sandbox; key stays in the environment:
PLATINUM_DEV_API_KEY="$PLATINUM_DEV_API_KEY" bun test test/live.test.ts
bun run build
```

Guide: https://www.platinum.dev/docs/sdk/deepagents
