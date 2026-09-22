// IS THIS PROCESS SERVING ON THE SCHEMA ITS OWN TREE DESCRIBES?
//
// On 2026-09-18 us-east served for hours on a database two migrations behind
// its code, and the only thing that knew was a script nobody was running. The
// deploy's migrate step had reported success — against a different database —
// and drizzle's own "up to date" is not an answer to this question, because an
// entry whose `when` sits below the ledger watermark is skipped without a word.
//
// So the process answers it itself, and /metrics carries it: a region serving
// on a stale schema is now something monitoring sees, not something a failing
// request eventually reveals.
//
// The journal is fixed for the life of the build; the ledger moves only when a
// migration runs. A short cache keeps this off the scrape path.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { db } from './db/client';
import { unapplied } from './db/assert-journal-applied';

const TTL_MS = 60_000;
let cache: { at: number; count: number; worst: string | null } | null = null;

type JournalEntry = { idx: number; when: number; tag: string };

const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), '../drizzle/migrations');

function journalEntries(): Array<{ tag: string; when: number; hash: string }> {
  // drizzle's OWN reader, the same one migrate.ts uses. Re-deriving the hash
  // here would be a second opinion about identity, and the ledger only agrees
  // with the first one.
  const files = readMigrationFiles({ migrationsFolder }) as Array<{ hash: string; folderMillis: number }>;
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
  ) as { entries: JournalEntry[] };
  // readMigrationFiles drops the tag, and the tag is the only part a human can
  // act on. Re-read the journal for names, in the same order.
  return files.map((m, i) => ({
    tag: journal.entries[i]?.tag ?? `#${i}`,
    when: m.folderMillis,
    hash: m.hash,
  }));
}

/** Migrations this tree declares that the database has never applied. 0 is the only healthy value. */
export async function unappliedMigrations(): Promise<{ count: number; worst: string | null }> {
  if (cache && Date.now() - cache.at < TTL_MS) return { count: cache.count, worst: cache.worst };
  let count = 0;
  let worst: string | null = null;
  try {
    const entries = journalEntries();
    const ledger = await db.execute(sql`select hash, created_at from drizzle.__drizzle_migrations`) as any[];
    const missing = unapplied(entries, ledger.map((r) => ({ hash: String(r.hash), created_at: Number(r.created_at) })));
    count = missing.length;
    worst = missing.length ? `${missing[0].tag}:${missing[0].reason}` : null;
  } catch {
    // A database that cannot answer is a different alarm, already covered. Do
    // not turn a scrape into a failure — report -1 so it reads as "unknown"
    // rather than as a clean 0 this process never actually checked.
    count = -1;
    worst = null;
  }
  cache = { at: Date.now(), count, worst };
  return { count, worst };
}

/** Tests only. */
export function __resetSchemaDriftCacheForTests(): void { cache = null; }
