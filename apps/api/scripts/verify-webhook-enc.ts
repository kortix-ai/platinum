// Read-only verifier: for every webhook row, report whether the secret is
// encrypted (secret_enc set, plaintext null) and whether secret_enc actually
// decrypts back to a usable signing secret. Proves the encrypt→DB→decrypt path
// the emitter relies on. Run on the CP with DATABASE_URL + PT_SECRETS_KEY.
// `format` is 1 for the legacy context-free `{n,c}` and 2 for the row-bound
// `{v:2,n,c}` (webhookSecret.ts); legacy-remaining is what the backfill with
// flags.webhook_secret_aad on still has to re-encrypt.
import { db } from '../src/db/client';
import { webhooks } from '../src/db/schema';
import { openWebhookSecret, webhookSecretVersion } from '../src/webhookSecret';

const rows = await db.select().from(webhooks);
let plaintextRemaining = 0, legacyRemaining = 0;
for (const w of rows) {
  let decOk = false, decLen = 0;
  try {
    const s = w.secretEnc ? openWebhookSecret(w.secretEnc, { webhookId: w.id, orgId: w.orgId }) : '';
    decOk = !!s; decLen = s.length;
  } catch { decOk = false; }
  const format = w.secretEnc ? webhookSecretVersion(w.secretEnc) : null;
  if (w.secret) plaintextRemaining++;
  if (format === 1) legacyRemaining++;
  console.log(JSON.stringify({ id: w.id, encSet: !!w.secretEnc, format, plaintextNull: w.secret == null, decryptOk: decOk, secretLen: decLen }));
}
console.log(`SUMMARY: ${rows.length} webhook(s), plaintext-remaining=${plaintextRemaining} (must be 0), legacy-remaining=${legacyRemaining}`);
process.exit(0);
