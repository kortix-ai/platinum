// Static lint over both migration dirs: keep a non-concurrent index build off a
// hot table out of the transactional migrator.
//
// Why: apps/api/drizzle/migrations/*.sql are applied by src/db/migrate.ts inside
// ONE transaction on every deploy (drizzle wraps the whole pending batch). A
// plain CREATE INDEX on a big, constantly-written table takes a SHARE lock for
// the full build, blocking every writer for its duration, and it cannot be split
// out with CONCURRENTLY because CONCURRENTLY is illegal inside a transaction
// block (25001). The escape hatch is the hand-applied dir, apps/api/migrations/,
// which is run with psql outside any transaction.
//
// This file opens no DB connection and does no I/O when imported: the CLI half
// is guarded by import.meta.main so the colocated test can import lintMigrations.
//
//   cd apps/api && bun src/db/lint-migrations.ts     # lints the committed tree

import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Denylist, not an allowlist: a brand-new table is never blocked by surprise.
// A table joins this list when it gets a per-tick or per-request insert.
export const HOT_TABLES = new Set([
  'billing_events', // 60s sampler appends per running sandbox, never reaped: the fastest-growing table
  'status_samples', // one row per sandbox per status tick
  'host_events', // one row per host state transition, every poll cycle can emit
  'host_commands', // one row per host operation, written on every dispatch
  'audit_events', // written on request paths across the API surface
  'sandboxes', // updated on every lifecycle transition and every reconciler pass
  'webhook_deliveries', // one row per delivery attempt, plus retries
  'credit_ledger', // one row per billing draw
  'billing_request_watermarks', // one upsert per settled request stream, every flush tick
  // Every settlement UPDATEs this row, in every write mode — the hottest row in
  // the billing system. Measured at 8.4% HOT before its fillfactor was set. Any
  // future index on it must be built CONCURRENTLY from the hand lane, and no
  // index may ever cover a column a settlement writes (see the table comment).
  'sandbox_billing_watermark',
  // One upsert per (org|user, period) per settlement batch.
  'billing_usage_period_org',
  'billing_usage_period_user',
  'bauth_session', // written on every sign-in and session refresh
  'inference_requests', // one row per inference request
]);

// Files that predate this lint. They are merged and immutable (the immutability
// CI job rejects any edit or deletion of a merged migration), and the indexes
// they build have long since been applied everywhere, so flagging them would be
// permanently red for no achievable action.
export const GRANDFATHERED = new Set([
  '0000_baseline.sql', // the pre-versioning snapshot: builds the whole schema, indexes included
  '0004_sandbox_name.sql', // sandboxes_org_name_uniq, applied 2026-05
  '0010_per_user_spend_limits.sql', // bill_user_ts_idx on billing_events, applied 2026-06-27
]);

export type Problem = {
  file: string;
  line: number;
  rule: 'R1' | 'R2' | 'R3';
  message: string;
};

const ROUTE =
  'move this to apps/api/migrations/<YYYY-MM-DD>-<name>.sql as CREATE INDEX CONCURRENTLY IF NOT EXISTS. ' +
  'If the column is new too, the ADD COLUMN stays in the drizzle migration and the index goes in the hand ' +
  'file, applied AFTER db:migrate and BEFORE the deploy that needs it.';

// Blank out comments while preserving every newline, so match offsets still map
// to the right source line. Prose in a comment must never trip a rule (a hand
// migration's header explains why it uses CONCURRENTLY, in words).
function stripComments(sql: string): string {
  let out = sql.replace(/--[^\n]*/g, (m) => ' '.repeat(m.length));
  out = out.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  return out;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function bare(ident: string): string {
  return ident.replace(/"/g, '').split('.').pop()!.toLowerCase();
}

// Newlines are allowed between every token: drizzle emits one long line, the
// hand files wrap ON onto the next line.
const INDEX_RE =
  /create\s+(?:unique\s+)?index\s+(concurrently\s+)?(?:if\s+not\s+exists\s+)?"?[\w]+"?\s+on\s+(?:only\s+)?("?[\w.]+"?)/gi;
const CREATE_TABLE_RE = /create\s+table\s+(?:if\s+not\s+exists\s+)?("?[\w.]+"?)/gi;

/** Pure: no filesystem, no DB. Feed it {path, sql} pairs. */
export function lintMigrations(files: { path: string; sql: string }[]): Problem[] {
  const problems: Problem[] = [];

  for (const f of files) {
    const name = basename(f.path);
    if (GRANDFATHERED.has(name)) continue;

    const isDrizzleDir = f.path.replace(/\\/g, '/').includes('drizzle/migrations/');
    const text = stripComments(f.sql);

    // Tables born in this same file are exempt: an index on a table created in
    // the same migration has no rows and no other session can even see it.
    const bornHere = new Set<string>();
    for (const m of text.matchAll(CREATE_TABLE_RE)) bornHere.add(bare(m[1]));

    for (const m of text.matchAll(INDEX_RE)) {
      const concurrently = Boolean(m[1]);
      const table = bare(m[2]);
      const line = lineOf(text, m.index!);

      if (isDrizzleDir && concurrently) {
        problems.push({
          file: f.path,
          line,
          rule: 'R2',
          message:
            'CREATE INDEX CONCURRENTLY cannot run here: the migrator applies this whole dir inside one ' +
            'transaction and Postgres rejects CONCURRENTLY in a transaction block (25001). Instead, ' +
            ROUTE,
        });
        continue;
      }

      if (concurrently) continue; // hand dir, already the required form
      if (!HOT_TABLES.has(table)) continue;
      if (bornHere.has(table)) continue;

      if (isDrizzleDir) {
        problems.push({
          file: f.path,
          line,
          rule: 'R1',
          message:
            `non-concurrent CREATE INDEX on the hot table "${table}", inside the transactional migrator: ` +
            `the build holds a lock that blocks writers for its full duration. Instead, ${ROUTE}`,
        });
      } else {
        problems.push({
          file: f.path,
          line,
          rule: 'R3',
          message:
            `CREATE INDEX on the hot table "${table}" without CONCURRENTLY. This dir is applied by psql ` +
            `outside a transaction, so use CREATE INDEX CONCURRENTLY IF NOT EXISTS here.`,
        });
      }
    }
  }

  return problems;
}

function readDir(dir: string): { path: string; sql: string }[] {
  return readdirSync(dir)
    .filter((n) => n.endsWith('.sql'))
    .sort()
    .map((n) => ({ path: join(dir, n), sql: readFileSync(join(dir, n), 'utf8') }));
}

if (import.meta.main) {
  const apiRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const files = [
    ...readDir(join(apiRoot, 'drizzle/migrations')),
    ...readDir(join(apiRoot, 'migrations')),
  ];
  const problems = lintMigrations(files);
  for (const p of problems) {
    const rel = p.file.slice(p.file.indexOf('apps/api/') >= 0 ? p.file.indexOf('apps/api/') : 0);
    console.log(`::error file=${rel},line=${p.line}::[${p.rule}] ${p.message}`);
  }
  if (problems.length) {
    console.error(`migration index lint: ${problems.length} problem(s) over ${files.length} files`);
    process.exit(1);
  }
  console.log(`migration index lint: clean (${files.length} files)`);
}
