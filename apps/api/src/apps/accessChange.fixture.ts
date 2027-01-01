// A second control plane that only proxies app WebSockets: run by
// accessChange.int.test.ts in a process of its own. argv[2] is how it learns of
// a change made elsewhere: 'wake' (notifications; its sweep is put off past the
// test) or 'sweep' (no notifications; the sweep as shipped). Says READY <port>.
import { serveAppSockets } from './testRig';

const how = process.argv[2];
if (how === 'sweep') process.env.PT_DB_LISTEN_URL = 'off';
const { loadConfig } = await import('../config');
const dbWake = await import('../dbWake');
const { APP_ACCESS_SWEEP } = await import('../sandboxProxy');
(await import('./accessChange')).installAccessChangeWake(dbWake);
await loadConfig(); // flags.apps_enabled and the org's grant, which the rig set
dbWake.startDbWake();
if (how === 'wake') {
  APP_ACCESS_SWEEP.everyMs = 3600_000;
  while (!dbWake.dbWakeHealthy()) await Bun.sleep(50);
}
console.log(`READY ${(await serveAppSockets()).port}`);
