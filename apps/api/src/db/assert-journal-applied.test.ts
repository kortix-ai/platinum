// Unit tests for the journal-applied gate. Inline fixtures only: no filesystem,
// no DB, and importing the module must not run its CLI half.
//
// The numbers are the real ones, measured against a scratch PostgreSQL 15.3 on
// 2026-08-14/15 with the actual bun src/db/migrate.ts (see the header of
// assert-journal-applied.ts): prod's ledger watermark was 1786712919522 (0046),
// #660's 0047 carries when 1786712920522, and #663's 0048 carries 1786712921522.
import { test, expect } from 'bun:test';
import { unapplied, HISTORICAL_HASHES, type Entry, type LedgerRow } from './assert-journal-applied';
import { createHash } from 'node:crypto';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const W46 = 1786712919522; // 0046_hard_delete_ledger — prod ledger max, read 2026-08-14
const W47 = 1786712920522; // 0047_refuse_sandbox_truncate, PR #660
const W48 = 1786712921522; // 0048_heal_failed_start_voided_stop_snaps, PR #663

const e = (tag: string, when: number): Entry => ({ tag, when, hash: `h_${tag}` });
const applied = (...es: Entry[]): LedgerRow[] => es.map((x) => ({ hash: x.hash, created_at: x.when }));

test('unmerged journal entries are strictly ordered after 0069 and not future-dated', () => {
  const journal = JSON.parse(readFileSync(join(import.meta.dir, '../../drizzle/migrations/meta/_journal.json'), 'utf8'));
  const entries = journal.entries as { idx: number; when: number }[];
  const prior = entries.find((entry) => entry.idx === 69)!.when;
  const unmerged = entries.filter((entry) => entry.idx >= 70);
  expect(unmerged.every((entry, i) => entry.when > (i === 0 ? prior : unmerged[i - 1].when))).toBe(true);
  expect(Math.max(...unmerged.map((entry) => entry.when))).toBeLessThanOrEqual(Date.now());
});

test('every entry in the ledger: nothing reported', () => {
  const es = [e('0046', W46), e('0047', W47), e('0048', W48)];
  expect(unapplied(es, applied(...es))).toEqual([]);
});

test('the silent class: an entry at or below the watermark is named, with the fix', () => {
  // #663 lands and deploys first, so the ledger already holds 0048. #660's 0047
  // then sorts BELOW the watermark and drizzle skips it while exiting 0. This is
  // the exact sequence reproduced on scratch Postgres: 49 journal entries, 48
  // ledger rows, trg_refuse_sandbox_truncate absent.
  const es = [e('0046', W46), e('0047', W47), e('0048', W48)];
  const out = unapplied(es, applied(es[0], es[2]));
  expect(out).toEqual([{ tag: '0047', when: W47, reason: 'below-watermark', watermark: W48 }]);
});

test('a tie is a skip, not an apply: the rule is strict >, not >=', () => {
  // dialect.cjs:64 is `lastDbMigration.created_at < migration.folderMillis`, so
  // an entry whose `when` EQUALS the watermark does not apply. Off-by-one here
  // would hand back a green build for a migration that never ran.
  const out = unapplied([e('0049', W48)], [{ hash: 'other', created_at: W48 }]);
  expect(out[0].reason).toBe('below-watermark');
});

test('the swallow-hole: a future-dated entry hides every migration authored before it', () => {
  // 0048 shipped with when 1786820400000 = 2026-08-15T19:00:00Z, ~29.9 h beyond
  // 0046 and ~20 h beyond the moment it was written. drizzle-kit stamps
  // `when: +new Date()` (drizzle-kit/bin.cjs), so every migration generated in
  // that window sorts below it. Measured: with 0048 at 1786820400000 a probe
  // migration carrying when 1786747559845 never applied and its ADD COLUMN never
  // ran; with 0048 at 1786712921522 the same probe applied.
  const FUTURE = 1786820400000;
  const probe = e('0049_probe', 1786747559845);
  expect(unapplied([probe], [{ hash: 'h_0048', created_at: FUTURE }])[0]).toMatchObject({
    reason: 'below-watermark',
    watermark: FUTURE,
  });
  // …and with 0048 back in the tight sequence the probe is above the watermark,
  // so drizzle applies it and it appears in the ledger — nothing to report.
  expect(unapplied([probe], [{ hash: 'h_0048', created_at: W48 }, { hash: probe.hash, created_at: probe.when }])).toEqual([]);
});

test('a missing row the watermark does NOT explain is a different bug, and says so', () => {
  // Above the watermark and still absent: the migrator did not run this tree at
  // all. Raising `when` would not help, so it must not be the advice given.
  const out = unapplied([e('0049', W48 + 1000)], [{ hash: 'h_0048', created_at: W48 }]);
  expect(out[0].reason).toBe('unapplied');
});

test('the watermark comes from the whole ledger, not from this journal', () => {
  // The cross-branch case: the row that raises the watermark belongs to a
  // migration this tree has never heard of. Computing the watermark from the
  // journal instead of the ledger would report nothing and miss it entirely.
  const out = unapplied([e('0047', W47)], [{ hash: 'a-branch-we-do-not-have', created_at: W48 }]);
  expect(out).toEqual([{ tag: '0047', when: W47, reason: 'below-watermark', watermark: W48 }]);
});

test('an empty ledger can never report a skip — why the gate must not run on one', () => {
  // drizzle's `!lastDbMigration` arm applies everything unconditionally, so an
  // empty shadow DB is green by construction. Mirrored here so the reason this
  // gate needs a seeded ledger is pinned by a test and not only by a comment.
  // The CLI half turns this case into a hard failure rather than a pass.
  expect(unapplied([e('0047', W47), e('0048', W48)], [])).toEqual([
    { tag: '0047', when: W47, reason: 'unapplied', watermark: null },
    { tag: '0048', when: W48, reason: 'unapplied', watermark: null },
  ]);
});

// --- Historical hashes: a comment-only edit to an applied migration ---------

// 0004_sandbox_name.sql exactly as databases applied it, before the comment-only
// edit in #68. Every byte is load-bearing: this is what the recorded hash is of.
const SQL_0004_BEFORE_COMMENT_EDIT =
  '-- Optional per-sandbox display name (Daytona-style "Name"). Nullable; the\n' +
  '-- dashboard falls back to the id when absent.\n' +
  'ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "name" text;--> statement-breakpoint\n' +
  '-- One live name per org. Partial (deleted_at IS NULL) so a name frees up once\n' +
  '-- its sandbox is destroyed; NULL names are unconstrained.\n' +
  'CREATE UNIQUE INDEX IF NOT EXISTS "sandboxes_org_name_uniq" ON "sandboxes" USING btree ("org_id","name") ' +
  'WHERE "sandboxes"."deleted_at" is null and "sandboxes"."name" is not null;\n';

// drizzle-orm/migrator.js readMigrationFiles: sha256 over the whole file text.
const drizzleHash = (text: string) => createHash('sha256').update(text).digest('hex');
const migrationsFolder = join(import.meta.dir, '../../drizzle/migrations');
const W04 = 1781463857956; // 0004_sandbox_name's journal "when"
const WATERMARK = 1789921793038; // dev ledger max when the deploy refused 0004

test('the recorded 0004 hash is the hash of the SQL databases actually applied', () => {
  expect(HISTORICAL_HASHES['0004_sandbox_name']).toEqual([drizzleHash(SQL_0004_BEFORE_COMMENT_EDIT)]);
});

test('the hash method matches drizzle on the file as it is today', () => {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  const i = journal.entries.findIndex((x: { tag: string }) => x.tag === '0004_sandbox_name');
  const current = readFileSync(join(migrationsFolder, '0004_sandbox_name.sql'), 'utf8');
  expect(readMigrationFiles({ migrationsFolder })[i].hash).toBe(drizzleHash(current));
});

test('the old and current 0004 files execute the same statements', () => {
  // The only thing that may differ between an alias and the file is comments.
  const statements = (text: string) =>
    text.split('\n').filter((l) => !l.startsWith('--')).join('\n');
  const current = readFileSync(join(migrationsFolder, '0004_sandbox_name.sql'), 'utf8');
  expect(statements(current)).toBe(statements(SQL_0004_BEFORE_COMMENT_EDIT));
  expect(drizzleHash(current)).not.toBe(drizzleHash(SQL_0004_BEFORE_COMMENT_EDIT));
});

test('a ledger holding a recorded historical hash counts the entry as applied', () => {
  const entry: Entry = { tag: '0004_sandbox_name', when: W04, hash: 'current-hash' };
  const ledger: LedgerRow[] = [
    { hash: HISTORICAL_HASHES['0004_sandbox_name'][0], created_at: W04 },
    { hash: 'latest', created_at: WATERMARK },
  ];
  expect(unapplied([entry], ledger)).toEqual([]);
});

test('an unrelated hash in the ledger is still reported: the alias is not a blanket pass', () => {
  const entry: Entry = { tag: '0004_sandbox_name', when: W04, hash: 'current-hash' };
  const ledger: LedgerRow[] = [
    { hash: 'something-else', created_at: W04 },
    { hash: 'latest', created_at: WATERMARK },
  ];
  expect(unapplied([entry], ledger)).toEqual([
    { tag: '0004_sandbox_name', when: W04, reason: 'below-watermark', watermark: WATERMARK },
  ]);
});

test('a historical hash only vouches for its own tag', () => {
  const other: Entry = { tag: '0005_other', when: W04 + 1, hash: 'h_0005' };
  const ledger: LedgerRow[] = [
    { hash: HISTORICAL_HASHES['0004_sandbox_name'][0], created_at: W04 },
    { hash: 'latest', created_at: WATERMARK },
  ];
  expect(unapplied([other], ledger)).toEqual([
    { tag: '0005_other', when: W04 + 1, reason: 'below-watermark', watermark: WATERMARK },
  ]);
});
