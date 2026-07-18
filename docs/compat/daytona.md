---
title: Daytona SDK compatibility
icon: Plug
---

Point the Daytona SDK at Platinum — a Platinum API key and Platinum's Daytona endpoint, no code changes.

```sh
export DAYTONA_API_KEY=pt_live_...
export DAYTONA_API_URL=https://api.platinum.dev/api/daytona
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

Lifecycle, cursor pagination and common filters, foreground command and code execution, file transfer/list/stat/delete/find, resize, timers, and preview links run as native Platinum operations. Sessions, PTYs, GUI automation, LSP, Git, object storage, snapshot management, and volumes return an explicit unsupported-operation error.

Archive and delete timers round minutes up to Platinum's day granularity, and code execution returns text output only — chart artifacts are empty.
