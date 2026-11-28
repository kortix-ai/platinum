// Moves block volumes made in 'git' mode to the one sync mode (vol/convertSyncMode.ts).
// Admin tool: run it where the control plane's DATABASE_URL is. Dry run is the default.
//
//   bun scripts/vol-convert-sync-mode.ts --org <id|slug>[,..]              # per-org report: convertible, open forks, unmerged commits
//   bun scripts/vol-convert-sync-mode.ts --org <id> --execute --max 500   # flip the quiet ones; rerun for the rest
//   bun scripts/vol-convert-sync-mode.ts --only vol_a,vol_b --execute     # a hand-picked batch
//   bun scripts/vol-convert-sync-mode.ts --rollback --only vol_a --execute  # back to git (same checks; ids required)
//
// Moving to drive is refused for an org whose one-sync-mode switch is off
// (limits.org_overrides[org].volOneSyncMode, else flags.vol_one_sync_mode):
// a named --org stops an --execute run; otherwise (a dry run, --all,
// --only) its volumes are reported blocked 'one_sync_mode_off'. --force converts them anyway.
// Rollback is not gated by the switch.
//
// Flags: --max N (conversions this run, 0 = all)  --pause-ms N  --json  --out path (outcomes JSON)  --force
import { writeFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { db } from '../src/db/client';
import { loadConfig, oneSyncMode } from '../src/config';
import { convertSyncModeBatch, listSyncModeCandidates, syncModeReport } from '../src/vol/convertSyncMode';

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const val = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const list = (n: string) => (val(n) ?? '').split(',').map((s) => s.trim()).filter(Boolean);

await loadConfig();
const names = list('org');
let orgs: string[] = [];
if (names.length) {
  const rows = await db.execute(sql`SELECT id, slug FROM bauth_organization WHERE id IN (${sql.join(names.map((n) => sql`${n}`), sql`, `)}) OR slug IN (${sql.join(names.map((n) => sql`${n}`), sql`, `)})`) as Array<{ id: string; slug: string | null }>;
  const known = new Set(rows.flatMap((r) => [r.id, r.slug ?? '']));
  const missing = names.filter((n) => !known.has(n));
  if (missing.length) throw new Error(`unknown org: ${missing.join(', ')}`);
  orgs = [...new Set(rows.map((r) => r.id))];
}
const only = list('only');
const rollback = flag('rollback');
if (rollback && !only.length) throw new Error('--rollback needs --only: name the volumes to move back');
if (!orgs.length && !only.length && !flag('all')) throw new Error('name --org, --only, or --all');
const to = rollback ? 'git' : 'drive';
const force = flag('force');
if (to === 'drive' && !force && flag('execute')) {
  const off = orgs.filter((o) => !oneSyncMode(o));
  if (off.length) throw new Error(`one sync mode is off for org ${off.join(', ')}: turn on limits.org_overrides[org].volOneSyncMode first, or pass --force`);
}

if (!flag('execute')) {
  const rows = await listSyncModeCandidates(orgs, { from: rollback ? 'drive' : 'git', only, force });
  const report = syncModeReport(rows);
  if (flag('json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`${rollback ? 'drive -> git' : 'git -> drive'}: ${report.total} volumes, ${report.convertible} convertible now`);
    for (const o of report.orgs) {
      console.log(`  ${o.orgId}: ${o.total} total, ${o.convertible} convertible, ${o.openForks} with open mounts (forks), ${o.unmergedCommits} with unmerged commits; blocked ${JSON.stringify(o.blocked)}`);
    }
  }
  process.exit(0);
}

let stop = false;
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { stop = true; });
const out = await convertSyncModeBatch(orgs, { to, only, force, max: Number(val('max') ?? 0), pauseMs: Number(val('pause-ms') ?? 0), shouldStop: () => stop });
const count = (k: string) => out.filter((o) => o.outcome === k).length;
console.log(`converted ${count('converted')}, already ${count('already')}, blocked ${count('blocked')}`);
if (val('out')) writeFileSync(val('out')!, JSON.stringify(out, null, 2));
else if (flag('json')) console.log(JSON.stringify(out, null, 2));
process.exit(0);
