// One-shot backfill: encrypt any webhook still holding a plaintext `secret`
// into `secret_enc` (AES-256-GCM via secrets.ts), then null the plaintext so no
// cleartext signing secret remains in the DB. Idempotent — skips rows already
// encrypted. Run on the CP (needs DATABASE_URL + PT_SECRETS_KEY):
//   cd /opt/platinum/apps/api && set -a; . /etc/platinum.env; set +a; bun scripts/backfill-webhook-enc.ts
// webhooks is a GLOBAL table (src/db/ownership.ts), so both the read and the
// write go to the global database: on a regional control plane `db` is a
// read-only copy and the UPDATE died with 42501 (backfill-webhook-enc.int.test.ts).
// Reading there too means the rows decided on are the rows written.
import { dbGlobal } from '../src/db/global';
import { webhooks } from '../src/db/schema';
import { encrypt } from '../src/secrets';
import { eq } from 'drizzle-orm';

const rows = await dbGlobal.select().from(webhooks);
let done = 0, skipped = 0;
for (const w of rows) {
  if (w.secretEnc) { skipped++; continue; }   // already encrypted
  if (!w.secret)   { skipped++; continue; }    // nothing to encrypt
  await dbGlobal.update(webhooks)
    .set({ secretEnc: encrypt(w.secret), secret: null })
    .where(eq(webhooks.id, w.id));
  done++;
  console.log(`encrypted ${w.id}`);
}
console.log(`backfill complete: ${done} encrypted, ${skipped} skipped (of ${rows.length})`);
process.exit(0);
