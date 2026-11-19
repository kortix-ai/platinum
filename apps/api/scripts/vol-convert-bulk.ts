// Bulk format 1 -> 2 volume conversion (vol/convertBulk.ts). Admin tool: it
// writes host_commands directly, so run it where the control plane's
// DATABASE_URL is. Dry run is the default; --execute starts conversions.
//
//   bun scripts/vol-convert-bulk.ts --vulcan-org <id|slug> --kortix-org <id|slug>            # plan
//   bun scripts/vol-convert-bulk.ts --vulcan-org ... --kortix-org ... --execute --budget-gib-per-hour 200
//   bun scripts/vol-convert-bulk.ts --abort vol_a,vol_b      # end their conversions before the flip; they stay format 1
//   bun scripts/vol-convert-bulk.ts --preconvert-root vol_a --interval-min 10
//     # root disks in running sandboxes: keep the newest durable commit converted, no flip, until the
//     # sandbox's next natural start converts the delta and flips (runs until then; safe to stop and rerun)
//
// Flags: --include vulcan_source,kortix_drive,vulcan_fork,kortix_other,other
//        --max-per-host N  --max-in-flight N  --budget-gib-per-hour N (0 = none)
//        --max-attempts N  --max-volumes N  --allow-root  --poll-sec N  --only vol_a,vol_b (a hand-picked batch)
//        --state-file path (progress JSON, rewritten each pass)  --rows N  --json
import { writeFileSync } from 'node:fs';
import { loadConfig } from '../src/config';
import { abortBulk, BULK_CLASS_ORDER, buildPlan, bulkDefaults, gib, keepRootPreconverted, listBulkCandidates, renderPlan, runBulkConvert, type BulkClass, type BulkOpts } from '../src/vol/convertBulk';

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const val = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const list = (n: string) => (val(n) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const num = (n: string, d: number) => {
  const v = val(n);
  if (v === undefined) return d;
  const x = Number(v);
  if (!Number.isFinite(x) || x < 0) throw new Error(`--${n}: not a number`);
  return x;
};

const include = val('include') ? list('include') as BulkClass[] : undefined;
for (const c of include ?? []) if (!BULK_CLASS_ORDER.includes(c)) throw new Error(`--include: unknown class ${c}`);
const opts: BulkOpts = bulkDefaults({
  vulcanOrgs: list('vulcan-org'), kortixOrgs: list('kortix-org'), ...(include ? { include } : {}), only: list('only'),
  allowRoot: flag('allow-root'), maxPerHost: num('max-per-host', 2), maxInFlight: num('max-in-flight', 4),
  budgetBytesPerHour: num('budget-gib-per-hour', 200) * 2 ** 30, maxAttempts: num('max-attempts', 2), maxVolumes: num('max-volumes', 0),
  pollMs: num('poll-sec', 10) * 1000,
});
if (opts.maxPerHost < 1 || opts.maxInFlight < 1) throw new Error('--max-per-host and --max-in-flight must be >= 1');

await loadConfig();
if (val('abort')) {
  await abortBulk(list('abort'));
  process.exit(0);
}
if (val('preconvert-root')) {
  let stop = false;
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { stop = true; });
  const out = await keepRootPreconverted(list('preconvert-root'), { intervalMs: num('interval-min', 10) * 60_000, batchBlocks: val('batch-blocks') ? num('batch-blocks', 0) : undefined, parallel: val('parallel') ? num('parallel', 0) : undefined }, { shouldStop: () => stop });
  console.log(JSON.stringify(out));
  process.exit(0);
}
if (!flag('execute')) {
  const plan = buildPlan(await listBulkCandidates(opts), opts);
  if (flag('json')) console.log(JSON.stringify({ ...plan, eligible: plan.eligible.slice(0, num('rows', 50)) }, null, 2));
  else console.log(renderPlan(plan, opts, num('rows', 50)));
  process.exit(0);
}

const stateFile = val('state-file');
let stop = false;
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { stop = true; console.log(`[bulk] ${s}: stopping after this pass; started conversions complete on their own`); });
const p = await runBulkConvert(opts, {
  shouldStop: () => stop,
  onProgress: (pr) => { if (stateFile) writeFileSync(stateFile, JSON.stringify(pr, null, 2)); },
});
console.log(`[bulk] done: started ${p.started} (${gib(p.startedBytes)}), converted ${p.converted} (${gib(p.convertedBytes)}), failed ${p.failed.length}, deferred ${JSON.stringify(p.deferred)}`);
for (const f of p.failed) console.log(`[bulk]   failed ${f.volumeId} (${f.orgId}) ${f.code}: ${f.error}`);
process.exit(p.failed.length ? 2 : 0);
