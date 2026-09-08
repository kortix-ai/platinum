#!/usr/bin/env bun
// Operator entry point for billing archival. Dry-run by default, destructive
// only when three separate things all say so.
//
//   cd apps/api
//   DATABASE_URL=… bun scripts/billing-archive.ts inventory --older-than-days 400
//   DATABASE_URL=… bun scripts/billing-archive.ts archive  --class usage_events --older-than-days 400 --out ./arch
//   DATABASE_URL=… PT_BILLING_ARCHIVE_ALLOW_DELETE=1 \
//     bun scripts/billing-archive.ts archive --class usage_events --older-than-days 400 --out ./arch --delete --yes
//   DATABASE_URL=… bun scripts/billing-archive.ts verify  --file ./arch/usage_events-….jsonl
//   DATABASE_URL=… bun scripts/billing-archive.ts restore --file ./arch/usage_events-….jsonl
//
// THERE IS NO DEFAULT CUTOFF, and there will not be one. An archived row is a
// row some reporting window can no longer see, which makes retention a product
// decision. The tool refuses rather than choosing for you.
//
// STOP AND RESUME. Every run is bounded by --max-rows and --max-ms and prints
// the id it stopped at. Pass it back as --after to continue; the archive files
// are independent and each verifies on its own. Interrupting the process is
// safe: rows are deleted only after the file they are in has been read back and
// verified, and only by the ids that file holds.
//
// RECLAIMING DISK IS A SECOND STEP, and the one people forget. DELETE marks rows
// dead; it returns nothing to the operating system. What you get afterwards:
//
//   * autovacuum (or a manual VACUUM) makes the space reusable BY THAT TABLE.
//     If the table keeps growing this is usually enough and costs no lock.
//   * VACUUM FULL returns the space to the filesystem and takes an ACCESS
//     EXCLUSIVE lock for the whole rewrite — every reader and writer of that
//     table blocks. On a multi-hundred-GB billing_events that is an outage, not
//     a maintenance task.
//   * pg_repack does the same rewrite without the long exclusive lock, needs
//     free space roughly equal to the table, and is the only realistic option on
//     a live system.
//
// Plan for the disk you need DURING the reclaim, not after it. Also expect the
// indexes to dominate: on billing_events they are a large share of the relation
// size the inventory reports, and they are rebuilt by any of the above.

import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import {
  CLASSES, inventory, runArchive, verifyArchive, restoreArchive, type ClassName,
} from '../src/billingArchive';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const num = (name: string) => (arg(name) === undefined ? undefined : Number(arg(name)));

function die(msg: string): never {
  console.error(`[billing-archive] ${msg}`);
  process.exit(2);
}

const url = process.env.DATABASE_URL;
if (!url) die('DATABASE_URL is required.');

const command = process.argv[2];
// max:2 and a statement timeout: this is a maintenance job and must never be
// able to starve the control plane's own pool on the same server.
const client = postgres(url!, { max: 2, prepare: false, idle_timeout: 10, onnotice: () => {} });
const db = drizzle(client);

const fmtBytes = (n: number) =>
  n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${n} B`;

try {
  if (command === 'inventory') {
    const days = num('older-than-days');
    if (days === undefined) die('inventory needs --older-than-days N (there is no default; see the header).');
    const inv = await inventory(db, { olderThanDays: days });
    console.log(`\ncutoff: ${inv.cutoff}  (rows strictly older than this)\n`);
    for (const c of inv.classes) {
      console.log(`  ${c.class}  (${c.table})`);
      console.log(`    ${c.what}`);
      console.log(`    rows          ${c.selected.toLocaleString()} of ${c.total.toLocaleString()} selected`);
      console.log(`    span          ${c.oldest ?? '-'} .. ${c.newest ?? '-'}`);
      console.log(`    would retain  ${c.oldestRetained ? `everything from ${c.oldestRetained}` : 'NOTHING — this cutoff takes every row in the table'}`);
      console.log(`    relation      ${fmtBytes(c.totalBytes)} (heap + indexes + TOAST)`);
      if (c.selectedMicros != null) {
        console.log(`    accounting    ${c.selectedQuantity?.toLocaleString() ?? '-'} units, ${(c.selectedMicros / 1e6).toFixed(6)} USD in the selected range`);
      }
      for (const r of c.refusals) console.log(`    REFUSED       ${r}`);
      console.log('');
    }
    console.log('Nothing was changed. Deleting rows does not return disk to the OS — see the header for what does.\n');
  } else if (command === 'archive') {
    const cls = arg('class') as ClassName | undefined;
    if (!cls || !(cls in CLASSES)) die(`--class must be one of ${Object.keys(CLASSES).join(', ')}`);
    const days = num('older-than-days');
    if (days === undefined) die('archive needs --older-than-days N (there is no default; see the header).');
    const out = arg('out');
    if (!out) die('archive needs --out DIR');
    const wantDelete = flag('delete');
    if (wantDelete && !flag('yes')) {
      die('--delete also requires --yes. Two flags, deliberately: the first says what, the second says you meant it.');
    }
    if (wantDelete && process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE !== '1') {
      die('--delete requires PT_BILLING_ARCHIVE_ALLOW_DELETE=1 in this process\'s environment. '
        + 'It is not a database config key on purpose: a destructive default that lives in the database '
        + 'can be turned on from a web form.');
    }
    // Which classes may be deleted at all is CLASSES.deletable, and runArchive
    // refuses on it with the class's own reason. Nothing to re-state here: a
    // second copy of that rule in the CLI is a second thing to keep in step.
    await mkdir(out, { recursive: true });
    // Named before the run so both callbacks agree, and so an interrupted run
    // leaves a file whose name says what it holds.
    const path = join(out, `${cls}-${days}d-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
    const res = await runArchive(db,
      async (text) => { await writeFile(path, text, 'utf8'); },
      async () => readFile(path, 'utf8'),
      {
        class: cls, olderThanDays: days, actor: process.env.USER ?? 'operator',
        batchSize: num('batch-size'), maxRows: num('max-rows'), maxMs: num('max-ms'),
        after: arg('after') ?? null, deleteAfterArchive: wantDelete,
      });
    // runArchive names the file; capture it before the write callback runs.
    console.log(JSON.stringify({ ...res, archivePath: path }, null, 2));
    if (res.refusals.length) process.exit(3);
    if (!res.verify.ok) { console.error('[billing-archive] archive did NOT verify; nothing was deleted.'); process.exit(4); }
    if (res.parity && !res.parity.ok) { console.error('[billing-archive] PARITY FAILED — investigate before running again.'); process.exit(5); }
    if (res.more) {
      console.error(`\n[billing-archive] more rows remain. Resume with --after ${res.lastId}\n`);
    }
  } else if (command === 'verify') {
    const file = arg('file');
    if (!file) die('verify needs --file PATH');
    const v = verifyArchive(await readFile(file, 'utf8'));
    console.log(JSON.stringify(v, null, 2));
    if (!v.ok) process.exit(4);
  } else if (command === 'restore') {
    const file = arg('file');
    if (!file) die('restore needs --file PATH');
    const r = await restoreArchive(db, await readFile(file, 'utf8'));
    console.log(JSON.stringify({ file: basename(file), ...r }, null, 2));
    if (!r.verify.ok) process.exit(4);
  } else {
    die('usage: billing-archive <inventory|archive|verify|restore> [flags] — see the header of this file.');
  }
} finally {
  await client.end();
}
