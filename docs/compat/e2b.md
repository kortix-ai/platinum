---
title: E2B SDK compatibility
icon: Plug
---

Point the E2B SDK at Platinum — a Platinum API key and the E2B domain of your Platinum host, no code changes.

```sh
export E2B_API_KEY=pt_live_...
export E2B_DOMAIN=e2b.platinum.dev
```

```ts
import { Sandbox } from 'e2b';

const sandbox = await Sandbox.create('base');
const result = await sandbox.commands.run('echo hello');
await sandbox.files.write('/tmp/value.txt', 'value');
console.log(result.stdout, await sandbox.files.read('/tmp/value.txt'));
await sandbox.kill();
```

Platinum maps the `base` template to `pt-base`. Lifecycle, paginated listing, foreground commands, and common file operations run as native sandbox operations, and `Sandbox.setTimeout` maps to the idle-stop timer.

Command output returns after the command finishes, not streamed live. Background processes, reconnectable sessions, PTYs, file watches, template builds, snapshots, and volumes return an explicit unsupported-operation error.
