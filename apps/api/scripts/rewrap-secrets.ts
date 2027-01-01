#!/usr/bin/env bun
// Re-encrypt stored org-secret values under the active keyring kid.
//
//   bun scripts/rewrap-secrets.ts --status      what is stored under which kid
//   bun scripts/rewrap-secrets.ts --dry-run     what would change, writing nothing
//   bun scripts/rewrap-secrets.ts               do it
//
// Safe to run against a live fleet: a rewrap changes the bytes at rest and
// nothing a host can observe — same plaintext, same generation, same routing,
// same placeholder — so a lease issued before it stays valid. Safe to
// interrupt: the walk is fenced and resumable, and re-running skips whatever
// already moved.
//
// The number that matters is `stale`. While it is above zero, removing that kid
// from the keyring breaks exactly that many secrets.
import { rewrapAll, countStale } from '../src/orgSecrets/rewrap';
import { keyringAbsent } from '../src/orgSecrets/crypto';
import { rewrapSourceKeys } from '../src/vol/source/keys';
import { rewrapLogins } from '../src/agentProfiles/chatgpt/service';

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const statusOnly = args.has('--status');
const batchSize = Number(process.argv.find((a) => a.startsWith('--batch='))?.split('=')[1] ?? 200);

if (keyringAbsent()) {
  console.error('no org-secret keyring configured (PT_SECRETS_ACTIVE_KID unset) — nothing to rewrap.');
  process.exit(1);
}

const before = await countStale();
console.log(`active kid: ${before.activeKid}`);
console.log('stored versions by kid:');
for (const [kid, n] of Object.entries(before.byKid).sort()) {
  const mark = kid === before.activeKid ? ' (active)' : kid === 'ERASED' ? ' (erased by delete)' : ' ← STALE';
  console.log(`  ${kid.padEnd(12)} ${String(n).padStart(6)}${mark}`);
}
console.log(`stale (would break if their key is removed): ${before.stale}`);
// Connected buckets' key pairs (volume_sources.keys_enc) are sealed with the same keyring.
const srcBefore = await rewrapSourceKeys({ dryRun: true });
console.log(`connected-bucket key pairs on a non-active kid: ${srcBefore.stale}`);
// ChatGPT refresh tokens (chatgpt_logins.refresh_enc), likewise.
const loginsBefore = await rewrapLogins({ dryRun: true });
console.log(`ChatGPT sign-ins on a non-active kid: ${loginsBefore.stale}`);

if (statusOnly) process.exit(before.stale === 0 && srcBefore.stale === 0 && loginsBefore.stale === 0 ? 0 : 2);
if (before.stale === 0 && srcBefore.stale === 0 && loginsBefore.stale === 0) { console.log('\nnothing to do.'); process.exit(0); }

console.log(`\n${dryRun ? 'DRY RUN — writing nothing' : 'rewrapping'} (batch ${batchSize})…`);
const r = await rewrapAll({
  batchSize, dryRun,
  onBatch: (b, i) => {
    if (b.scanned) console.log(`  batch ${i}: scanned=${b.scanned} rewrapped=${b.rewrapped} skipped=${b.skipped} conflicts=${b.conflicts} failed=${b.failed}`);
  },
});

console.log(`\nscanned=${r.scanned} rewrapped=${r.rewrapped} skipped=${r.skipped} conflicts=${r.conflicts} failed=${r.failed} batches=${r.batches}`);

if (r.conflicts > 0) {
  console.log(`\n${r.conflicts} row(s) changed while the walk was running — the fence refused them, nothing was clobbered. Re-run to pick them up.`);
}
if (r.failed > 0) {
  console.error(`\n${r.failed} row(s) COULD NOT BE OPENED. Their key is not in the keyring, or the row is corrupt.`);
  console.error('Affected secrets:', r.failedSecretIds.join(', '));
  console.error('Load the missing PT_SECRETS_KEY_<KID> and re-run. Do NOT remove any key while this is above zero.');
}

const after = await countStale();
console.log(`\nstale now: ${after.stale}`);
if (after.stale === 0 && !dryRun) {
  console.log(`every stored value is on ${after.activeKid}. The previous key can now be removed from the keyring.`);
}
const src = srcBefore.stale ? await rewrapSourceKeys({ dryRun }) : srcBefore;
if (srcBefore.stale) {
  console.log(`connected-bucket key pairs: rewrapped=${src.rewrapped} conflicts=${src.conflicts} failed=${src.failed}`);
}
const logins = loginsBefore.stale ? await rewrapLogins({ dryRun }) : loginsBefore;
if (loginsBefore.stale) {
  console.log(`ChatGPT sign-ins: rewrapped=${logins.rewrapped} conflicts=${logins.conflicts} failed=${logins.failed}`);
}
process.exit(r.failed > 0 || src.failed > 0 || logins.failed > 0 ? 1 : 0);
