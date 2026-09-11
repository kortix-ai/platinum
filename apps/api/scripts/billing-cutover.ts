#!/usr/bin/env bun
// Operator entry point for the compact-usage cutover (src/billingCutover.ts).
// Dry run by default; nothing moves without --commit.
//
//   cd apps/api
//   DATABASE_URL=… bun scripts/billing-cutover.ts             # dry run: prints blockers + current boundary, changes nothing
//   DATABASE_URL=… bun scripts/billing-cutover.ts --commit     # perform the cutover (refuses if any blocker is open)
//
// See src/billingCutover.ts's header comment for why the boundary move must be
// one atomic transaction and cannot go through
// PUT /internal/admin/config/billing.compact_read_from. This script and the
// admin GET/POST /internal/admin/billing/cutover routes are the only two ways
// to move it.
//
// There is no --force here. cutoverBlockers() exists because every one of its
// checks guards a real double-count, and an operator who could skip them from
// a CLI flag would eventually do it under pressure, at exactly the moment it
// matters most. If a blocker is a false positive for your fleet, fix what it
// is reporting — this script will not hand you a flag to skip reading it.

import { loadConfig, configLoaded, cfgString, K } from '../src/config';
import { cutoverBlockers, performCutover, verifyCutover, cutoverActor } from '../src/billingCutover';

function die(msg: string): never {
  console.error(`[billing-cutover] ${msg}`);
  process.exit(2);
}

if (!process.env.DATABASE_URL) die('DATABASE_URL is required.');

const commit = process.argv.includes('--commit');

await loadConfig();
if (!configLoaded()) {
  die('could not load config from the database — refusing to guess at billing.write_mode or the current boundary.');
}

const boundary = cfgString(K.COMPACT_READ_FROM) || null;
console.log(`current boundary (${K.COMPACT_READ_FROM}): ${boundary ?? '(unset)'}`);

const blockers = await cutoverBlockers();
if (blockers.length === 0) {
  console.log('blockers: none');
} else {
  console.log(`blockers (${blockers.length}):`);
  for (const b of blockers) console.log(`  - [${b.code}] ${b.detail}`);
}

if (!commit) {
  console.log('\nDRY RUN — nothing changed. Re-run with --commit to perform the cutover.');
  process.exit(blockers.length > 0 ? 1 : 0);
}

if (blockers.length > 0) {
  die(`refusing to commit: ${blockers.length} blocker(s) above. Nothing was changed.`);
}

const actor = cutoverActor(process.env.USER ?? 'operator');
console.log(`\ncommitting cutover as ${actor}…`);

let result: Awaited<ReturnType<typeof performCutover>>;
try {
  result = await performCutover(actor);
} catch (e: any) {
  die(`cutover failed: ${e?.message ?? e}`);
}

console.log(JSON.stringify(result, null, 2));

const verify = await verifyCutover();
console.log(`\nverify: boundary=${verify.boundary} straddling=${verify.straddling}`);
if (verify.straddling > 0) {
  console.error(`[billing-cutover] ${verify.straddling} segment(s) straddle the boundary — the cutover did NOT land cleanly. Investigate before trusting compact reads.`);
  process.exit(1);
}

console.log('\ndone. every usage reader picks up the new boundary on its next config refresh.');
process.exit(0);
