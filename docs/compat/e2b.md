---
title: E2B SDK compatibility
icon: plug
---

# Use the E2B SDK with Platinum

Enable `flags.compat_e2b_enabled`, set `PT_E2B_DOMAIN` on the control plane,
and route both `api.<domain>` and `*.<domain>` to it.

```sh
export E2B_API_KEY=pt_live_...
export E2B_DOMAIN=e2b.example.com
```

```ts
import { Sandbox } from 'e2b';

const sandbox = await Sandbox.create('base');
const result = await sandbox.commands.run('echo hello');
await sandbox.files.write('/tmp/value.txt', 'value');
console.log(result.stdout, await sandbox.files.read('/tmp/value.txt'));
await sandbox.kill();
```

The path-addressable control plane is also available at `/api/e2b`. Host mode
is required by unmodified SDK process and filesystem clients because they derive
the per-sandbox envd hostname.

Platinum maps `base` to the `pt-base` template. Lifecycle, paginated listing,
foreground commands, and common file operations are translated to native
sandbox operations. Background processes, reconnectable sessions, PTYs,
filesystem watches, template builds, snapshots, and volume APIs return an
explicit unsupported-operation error.

`Sandbox.setTimeout` maps to Platinum's idle-stop timer. Foreground command
output is returned after the command completes rather than streamed live.
