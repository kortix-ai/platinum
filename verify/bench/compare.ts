// Compares two bench runs of the same suite, metric by metric.
//
//   bun verify/bench/compare.ts <runA> <runB> [--source local|volume] [--threshold 10]
//
// A run is named by its run id (city-mve0hjua) or <suite>:<run>. Records come
// from verify/bench/results, or from the BENCH_VOLUME volume (--source volume,
// the default when no local record matches and a token is set).
// A REGRESSION is a gate that passed in A and fails in B, or a gated metric
// that moved more than --threshold percent the wrong way (the gate's
// direction: < and <= lower is better, > and >= higher is better).
// Exit 1 on any regression.
import { Api, ENVS, LocalStore, VolumeStore, benchToken, type BenchRecord, type Store } from './lib.ts';
import { SUITES } from './suites.ts';

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(k); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const source = opt('--source');
const threshold = Number(opt('--threshold') ?? 10);
const [a, b] = argv;
if (!a || !b) { console.error('usage: bun verify/bench/compare.ts <runA> <runB> [--source local|volume] [--threshold 10]'); process.exit(64); }

const stores: Store[] = [];
if (source !== 'volume') stores.push(new LocalStore());
if (source === 'volume' || (source === undefined && (process.env.PT_BENCH_TOKEN || process.env.PT_TOKEN))) stores.push(new VolumeStore(new Api(ENVS.dev, benchToken()), process.env.BENCH_VOLUME ?? 'platinum-bench'));

async function find(ref: string): Promise<BenchRecord> {
  const [suite, run] = ref.includes(':') ? ref.split(':', 2) : [null, ref];
  for (const st of stores) {
    const names = suite ? [suite] : [...new Set([...SUITES.map((s) => s.name), ...(await st.suites().catch(() => []))])];
    for (const n of names) {
      const hit = (await st.history(n).catch(() => [])).filter((r) => r.run === run).pop();
      if (hit) return hit;
    }
  }
  throw new Error(`no record for ${ref} in ${stores.map((s) => s.where).join(', ')}`);
}

const A = await find(a), B = await find(b);
if (A.suite !== B.suite) { console.error(`different suites: ${A.suite} vs ${B.suite}`); process.exit(64); }
const pct = (x: number, y: number) => (x === 0 ? (y === 0 ? 0 : Infinity) : ((y - x) / Math.abs(x)) * 100);
const f = (x: number | null | undefined) => (x === null || x === undefined ? '—' : +x.toFixed(2) + '');
const regressions: string[] = [];

console.log(`${A.suite}: A=${A.run} (${A.at}, ${A.git_sha.slice(0, 9)}, ${A.ok ? 'pass' : 'FAIL'})  B=${B.run} (${B.at}, ${B.git_sha.slice(0, 9)}, ${B.ok ? 'pass' : 'FAIL'})`);
const pd = Object.keys({ ...A.params, ...B.params }).filter((k) => A.params[k] !== B.params[k]);
if (pd.length) console.log(`params differ: ${pd.map((k) => `${k} ${A.params[k] ?? '—'} → ${B.params[k] ?? '—'}`).join(', ')}`);

console.log('\ngates');
for (const k of [...new Set([...Object.keys(A.gates), ...Object.keys(B.gates)])]) {
  const ga = A.gates[k], gb = B.gates[k];
  let flag = '';
  if (ga?.pass && gb && !gb.pass) { flag = 'REGRESSION (gate now fails)'; regressions.push(k); }
  else if (ga && gb && ga.value !== null && gb.value !== null && ga.limit !== null && !(ga.op === '==' )) {
    const d = pct(ga.value, gb.value); const worse = ga.op.startsWith('<') ? d > threshold : d < -threshold;
    if (worse) { flag = `REGRESSION (${d > 0 ? '+' : ''}${d.toFixed(1)}%)`; regressions.push(k); }
  } else if (ga && !ga.pass && gb?.pass) flag = 'fixed';
  console.log(`  ${k.padEnd(28)} ${f(ga?.value).padStart(12)} → ${f(gb?.value).padEnd(12)} ${gb ? `${gb.op} ${f(gb.limit)}` : ''}  ${flag}`);
}

console.log('\nmetrics (changed by more than 1%)');
for (const k of [...new Set([...Object.keys(A.metrics), ...Object.keys(B.metrics)])].sort()) {
  const x = A.metrics[k], y = B.metrics[k];
  if (x === undefined || y === undefined) { console.log(`  ${k.padEnd(48)} ${f(x).padStart(12)} → ${f(y)}`); continue; }
  const d = pct(x, y);
  if (Math.abs(d) > 1) console.log(`  ${k.padEnd(48)} ${f(x).padStart(12)} → ${f(y).padEnd(12)} ${d > 0 ? '+' : ''}${Number.isFinite(d) ? d.toFixed(1) : '∞'}%`);
}
console.log(regressions.length ? `\n${regressions.length} regression(s): ${regressions.join(', ')}` : '\nno regressions');
process.exit(regressions.length ? 1 : 0);
