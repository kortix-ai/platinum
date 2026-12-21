// Another control plane's proxy, for vms.int.test.ts: visits the hosts it is
// told to, and says who answered. argv[2] 'told': it hears what other processes
// announce (accessChange.ts), as server.ts has every one do.
import { loadConfig } from '../config';
import { proxySandboxRequest } from '../sandboxProxy';
import { installAccessChangeWake } from './accessChange';

await loadConfig(); // flags.apps_enabled, which the rig turned on
if (process.argv[2] === 'told') {
  const wake = await import('../dbWake');
  installAccessChangeWake(wake);
  wake.startDbWake();
  await Bun.sleep(700); // its LISTEN is out
}
console.log('@ready');
for await (const line of console) {
  const { hosts, n } = JSON.parse(line) as { hosts: string[]; n: number };
  const got = new Set<string>();
  for (let i = 0; i < n; i++) for (const host of hosts) {
    const r = await proxySandboxRequest(new Request(`http://${host}/`, { headers: { host } }));
    got.add(r.status === 200 ? await r.text() : String(r.status));
  }
  console.log(`@${JSON.stringify([...got])}`);
}
