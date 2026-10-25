// The smallest useful loop: create a sandbox, run a command, clean up.
//
//   PT_API_URL=… PT_TOKEN=… bun examples/01-create-exec-delete.ts

import { Platinum } from '../src/index.js';   // published: import { Platinum } from '@platinum-dev/sdk'

const dn = new Platinum({ token: process.env.PT_TOKEN!, url: process.env.PT_API_URL });

// waitForRunning holds the POST server-side until the VM is ready — one round-trip.
const sbx = await dn.sandboxes.create(
  { template: 'pt-base', env: { GREETING: 'hello' } },
  { waitForRunning: true },
);
console.log(`created ${sbx.id}`);

const r = await sbx.exec(['uname', '-a']);
console.log(`exit=${r.exit_code}`, r.stdout.trim());

const w = await sbx.sh('echo "$GREETING from $(hostname)"');
console.log(w.stdout.trim());

await sbx.delete();
console.log('deleted');
