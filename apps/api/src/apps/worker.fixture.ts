// A control plane that only deploys: run by deploy.int.test.ts in a process of
// its own so that it can be killed. argv[2], when given, is the point of a
// deploy to stop at: it says so on stdout and hangs there until it is killed.
import { loadConfig } from '../config';
import { TUNING, __setAppsPauseForTests, kickApps } from './worker';

Object.assign(TUNING, { pollMs: 60, drainMs: 500, healthMaxMs: 5000, leaseMs: 800 });
const at = process.argv[2];
if (at) {
  __setAppsPauseForTests(async (point) => {
    if (point !== at) return;
    console.log(`PAUSED ${point}`);
    await new Promise(() => {});
  });
}
await loadConfig(); // flags.apps_enabled, which the rig turned on
setInterval(kickApps, 100);
kickApps();
