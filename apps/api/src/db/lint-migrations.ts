// Static lint over both migration dirs: every index build on a table that
// already exists is CONCURRENTLY, in the hand-applied lane, and recovers from
// the INVALID index an interrupted build leaves behind.
//
// Why "every table" and not a list of hot ones: this lint used to check a
// hand-kept HOT_TABLES set. The set went stale the way every such set does —
// the volume_* tables (one volume_commits row per commit) were never in it —
// and a missing entry is a silent pass. Whether a table is busy is not
// something a static lint can know; whether it EXISTED before this file is.
// An index on a table born in the same file builds on zero rows; every other
// index build scans a live table and must not hold a write lock while it does.
//
// The two lanes:
//   apps/api/drizzle/migrations/*.sql — applied by src/db/migrate.ts inside ONE
//     transaction on every deploy (drizzle wraps the whole pending batch). A
//     plain CREATE INDEX takes a SHARE lock for the full build, blocking every
//     writer, and CONCURRENTLY is illegal there (25001).
//   apps/api/migrations/*.sql — applied by psql outside any transaction
//     (infra/scripts/apply-hand-migrations.sh), so CONCURRENTLY works.
//
// Rules:
//   R1 drizzle dir: CREATE INDEX on a table not created in the same file.
//   R2 drizzle dir: CREATE INDEX CONCURRENTLY (fails 25001 at deploy).
//   R3 hand dir:    CREATE INDEX without CONCURRENTLY on a table not born here.
//   R4 hand dir:    CREATE INDEX CONCURRENTLY with no invalid-index cleanup. A
//                   cancelled concurrent build (statement_timeout, a killed
//                   deploy, a deadlock) leaves an INVALID index, and IF NOT
//                   EXISTS then skips it on every later run: the index never
//                   serves a read and still costs every write. The file must
//                   drop an invalid copy of that index before building it.
//   R5 either dir:  ALTER TABLE … ADD … UNIQUE / PRIMARY KEY on an existing
//                   table without USING INDEX: that builds an index under an
//                   ACCESS EXCLUSIVE lock. Build a unique index CONCURRENTLY in
//                   the hand lane, then ADD CONSTRAINT … USING INDEX.
//
// This file opens no DB connection and does no I/O when imported: the CLI half
// is guarded by import.meta.main so the colocated test can import lintMigrations.
//
//   cd apps/api && bun src/db/lint-migrations.ts     # lints the committed tree

import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Files merged before these rules. They are immutable (the immutability CI job
// rejects any edit or deletion of a merged migration) and their indexes have
// long since been applied everywhere, so flagging them would be permanently red
// for no achievable action. A hand file in this list that builds CONCURRENTLY
// without its own cleanup is still covered at deploy time:
// infra/scripts/apply-hand-migrations.sh drops an INVALID copy of any index the
// hand lane declares before applying the files, and the deploy then fails if
// any index is still invalid.
//
// Append-only, like the files it names. A NEW file never belongs here.
export const GRANDFATHERED = new Set([
  // drizzle lane
  '0000_baseline.sql', // the pre-versioning snapshot: builds the whole schema, indexes included
  '0004_sandbox_name.sql', // sandboxes_org_name_uniq, applied 2026-05
  '0010_per_user_spend_limits.sql', // bill_user_ts_idx on billing_events, applied 2026-06-27
  // Merged before R1/R3 covered every existing table and R4/R5 existed (2026-10-28).
  '0013_template_name_per_org.sql',
  '0028_awesome_mystique.sql',
  '0030_exotic_matthew_murdock.sql',
  '0031_late_captain_britain.sql',
  '0034_true_dorian_gray.sql',
  '0040_abnormal_flatman.sql',
  '0049_regional_l2_cache.sql',
  '0052_shared_volumes.sql',
  '0059_volume_attachment_command_fencing.sql',
  '0063_local_volume_limits.sql',
  '0065_shared_volume_write_gateway_ledger.sql',
  '0066_juicefs_shared_volumes.sql',
  '0074_compact_usage_segments.sql',
  '0087_usage_export_retention.sql',
  '0103_storage_nodes.sql',
  '0111_vol_v1.sql',
  '0112_vol_v1_hardening.sql',
  '0113_vol_v1_hardening_2.sql',
  '0114_vol_fast_commit.sql',
  '0124_volume_org_usage.sql',
  '0133_meter_egress_builds_snapshots.sql',
  // hand lane: CONCURRENTLY without an in-file invalid-index cleanup, or a plain
  // index on a table the old HOT_TABLES list did not name. The deploy heals these.
  '2026-05-28-host-family.sql',
  '2026-05-30-sbx-template-id-index.sql',
  '2026-06-01-billing-events-sandbox-index.sql',
  '2026-06-13-template-last-used.sql',
  '2026-07-23-admin-org-system-tag.sql',
  '2026-07-23-host-commands-live-build-index.sql',
  '2026-07-25-credit-ledger-indexes.sql',
  '2026-07-26-cash-delta-index.sql',
  '2026-07-26-sandbox-parent-index.sql',
  '2026-07-27-credit-ledger-payments-index.sql',
  '2026-08-24-cas-gc-coalesce.sql',
  '2026-08-29-cell-peer-group-index.sql',
  '2026-09-09-credit-ledger-purchase-session-index.sql',
  '2026-09-16-request-watermarks-time-index.sql',
  '2026-10-08-volumes-org-live-id-index.sql',
  '2026-10-14-sandboxes-claimed-ip-index.sql',
  '2026-10-14-sandboxes-internal-ip-index.sql',
  '2026-10-14-sandboxes-lower-id-index.sql',
  '2026-10-15-sandboxes-direct-tcp-index.sql',
  '2026-10-16-sandboxes-live-disk-indexes.sql',
  '2026-10-18-sandboxes-org-list-index.sql',
  '2026-10-22-billing-events-usage-read-indexes.sql',
  '2026-10-23-sandboxes-cells-index.sql',
  '2026-10-23-sandboxes-org-live-count-index.sql',
  '2026-10-23-sandboxes-worker-associations-index.sql',
  '2026-10-24-sandboxes-parent-fk-index.sql',
  '2026-10-27-volume-commits-index-pending.sql',
  '2026-10-28-sandboxes-sweep-indexes.sql', // merged while this rule was in review
  '2026-10-28-sandboxes-probation-probe-index.sql', // merged while this rule was in review; built valid on Dev, staging and prod
]);

export type Problem = {
  file: string;
  line: number;
  rule: 'R1' | 'R2' | 'R3' | 'R4' | 'R5';
  message: string;
};

const ROUTE =
  'move this to apps/api/migrations/<YYYY-MM-DD>-<name>.sql as CREATE INDEX CONCURRENTLY IF NOT EXISTS, ' +
  'preceded by the invalid-index cleanup (see R4). If the column is new too, the ADD COLUMN stays in the ' +
  'drizzle migration and the index goes in the hand file, applied AFTER db:migrate and BEFORE the deploy ' +
  'that needs it.';

const CLEANUP =
  "drop an INVALID copy first, e.g.\n" +
  "  SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)\n" +
  "    FROM pg_index i WHERE i.indexrelid = to_regclass('<index>') AND NOT i.indisvalid\n" +
  "  \\gexec\n" +
  'then CREATE INDEX CONCURRENTLY IF NOT EXISTS <index> … (see 2026-10-28-volume-commits-index-pending-rebuild.sql).';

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

const IDENT = '(?:"[^"]+"|[\\w]+)(?:\\.(?:"[^"]+"|[\\w]+))?';
// Newlines are allowed between every token: drizzle emits one long line, the
// hand files wrap ON onto the next line. The index name is optional (an
// unnamed CREATE INDEX ON t builds an index all the same).
const INDEX_RE = new RegExp(
  `create\\s+(?:unique\\s+)?index\\s+(concurrently\\s+)?(?:if\\s+not\\s+exists\\s+)?(?:(${IDENT})\\s+)?on\\s+(?:only\\s+)?(${IDENT})`,
  'gi',
);
const CREATE_TABLE_RE = new RegExp(`create\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?(${IDENT})`, 'gi');
// ALTER TABLE t ADD [CONSTRAINT c] UNIQUE|PRIMARY KEY (…) — but not … USING INDEX.
const CONSTRAINT_INDEX_RE = new RegExp(
  `alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(${IDENT})\\s+add\\s+(?:constraint\\s+${IDENT}\\s+)?(unique|primary\\s+key)(?:\\s+nulls\\s+(?:not\\s+)?distinct)?\\s*(using\\s+index)?`,
  'gi',
);

/** Does this file drop an INVALID copy of `index` (by name) somewhere? */
function hasInvalidCleanup(text: string, index: string): boolean {
  const lower = text.toLowerCase();
  if (!/not\s+(?:\w+\.)?indisvalid/.test(lower)) return false;
  if (!/drop\s+index\s+concurrently/.test(lower)) return false;
  // The cleanup must be about THIS index: its name appears outside its own
  // CREATE statement (in a to_regclass(...) or relname = ... filter).
  const name = index.toLowerCase();
  let count = 0;
  for (const m of lower.matchAll(new RegExp(`\\b${name.replace(/[^a-z0-9_]/g, '')}\\b`, 'g'))) {
    void m;
    count++;
  }
  return count >= 2;
}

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
      const index = m[2] ? bare(m[2]) : '';
      const table = bare(m[3]);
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
      if (bornHere.has(table)) continue;

      if (isDrizzleDir) {
        problems.push({
          file: f.path,
          line,
          rule: 'R1',
          message:
            `non-concurrent CREATE INDEX on the existing table "${table}", inside the transactional migrator: ` +
            `the build holds a lock that blocks writers for its full duration. Instead, ${ROUTE}`,
        });
      } else if (!concurrently) {
        problems.push({
          file: f.path,
          line,
          rule: 'R3',
          message:
            `CREATE INDEX on the existing table "${table}" without CONCURRENTLY. This dir is applied by psql ` +
            `outside a transaction, so use CREATE INDEX CONCURRENTLY IF NOT EXISTS here, and ${CLEANUP}`,
        });
      } else if (!index || !hasInvalidCleanup(text, index)) {
        problems.push({
          file: f.path,
          line,
          rule: 'R4',
          message:
            `CREATE INDEX CONCURRENTLY ${index || '(unnamed)'} on "${table}" has no invalid-index cleanup. ` +
            'An interrupted concurrent build leaves an INVALID index that IF NOT EXISTS then skips forever. ' +
            (index ? '' : 'Name the index, and ') +
            CLEANUP,
        });
      }
    }

    for (const m of text.matchAll(CONSTRAINT_INDEX_RE)) {
      const table = bare(m[1]);
      if (m[3] || bornHere.has(table)) continue;
      problems.push({
        file: f.path,
        line: lineOf(text, m.index!),
        rule: 'R5',
        message:
          `ADD ${m[2].toUpperCase().replace(/\s+/g, ' ')} on the existing table "${table}" builds its index under an ` +
          'ACCESS EXCLUSIVE lock. Build a unique index with CREATE UNIQUE INDEX CONCURRENTLY in ' +
          'apps/api/migrations/ (with the invalid-index cleanup), then ADD CONSTRAINT … USING INDEX.',
      });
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
    console.log(`::error file=${rel},line=${p.line}::[${p.rule}] ${p.message.replace(/\n/g, ' ')}`);
  }
  if (problems.length) {
    console.error(`migration index lint: ${problems.length} problem(s) over ${files.length} files`);
    process.exit(1);
  }
  console.log(`migration index lint: clean (${files.length} files)`);
}
