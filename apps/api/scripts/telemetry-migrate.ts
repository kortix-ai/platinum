// Brings the telemetry store's schema up to this release (src/telemetry/migrate.ts). Run by infra/deploy-bundle.sh
// before the swap, and by hand:
//
//   PT_TELEMETRY_OWNER_URL=... PT_TELEMETRY_READ_URL=... PT_TELEMETRY_WRITE_URL=... bun scripts/telemetry-migrate.ts
//
// Exits 0 and says nothing without an owner URL. Ends within 90 seconds whatever the store does. A failure exits 1 and
// is reported to the operator; the deploy goes on, and the release reads and writes only what the store has.
import { capabilityLost } from '../src/capabilityLoss';
import { PT_REGION } from '../src/cpRegion';
import { flushSentry, initObservability } from '../src/observability';
import { migrateStore } from '../src/telemetry/migrate';

const LIMIT_MS = 90_000;
const { PT_TELEMETRY_OWNER_URL: ownerUrl, PT_TELEMETRY_READ_URL: readUrl, PT_TELEMETRY_WRITE_URL: writeUrl } = process.env;
if (!ownerUrl) process.exit(0);

initObservability({ release: 'telemetry-migrate' });
// Past the signal below: an answer that never ends must not hold the deploy.
setTimeout(() => { console.error('[telemetry] schema: no end after 100 s; giving up'); process.exit(1); }, LIMIT_MS + 10_000).unref();
try {
  if (!readUrl || !writeUrl) throw new Error('PT_TELEMETRY_READ_URL and PT_TELEMETRY_WRITE_URL must be set too');
  const applied = await migrateStore({ ownerUrl, readUrl, writeUrl, region: PT_REGION, signal: AbortSignal.timeout(LIMIT_MS), log: (l) => console.log(`[telemetry] schema: ${l}`) });
  console.log(`[telemetry] schema: ${applied.length ? `applied ${applied.join(', ')}` : 'up to date'}; self-test passed`);
  process.exit(0);
} catch (e: any) {
  capabilityLost('telemetry.schema', `the telemetry store's schema step failed: ${e?.message ?? e}. The deploy goes on; what needs the new schema stays off until a deploy's step passes.`);
  await flushSentry(5_000);
  process.exit(1);
}
