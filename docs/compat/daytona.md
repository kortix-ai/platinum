---
title: Daytona SDK compatibility
icon: plug
---

# Use the Daytona SDK with Platinum

Enable `flags.compat_daytona_enabled` and point the SDK at the dedicated API
base. A normal Platinum API key works without conversion.

```sh
export DAYTONA_API_KEY=pt_live_...
export DAYTONA_API_URL=https://api.example.com/api/daytona
```

```ts
import { Daytona } from '@daytona/sdk';

const client = new Daytona();
const sandbox = await client.create({ snapshot: 'pt-base' });
const result = await sandbox.process.executeCommand('echo hello');
await sandbox.fs.uploadFile(Buffer.from('value'), '/tmp/value.txt');
console.log(result.result, String(await sandbox.fs.downloadFile('/tmp/value.txt')));
await client.delete(sandbox);
```

The compatibility API serves control-plane calls under
`/api/daytona/sandbox` and toolbox calls under
`/api/daytona/toolbox/:sandboxId`. Root `/sandbox` and `/toolbox` aliases
are retained for SDK configurations that use only the control-plane origin.

Lifecycle, cursor pagination and common filters, foreground command and code
execution, file transfer/list/stat/delete/find, resize, timers, and preview
links are translated to native Platinum operations. Sessions, PTYs, GUI
automation, LSP, Git, object-storage, snapshot-management, and volume APIs
return an explicit unsupported-operation error.

Archive and delete timers round minute values up to Platinum's day granularity.
Code execution returns text output; chart artifacts are empty.
