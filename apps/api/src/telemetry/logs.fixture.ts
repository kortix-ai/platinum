// The telemetry process with the log reader in it, for logs.int.test.ts to run and to kill.
// Run: bun src/telemetry/logs.fixture.ts <dir> <socket> [real], with PT_TELEMETRY_WRITE_URL and PT_VM_DATA_ROOT.
import { startLogExport } from './logExport';
import { startLogs } from './logs';
import { openTelemetry } from './process';

const [dir, socket, real] = process.argv.slice(2);
// So that a test can see the next day begin.
let ahead = 0;
const clock = Date.now;
Date.now = () => clock() + ahead;
const t = await openTelemetry({ writeUrl: process.env.PT_TELEMETRY_WRITE_URL!, dir: dir!, ...(real ? {} : { lingerMs: 100, paceMs: 20, backoffMs: 200, tellMs: 1_000, saveMs: 200 }) });
// A receiver of the test is on this machine, where a target may not be.
const exported = startLogExport(t, { post: (url, { port: _p, refuse: _r, timeoutMs, signal, ...init }) => fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.any([signal!, AbortSignal.timeout(timeoutMs!)]) }) });
const logs = startLogs(t, exported.take);
await t.listen(socket!);
process.on('SIGTERM', async () => { await logs.stop(); await exported.stop(); await t.stop(); process.exit(0); });
setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 50);
let peak = 0;
t.route('test-status', 1024, () => ({ logs: logs.status(), process: t.status(), peak }));
t.route('test-ahead', 1024, ({ bytes }) => { ahead = JSON.parse(new TextDecoder().decode(bytes)); return {}; });
console.log('ready');
