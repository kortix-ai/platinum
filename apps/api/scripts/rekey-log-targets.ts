// Seals the addresses and headers of log targets again while PT_SECRETS_KEY is being replaced (src/secrets.ts ROTATION).
// Run it on a control-plane box once every control plane has the new key and PT_SECRETS_PREVIOUS_KEY:
//   cd /opt/platinum/apps/api && set -a; . /etc/platinum.env; set +a; bun scripts/rekey-log-targets.ts
//
// A row that only the previous key opens is sealed under PT_SECRETS_KEY. Any other is left as it is, so a second run
// changes nothing. `rev` stays: where the lines go is the same, and nothing is sent to the telemetry processes again.
//
// What is written was opened and compared first, and only if the row still holds what was read. A row that neither key
// opens is told and left, and the exit code is 1. It prints ids and counts, never an address or a header. The last line
// says how many rows the previous key is still needed for: at 0 it can go, as far as log targets are concerned.
import { and, eq, sql } from 'drizzle-orm';
import { openTo, sealTo, sealedWith } from '../src/apps/logTargets';
import { appLogTargets } from '../src/apps/schema';
import { dbGlobal } from '../src/db/global';
import { secretsRotating } from '../src/secrets';

if (!secretsRotating()) console.log('PT_SECRETS_PREVIOUS_KEY is not set: this only looks whether PT_SECRETS_KEY opens every row');
const rows = await dbGlobal.select({ id: appLogTargets.id, orgId: appLogTargets.orgId, secretEnc: appLogTargets.secretEnc }).from(appLogTargets).orderBy(appLogTargets.id);
const n = { rekeyed: 0, current: 0, raced: 0, failed: 0 };
let previous = 0;
for (const t of rows) {
  const key = sealedWith(t);
  if (key === 'current') { n.current++; continue; }
  if (!key) { n.failed++; console.log(`FAILED ${t.id}: neither key opens it`); continue; }
  try {
    const to = openTo(t);
    if (!to) throw new Error('it is not an address');
    const secretEnc = sealTo(to, t), next = { ...t, secretEnc };
    if (sealedWith(next) !== 'current' || !Bun.deepEquals(openTo(next), to)) throw new Error('what was sealed is not what was opened');
    const [done] = await dbGlobal.update(appLogTargets).set({ secretEnc })
      .where(and(eq(appLogTargets.id, t.id), sql`${appLogTargets.secretEnc} = ${JSON.stringify(t.secretEnc)}::jsonb`)).returning({ id: appLogTargets.id });
    if (done) { n.rekeyed++; console.log(`rekeyed ${t.id}`); }
    else { n.raced++; previous++; console.log(`raced ${t.id}: changed or deleted since it was read, left as it is`); }
  } catch (e: any) { n.failed++; previous++; console.log(`FAILED ${t.id}: ${e?.cause?.message ?? e?.message ?? e}`); }
}
console.log(`${n.rekeyed} rekeyed, ${n.current} were under PT_SECRETS_KEY, ${n.raced} raced, ${n.failed} failed (of ${rows.length})`);
console.log(`still sealed under PT_SECRETS_PREVIOUS_KEY: ${previous}${previous ? ' (run it again before the key is removed)' : ''}`);
process.exit(n.failed ? 1 : 0);
