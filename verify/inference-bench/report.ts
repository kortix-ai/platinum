// Markdown tables from a run directory (sweep.jsonl, deep.jsonl).
//   bun verify/inference-bench/report.ts <dir>  > report.md
import { existsSync, readFileSync } from 'node:fs';
import type { Sample } from './run';

const dir = process.argv[2]!;
const load = (f: string): Sample[] => existsSync(`${dir}/${f}`)
  ? readFileSync(`${dir}/${f}`, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const sweep = load('sweep.jsonl'), deep = load('deep.jsonl');

const nums = (xs: (number | undefined)[]) => xs.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
/** Nearest-rank percentile. With n < 1/(1-p) it is the max: the report says n. */
const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.ceil(p * xs.length) - 1)]! : NaN);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
/** Mean ± 95% CI half-width (normal approx; t for small n would be wider — n is printed). */
const ci = (xs: number[]) => (xs.length > 1 ? 1.96 * Math.sqrt(xs.reduce((a, x) => a + (x - mean(xs)) ** 2, 0) / (xs.length - 1)) / Math.sqrt(xs.length) : NaN);
const f0 = (x: number) => (Number.isFinite(x) ? Math.round(x).toString() : '–');
const s = (ms: number) => (Number.isFinite(ms) ? (ms / 1000).toFixed(2) : '–');
const group = <T,>(xs: T[], key: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]); return m; };

const out: string[] = [];
const models = [...new Set([...sweep, ...deep].map((x) => x.model))];

out.push('## Sweep: every target, short task (N per row, sequential)\n');
out.push('TTFT = first token of any kind (reasoning or answer). Decode = output tokens/s from first to last token. Times in seconds.\n');
for (const m of models) {
  out.push(`### ${m}\n`);
  out.push('| Target | Quant | N | OK | TTFT p50 | TTFT p90 | TTFT max | Answer p50 | Decode tok/s p50 | Decode mean ±95% | E2E p50 | Tool ok | $/req mean | Errors |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  const rows = [...group(sweep.filter((x) => x.model === m), (x) => x.target)].map(([target, xs]) => {
    const short = xs.filter((x) => x.test === 'short'), ok = short.filter((x) => x.ok), tool = xs.filter((x) => x.test === 'tool');
    const ttft = nums(ok.map((x) => x.ttft_ms)), dec = nums(ok.map((x) => x.decode_tps));
    const errs = [...group(xs.filter((x) => !x.ok), (x) => String(x.status || 'net'))].map(([k, v]) => `${k}×${v.length}`).join(' ');
    return { target, quant: xs[0]?.quant ?? '', n: short.length, ok: ok.length, ttft, dec,
      ans: nums(ok.map((x) => x.ttfc_ms)), e2e: nums(ok.map((x) => x.total_ms)), toolOk: tool.filter((x) => x.tool_ok).length, toolN: tool.length,
      cost: nums(ok.map((x) => x.cost_usd)), errs };
  }).sort((a, b) => (b.ok / b.n) - (a.ok / a.n) || pct(a.ttft, 0.5) - pct(b.ttft, 0.5));
  for (const r of rows) {
    out.push(`| ${r.target} | ${r.quant} | ${r.n} | ${r.ok} | ${s(pct(r.ttft, 0.5))} | ${s(pct(r.ttft, 0.9))} | ${s(r.ttft.at(-1) ?? NaN)} | ${s(pct(r.ans, 0.5))} | ${f0(pct(r.dec, 0.5))} | ${r.dec.length ? `${f0(mean(r.dec))} ±${f0(ci(r.dec))}` : '–'} | ${s(pct(r.e2e, 0.5))} | ${r.toolOk}/${r.toolN} | ${r.cost.length ? mean(r.cost).toFixed(5) : '–'} | ${r.errs} |`);
  }
  out.push('');
}

if (deep.length) {
  out.push('## Prefill: unique ~30k / ~120k token prompts (no cache), 64 output tokens\n');
  for (const m of models) {
    out.push(`### ${m}\n`);
    out.push('| Target | 30k N/ok | 30k TTFT p50 | 30k prefill tok/s | 120k N/ok | 120k TTFT p50 | 120k prefill tok/s |');
    out.push('|---|---|---|---|---|---|---|');
    for (const [target, xs] of group(deep.filter((x) => x.model === m && x.test.startsWith('prefill')), (x) => x.target)) {
      const cell = (t: string) => { const all = xs.filter((x) => x.test === t), ok = all.filter((x) => x.ok);
        return `${all.length}/${ok.length} | ${s(pct(nums(ok.map((x) => x.ttft_ms)), 0.5))} | ${f0(pct(nums(ok.map((x) => x.prefill_tps)), 0.5))}`; };
      out.push(`| ${target} | ${cell('prefill-30k')} | ${cell('prefill-120k')} |`);
    }
    out.push('');
  }
  out.push('## Prompt cache: the same ~20k prefix twice\n');
  out.push('| Model | Target | Cold TTFT | Warm TTFT | Warm cached tokens / prompt | Warm cost vs cold |');
  out.push('|---|---|---|---|---|---|');
  for (const [k, xs] of group(deep.filter((x) => x.test.startsWith('cache')), (x) => `${x.model}|${x.target}`)) {
    const cold = xs.find((x) => x.test === 'cache-cold'), warm = xs.find((x) => x.test === 'cache-warm');
    const [m, t] = k.split('|');
    out.push(`| ${m} | ${t} | ${cold?.ok ? s(cold.ttft_ms!) : 'fail'} | ${warm?.ok ? s(warm.ttft_ms!) : 'fail'} | ${warm?.ok ? `${warm.cached_tokens ?? 0} / ${warm.prompt_tokens ?? '?'}` : '–'} | ${cold?.cost_usd && warm?.cost_usd ? `${Math.round((warm.cost_usd / cold.cost_usd) * 100)}%` : '–'} |`);
  }
  out.push('');
  out.push('## Concurrency: 8 and 32 simultaneous short requests vs sequential\n');
  out.push('| Model | Target | c=1 TTFT p50 | c=8 ok | c=8 TTFT p50 / p90 | c=8 decode p50 | c=32 ok | c=32 TTFT p50 / p90 | c=32 decode p50 | c=32 errors |');
  out.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const [k, xs] of group(deep.filter((x) => x.test === 'concurrency'), (x) => `${x.model}|${x.target}`)) {
    const [m, t] = k.split('|');
    const base = nums(sweep.filter((x) => x.model === m && x.target === t && x.test === 'short' && x.ok).map((x) => x.ttft_ms));
    const at = (c: number) => { const all = xs.filter((x) => x.conc === c), ok = all.filter((x) => x.ok), tt = nums(ok.map((x) => x.ttft_ms));
      return { ok: `${ok.length}/${all.length}`, tt: `${s(pct(tt, 0.5))} / ${s(pct(tt, 0.9))}`, dec: f0(pct(nums(ok.map((x) => x.decode_tps)), 0.5)),
        errs: [...group(all.filter((x) => !x.ok), (x) => String(x.status || 'net'))].map(([e, v]) => `${e}×${v.length}`).join(' ') }; };
    const c8 = at(8), c32 = at(32);
    out.push(`| ${m} | ${t} | ${s(pct(base, 0.5))} | ${c8.ok} | ${c8.tt} | ${c8.dec} | ${c32.ok} | ${c32.tt} | ${c32.dec} | ${c32.errs} |`);
  }
  out.push('');
}

const all = [...sweep, ...deep];
const spend = all.reduce((a, x) => a + (x.cost_usd ?? 0), 0);
out.push(`## Spend\n\n${all.length} requests, ${all.filter((x) => x.ok).length} successful, estimated spend $${spend.toFixed(2)} (reported usage.cost where the upstream returns it, else the price table; failed requests are not counted).\n`);
console.log(out.join('\n'));
