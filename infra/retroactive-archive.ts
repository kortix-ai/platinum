#!/usr/bin/env bun
// One-time, THROTTLED retroactive offload of long-stopped sandboxes.
//
// WHY a script (not a bulk UPDATE): the reconciler's auto-archive query is
// UNBOUNDED — one cycle matches EVERY stopped box past its retention threshold
// and enqueues a sandbox.archive host-command for each. The host-agent drains 8
// commands/poll but re-polls with no completion backpressure and runs each in
// its own goroutine, so a bulk `UPDATE auto_archive_days=7` on ~174 boxes would
// fire ~174 concurrent `tar -I zstd` reads of 20 GB ext4 files = an I/O storm on
// the serving host. This script instead flips auto_archive_days=7 on a SMALL
// BATCH, lets the EXISTING reconciler + archive path do the work, and WAITS for
// that batch to reach state='archived' before the next — so no more than
// BATCH_SIZE archives ever run at once. Completion-gated = the throttle.
//
// Reuses the reconciler + host archive op verbatim. No new daemon, no direct
// host-op call, no delete. Archiving is OFFLOAD only: tar+zstd → S3, local dir
// freed, state='archived'; a /start re-fetches and resumes the box byte-for-byte.
// Non-destructive and fully reversible.
//
// Runs on the CP (needs DATABASE_URL from /etc/platinum.env). DRY-RUN by default.
//   set -a; . /etc/platinum.env; set +a
//   bun infra/retroactive-archive.ts                 # dry-run: report only
//   bun infra/retroactive-archive.ts --apply         # actually offload
//   bun infra/retroactive-archive.ts --apply --batch 5 --min-days 7
//
// Flags:
//   --apply          perform the offload (default: dry-run, mutate nothing)
//   --batch N        boxes per batch (default 4 = concurrent archive ceiling)
//   --min-days D     only boxes stopped > D days (default 7)
//   --org ORG_ID     restrict to one org (default: all)
//   --dwell-s S      max seconds to wait for a batch to finish (default 240)
//   --settle-s S     pause between batches after a batch completes (default 15)
//   --limit N        cap total boxes processed this run (default: all qualifying)

import { SQL } from "bun";

const args = process.argv.slice(2);
const flag = (n: string, d?: string) => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : d;
};
const APPLY    = args.includes("--apply");
const BATCH    = Math.max(1, parseInt(flag("--batch", "4")!));
const MIN_DAYS = Math.max(1, parseInt(flag("--min-days", "7")!));
const DWELL_S  = Math.max(30, parseInt(flag("--dwell-s", "240")!));
const SETTLE_S = Math.max(0, parseInt(flag("--settle-s", "15")!));
const ORG      = flag("--org");
const LIMIT    = flag("--limit") ? parseInt(flag("--limit")!) : Infinity;

const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL not set — run: set -a; . /etc/platinum.env; set +a"); process.exit(1); }
const sql = new SQL(url);
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));

function orgClause() { return ORG ? sql`AND org_id = ${ORG}` : sql``; }

// Qualifying = stopped, not deleted, retention not already set, stopped > MIN_DAYS.
async function qualifying() {
  return await sql`
    SELECT id, host_id, disk_gb,
           EXTRACT(EPOCH FROM (NOW() - COALESCE(stopped_at, created_at)))/86400 AS days
      FROM sandboxes
     WHERE state = 'stopped' AND deleted_at IS NULL
       AND COALESCE(auto_archive_days, 0) = 0
       AND COALESCE(stopped_at, created_at) < NOW() - (${MIN_DAYS} || ' days')::INTERVAL
       ${orgClause()}
     ORDER BY COALESCE(stopped_at, created_at) ASC`;   // oldest first
}

async function main() {
  const rows = await qualifying();
  const total = Math.min(rows.length, LIMIT);
  const byHost: Record<string, number> = {};
  for (const r of rows.slice(0, total)) byHost[r.host_id ?? "none"] = (byHost[r.host_id ?? "none"] ?? 0) + 1;

  console.log(`[retro-archive] mode=${APPLY ? "APPLY" : "DRY-RUN"} batch=${BATCH} min-days=${MIN_DAYS} dwell=${DWELL_S}s settle=${SETTLE_S}s${ORG ? ` org=${ORG}` : ""}`);
  console.log(`[retro-archive] qualifying stopped>${MIN_DAYS}d: ${rows.length}  processing: ${total}`);
  console.log(`[retro-archive] by host: ${JSON.stringify(byHost)}`);
  if (!APPLY) {
    console.log(`[retro-archive] DRY-RUN — nothing mutated. Re-run with --apply to offload.`);
    console.log(`[retro-archive] est. batches: ${Math.ceil(total / BATCH)} (batch=${BATCH}); each archive ~30-90s tar.zst + S3 upload; local rootfs.ext4 freed per box.`);
    await sql.end(); return;
  }

  const work = rows.slice(0, total);
  let done = 0, failed = 0;
  for (let i = 0; i < work.length; i += BATCH) {
    const batch = work.slice(i, i + BATCH);
    const ids = batch.map((b) => b.id);
    // Set retention → 7 (the new persistent create default) so the NEXT
    // reconciler cycle (≤10s) enqueues sandbox.archive for exactly these —
    // they're all already stopped > MIN_DAYS (≥7), so 7 fires immediately, and
    // the value persists across a resume matching what a fresh box would get.
    // NOTE: Bun SQL binds a JS array as a comma-string for `= ANY(x)` (Postgres
    // rejects it: "malformed array literal") — use `IN ${sql(ids)}`, the only
    // array form Bun's helper allows (INSERT/UPDATE/IN).
    await sql`UPDATE sandboxes SET auto_archive_days = 7 WHERE id IN ${sql(ids)}`;
    console.log(`[retro-archive] batch ${i / BATCH + 1}/${Math.ceil(work.length / BATCH)}: flipped ${ids.length} — ${ids.join(",")}`);

    // Wait for this batch to reach a terminal state before the next (throttle).
    const deadline = Date.now() + DWELL_S * 1000;
    while (Date.now() < deadline) {
      await sleep(5);
      const st = await sql`SELECT id, state FROM sandboxes WHERE id IN ${sql(ids)}`;
      const pending = st.filter((r: any) => r.state !== "archived" && r.state !== "deleted");
      if (pending.length === 0) break;
    }
    const st = await sql`SELECT id, state FROM sandboxes WHERE id IN ${sql(ids)}`;
    for (const r of st) {
      if (r.state === "archived") { done++; }
      else {
        failed++;
        console.warn(`[retro-archive]   ${r.id} still ${r.state} after ${DWELL_S}s (will retry on a later reconciler cycle; retention stays set)`);
      }
    }
    console.log(`[retro-archive]   progress: ${done} archived, ${failed} pending/failed, ${work.length - i - batch.length} remaining`);
    if (i + BATCH < work.length && SETTLE_S) await sleep(SETTLE_S);
  }
  console.log(`[retro-archive] complete: ${done} archived, ${failed} not-yet-archived (safe: retention set, reconciler will finish them).`);
  await sql.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
