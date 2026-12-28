// Backfill webhook signing secrets to the format flags.webhook_secret_aad selects.
// Run on the CP (needs DATABASE_URL + PT_SECRETS_KEY):
//   cd /opt/platinum/apps/api && set -a; . /etc/platinum.env; set +a; bun scripts/backfill-webhook-enc.ts [--downgrade]
//
//   - A plaintext `secret` is encrypted into `secret_enc` in the configured
//     format and the plaintext is nulled, so no cleartext signing secret
//     remains in the DB (the original job of this script).
//   - Flag ON: a legacy `{n,c}` row is re-encrypted to `{v:2,n,c}`, bound to its
//     webhook id and org (webhookSecret.ts). Run this once after turning the
//     flag on; webhooks created before the flip are otherwise legacy forever.
//   - Flag OFF: legacy rows are left as they are and counted.
//   - --downgrade (flag must be OFF): v2 rows go back to `{n,c}`. Only for a
//     rollback past the build that introduced v2 — an older control plane
//     cannot open v2 and fails those deliveries.
//   - PT_SECRETS_PREVIOUS_KEY set (a PT_SECRETS_KEY rotation, secrets.ts): a
//     row that only the previous key opens is re-sealed under PT_SECRETS_KEY
//     in the format it already has ("rekeyed"), and a row neither key opens is
//     FAILED. The last line says how many rows still need the previous key, and
//     the exit code is 0 only if none does, none FAILED and none was changed
//     meanwhile. Every other action re-seals under PT_SECRETS_KEY too.
//
// Idempotent: a row already in the target format is skipped, so a second run
// changes nothing. Every new ciphertext is opened and compared with the
// plaintext before it is written, and the UPDATE only lands if the row still
// holds what was read (two runs at once cannot clobber each other). A row
// that does not decrypt is reported and left untouched, and the exit code is
// 1 so it is not missed. Nothing secret is printed: ids, counts, and of an error
// fixed words and a known code (rekey.ts told), as its message can quote a row.
//
// webhooks is a GLOBAL table (src/db/ownership.ts), so both the read and the
// write go to the global database: on a regional control plane `db` is a
// read-only copy and the UPDATE died with 42501 (backfill-webhook-enc.int.test.ts).
// Reading there too means the rows decided on are the rows written.
import { webhooks } from '../src/db/schema';
import { openWebhookSecret, sealWebhookSecret, webhookSecretKey, webhookSecretVersion } from '../src/webhookSecret';
import { parseSecretKeys } from '../src/secrets';
import { and, eq, isNull, sql } from 'drizzle-orm';

function die(msg: string): never {
  console.error(`[backfill-webhook-enc] ${msg}`);
  process.exit(2);
}

/** Why a row was not done, in words of this file. */
class Undone extends Error {}
let say = (_: unknown): string => 'an error before anything was read. Is DATABASE_URL right?';
const stop = (e: unknown): never => { console.error(`[backfill-webhook-enc] STOPPED: ${say(e)}`); process.exit(3); };
process.on('uncaughtException', stop); process.on('unhandledRejection', stop);
// Only now what reads the address of the database: the error of one that is wrong has all of it, the password too.
const { told } = await import('../src/rekey/rekey').catch(stop);
say = told;
const { dbGlobal } = await import('../src/db/global').catch(stop);
const { cfgBool, configLoaded, K, loadConfig } = await import('../src/config').catch(stop);

let rotating = false;
try { rotating = parseSecretKeys().previous !== null; } catch (e) { die((e as Error).message); }   // names the setting, never a key
await loadConfig();
// The flag decides the format written. A failed read would look like "off",
// which is the wrong answer to act on for either direction.
if (!configLoaded()) die(`could not load config from the database; refusing to guess ${K.WEBHOOK_SECRET_AAD}.`);
const bound = cfgBool(K.WEBHOOK_SECRET_AAD);
const downgrade = process.argv.includes('--downgrade');
if (downgrade && bound) {
  die(`--downgrade with ${K.WEBHOOK_SECRET_AAD} on would race the control plane, which writes v2 again. Turn the flag off first.`);
}
console.log(`${K.WEBHOOK_SECRET_AAD}=${bound}${downgrade ? ' (--downgrade)' : ''}: writing ${bound ? 'v2' : 'legacy'}` +
  (rotating ? '; PT_SECRETS_PREVIOUS_KEY set: re-keying rows sealed under it' : '; PT_SECRETS_PREVIOUS_KEY not set: this run says nothing about keys'));

const rows = await dbGlobal.select().from(webhooks);
const n = { encrypted: 0, reencrypted: 0, downgraded: 0, rekeyed: 0, legacyLeft: 0, skipped: 0, raced: 0, failed: 0 };
let stillPrevious = 0;   // rows that, after this run, only the previous key opens
for (const w of rows) {
  const ctx = { webhookId: w.id, orgId: w.orgId };
  const version = w.secretEnc ? webhookSecretVersion(w.secretEnc) : null;
  let action: 'encrypted' | 'reencrypted' | 'downgraded' | 'rekeyed';
  // During a rotation, every stored row is opened once to learn its key.
  const under = rotating && w.secretEnc && version !== null ? webhookSecretKey(w.secretEnc, ctx) : null;
  if (rotating && w.secretEnc && version !== null && under === null) {
    n.failed++; console.log(`FAILED ${w.id}: opens under neither PT_SECRETS_KEY nor PT_SECRETS_PREVIOUS_KEY`); continue;
  }
  if (!w.secretEnc) {
    if (!w.secret) { n.skipped++; continue; }   // nothing to encrypt
    action = 'encrypted';
  } else if (version === 1 && bound) {
    action = 'reencrypted';
  } else if (version === 2 && downgrade) {
    action = 'downgraded';
  } else if (under === 'previous') {
    action = 'rekeyed';
  } else if (version === 1) {
    n.legacyLeft++; continue;
  } else if (version === 2) {
    n.skipped++; continue;                      // already v2
  } else {
    n.failed++; console.log(`FAILED ${w.id}: unrecognised secret_enc format`); continue;
  }
  try {
    let plaintext = w.secret;
    if (action !== 'encrypted') try { plaintext = openWebhookSecret(w.secretEnc, ctx); } catch { throw new Undone('no key that is set opens it'); }
    if (!plaintext) throw new Undone('empty secret');
    // A re-key keeps the row's format; the other actions write the one asked for.
    const next = sealWebhookSecret(plaintext, ctx, { bound: action === 'rekeyed' ? version === 2 : action !== 'downgraded' && bound });
    if (openWebhookSecret(next, ctx) !== plaintext) throw new Undone('round trip mismatch');
    if (rotating && webhookSecretKey(next, ctx) !== 'current') throw new Undone('new ciphertext is not under PT_SECRETS_KEY');
    const unchanged = action === 'encrypted'
      ? and(eq(webhooks.id, w.id), isNull(webhooks.secretEnc), eq(webhooks.secret, w.secret!))
      : and(eq(webhooks.id, w.id), sql`${webhooks.secretEnc} = ${JSON.stringify(w.secretEnc)}::jsonb`);
    const set = action === 'encrypted' ? { secretEnc: next, secret: null } : { secretEnc: next };
    const done = await dbGlobal.update(webhooks).set(set).where(unchanged).returning({ id: webhooks.id });
    if (!done.length) {
      n.raced++; console.log(`raced ${w.id}: changed since read, left as it is`);
      if (under === 'previous') stillPrevious++;
      continue;
    }
    n[action]++;
    console.log(`${action} ${w.id}`);
  } catch (e) {
    n.failed++; console.log(`FAILED ${w.id}: ${e instanceof Undone ? e.message : told(e)}`);
    if (under === 'previous') stillPrevious++;
  }
}
console.log(
  `backfill complete: ${n.encrypted} encrypted, ${n.reencrypted} re-encrypted to v2, ${n.downgraded} downgraded to legacy, ` +
  `${n.rekeyed} re-keyed, ${n.legacyLeft} legacy left (flag off), ${n.skipped} skipped, ${n.raced} raced, ${n.failed} failed (of ${rows.length})`,
);
if (rotating) {
  console.log(`still sealed under PT_SECRETS_PREVIOUS_KEY: ${stillPrevious}` +
    (n.failed ? `, and ${n.failed} FAILED: keep every old key` : n.raced ? `, and ${n.raced} changed meanwhile: run this again` : ', and every row opens under PT_SECRETS_KEY'));
}
process.exit(n.failed || (rotating && n.raced) ? 1 : 0);
