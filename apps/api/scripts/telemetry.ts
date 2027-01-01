// The telemetry process of a control-plane box (src/telemetry/process.ts), run by infra/systemd/platinum-telemetry.service.
// Ends at once, with success, where no store is configured to write to.
import { DIR, SOCKET } from '../src/telemetry/client';
import { startLogExport } from '../src/telemetry/logExport';
import { startLogs } from '../src/telemetry/logs';
import { flushSentry, initObservability } from '../src/observability';
import { openTelemetry } from '../src/telemetry/process';
import { takeTraces } from '../src/telemetry/traces';

const writeUrl = process.env.PT_TELEMETRY_WRITE_URL;
if (!writeUrl) process.exit(0);
process.umask(0o077);
initObservability({ release: process.env.PT_SOURCE_VERSION ?? 'telemetry' });

const t = await openTelemetry({ writeUrl, dir: process.env.PT_TELEMETRY_DIR || DIR });
// Whatever reads for telemetry registers here, before anyone can call.
const exported = startLogExport(t), logs = startLogs(t, exported.take);
takeTraces(t);
await t.listen(process.env.PT_TELEMETRY_SOCKET || SOCKET);
console.log(`[telemetry] ready as ${t.writer}`);

let ending = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, async () => {
  if (ending) return;
  ending = true;
  await logs.stop();
  // What the disk did not take of it is for us to know: the lines go twice, or a count is behind.
  const failed = await exported.stop().then(() => null, (e) => { console.error(`[telemetry] ${e?.message ?? e}`); return e; });
  await t.stop();
  await flushSentry(2_000);
  process.exit(failed ? 1 : 0);
});
