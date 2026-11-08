// Format 1 -> 2 conversion of volumes that running sandboxes write to
// (vol/convertLive.ts). Admin tool: run it where the control plane's
// DATABASE_URL is. Dry run lists the candidates; --execute converts them one
// after another (or --parallel N at a time).
//
//   bun scripts/vol-convert-live.ts --org <id>[,<id>]                       # list
//   bun scripts/vol-convert-live.ts --org <id> --volume <id>[,<id>] --execute
//
// --host <id> runs the conversions on that host. Rerunnable: a --volume already flipped (format 2) resumes at its writers'
// move and the finish.
//
// A candidate is a live format 1 vold data volume whose every holder is a
// writer the flip can move (vol/convert.ts liveWriter). Anything else is
// listed with why it waits.
import { sql } from 'drizzle-orm';
import { loadConfig } from '../src/config';

const argv = process.argv.slice(2);
const val = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const list = (n: string) => (val(n) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const orgs = list('org');
const only = new Set(list('volume'));
const parallel = Math.max(1, Number(val('parallel') ?? 1));
const hostId = val('host') ?? null;
if (!orgs.length) throw new Error('--org is required');

await loadConfig();
const { db } = await import('../src/db/client');
const { VOL_FORMAT_V } = await import('../src/vol/convert');
const { convertLive, liveConversionsOwed, listLiveCandidates } = await import('../src/vol/convertLive');

const rows = await listLiveCandidates(orgs);

const why = (r: any) => r.mount_path === '/' ? 'root disk (converts at a stop, --allow-root in the bulk tool)'
  : Number(r.blocking) > 0 ? `${r.blocking} writer(s) or node replica(s) the flip cannot move (unsettled, exclusive, root, or a host below volConvertV ${VOL_FORMAT_V})` : null;
const todo = rows.filter((r) => !why(r) && (!only.size || only.has(r.id)));
// Flipped but not finished (a writer not moved at its generation, or no
// verified finish): a stopped runner's leftovers, resumed by --execute.
const owed = await liveConversionsOwed(orgs);
for (const o of owed) {
  console.log(`owed  ${o.id}  ${o.org_id}  format 2; ${o.unmoved} writer(s) not moved, finish ${o.finished ? 'done' : 'owed'}`);
  if (!only.size || only.has(o.id)) todo.push(o);
}
for (const r of rows) console.log(`${why(r) ? 'wait' : 'live'}  ${r.id}  ${r.org_id}  ${String(r.sync_mode).padEnd(5)}  ${(Number(r.logical_bytes) / 2 ** 20).toFixed(1).padStart(9)} MiB  writers=${r.writers}${why(r) ? `  ${why(r)}` : ''}`);
if (!argv.includes('--execute')) process.exit(0);
for (const id of only) {
  if (todo.some((r) => r.id === id) || owed.some((o) => o.id === id)) continue;
  const [v] = await db.execute(sql`SELECT id, org_id, vol_format FROM volumes WHERE id = ${id} AND deleted_at IS NULL
                                   AND org_id = ANY(ARRAY[${sql.join(orgs.map((o) => sql`${o}`), sql`, `)}]::text[])`) as Array<any>;
  if (v && Number(v.vol_format ?? 1) >= 2) { console.log(`[live] ${id}: flipped already; resuming at the move`); todo.push(v); }
  else console.log(`[live] ${id}: not a candidate now; skipped`);
}

const results: any[] = [];
const queue = [...todo];
await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, async () => {
  for (let r = queue.shift(); r; r = queue.shift()) results.push(await convertLive(r.org_id, r.id, { hostId }));
}));
console.log(JSON.stringify(results, null, 2));
process.exit(results.every((r) => r.result === 'done') ? 0 : 2);
