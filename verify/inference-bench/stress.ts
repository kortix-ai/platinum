// Stress test: sustained concurrency against one OpenAI-compatible target.
//
//   bun verify/inference-bench/stress.ts --url <base>/chat/completions --key-env <ENV> \
//     --model <id> [--phases 50:30,100:30] [--long-every 10] [--extra-json '{"provider":{...}}'] [--out file.jsonl]
//
// Each phase "C:S" runs C workers for S seconds; each worker sends streamed
// requests back to back (short prompt, max_tokens 64; every Nth request a
// ~30k-token prompt). One JSONL line per request: status, ttft, total, error.
// Prints per-phase status counts and latency percentiles.

import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  url: { type: 'string' }, 'key-env': { type: 'string' }, model: { type: 'string' },
  phases: { type: 'string', default: '50:30,100:30' }, 'long-every': { type: 'string', default: '0' },
  'extra-json': { type: 'string', default: '{}' }, out: { type: 'string' }, label: { type: 'string', default: '' },
} });
const key = process.env[values['key-env']!] ?? '';
if (!values.url || !key || !values.model) throw new Error('--url, --key-env (set) and --model are required');
const extra = JSON.parse(values['extra-json']!);
const longEvery = Number(values['long-every']);
const filler = 'The quick brown fox jumps over the lazy dog. '.repeat(3_000); // ~30k tokens

type Sample = { phase: string; status: number; ttftMs: number | null; totalMs: number; long: boolean; error?: string };

async function one(phase: string, long: boolean): Promise<Sample> {
  const t0 = performance.now();
  const content = `${long ? filler : ''}Reply with one short sentence about the number ${Math.floor(Math.random() * 1e6)}.`;
  try {
    const res = await fetch(values.url!, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: values.model, stream: true, max_tokens: 64, reasoning_effort: 'low',
        messages: [{ role: 'user', content }], ...extra }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      return { phase, status: res.status, ttftMs: null, totalMs: performance.now() - t0, long, error: text.slice(0, 200) };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let ttft: number | null = null;
    let buf = '';
    let midError: string | undefined;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      buf += dec.decode(r.value, { stream: true });
      if (ttft === null && buf.includes('data:')) ttft = performance.now() - t0;
      if (!midError && /"error"\s*:/.test(buf)) midError = buf.slice(buf.indexOf('"error"'), buf.indexOf('"error"') + 160);
      if (buf.length > 8192) buf = buf.slice(-4096);
    }
    const done = buf.includes('[DONE]');
    return { phase, status: midError ? 299 : done ? 200 : 298, ttftMs: ttft, totalMs: performance.now() - t0, long,
      ...(midError ? { error: midError } : done ? {} : { error: 'no [DONE]' }) };
  } catch (e) {
    return { phase, status: 0, ttftMs: null, totalMs: performance.now() - t0, long, error: String((e as Error)?.message ?? e).slice(0, 200) };
  }
}

const q = (v: number[], p: number) => v.length ? Math.round(v[Math.min(v.length - 1, Math.floor(p * v.length))]!) : null;
const all: Sample[] = [];
for (const spec of values.phases!.split(',')) {
  const [c, s] = spec.split(':').map(Number) as [number, number];
  const phase = `c${c}`;
  const deadline = Date.now() + s * 1000;
  let n = 0;
  const samples: Sample[] = [];
  await Promise.all(Array.from({ length: c }, async () => {
    while (Date.now() < deadline) {
      n += 1;
      const sample = await one(phase, longEvery > 0 && n % longEvery === 0);
      samples.push(sample);
      if (values.out) appendFileSync(values.out, JSON.stringify({ label: values.label, model: values.model, ...sample }) + '\n');
    }
  }));
  all.push(...samples);
  const by = samples.reduce((m, x) => ({ ...m, [x.status]: (m[x.status] ?? 0) + 1 }), {} as Record<number, number>);
  const ttft = samples.filter((x) => x.ttftMs !== null && !x.long).map((x) => x.ttftMs!).sort((a, b) => a - b);
  const longTtft = samples.filter((x) => x.ttftMs !== null && x.long).map((x) => x.ttftMs!).sort((a, b) => a - b);
  console.log(`${values.label} ${values.model} ${phase} ${s}s: requests=${samples.length} statuses=${JSON.stringify(by)} `
    + `ttft p50/p90/p99=${q(ttft, 0.5)}/${q(ttft, 0.9)}/${q(ttft, 0.99)} ms`
    + (longTtft.length ? ` long(30k) ttft p50/p90=${q(longTtft, 0.5)}/${q(longTtft, 0.9)} ms n=${longTtft.length}` : ''));
  const errs = samples.filter((x) => x.error).slice(0, 3).map((x) => `${x.status}: ${x.error}`);
  if (errs.length) console.log('  sample errors:', errs);
}
console.log(`TOTAL ${values.label} ${values.model}: ${all.length} requests, 200=${all.filter((x) => x.status === 200).length}`);
