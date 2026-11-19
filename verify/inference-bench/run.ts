// Inference benchmark: every upstream Platinum Inference can use, measured the
// same way, plus Platinum itself (to measure its overhead) and, when given, a
// self-hosted OpenAI-compatible endpoint (a future GPU box).
//
//   bun verify/inference-bench/run.ts --phase sweep --out <dir>
//   bun verify/inference-bench/run.ts --phase deep  --out <dir>   (reads <dir>/sweep.jsonl to pick core targets)
//   bun verify/inference-bench/report.ts <dir>                    (markdown tables)
//
// Keys come from the environment, never argv:
//   BENCH_MORPH_KEY, BENCH_ZEN_KEY, BENCH_OPENROUTER_KEY,
//   BENCH_PLATINUM_PROD_KEY, BENCH_PLATINUM_DEV_KEY,
//   BENCH_SELF_URL + BENCH_SELF_KEY (+ BENCH_SELF_MODEL_<MODEL>, e.g. BENCH_SELF_MODEL_GLM)
// A target whose key is unset is skipped. OpenRouter endpoints are taken live
// from /models/<slug>/endpoints and kept only when OpenRouter's ZDR feed lists
// them; each request pins one endpoint (provider.only=[tag], zdr, deny).
import { appendFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';

export type Price = { input: number; cachedInput: number; output: number }; // USD per 1M tokens
type Model = { id: string; morph: string; orSlug: string; zenPrice: Price; morphPrice: Price; platinumPrice: Price };
export const MODELS: Model[] = [
  { id: 'deepseek-v4.1-flash', morph: 'morph-dsv41flash-1017', orSlug: 'deepseek/deepseek-v4.1-flash-1017',
    morphPrice: { input: 0.15, cachedInput: 0.003, output: 0.6 }, zenPrice: { input: 0.3, cachedInput: 0.006, output: 1.2 },
    platinumPrice: { input: 0.3, cachedInput: 0.006, output: 1.2 } },
  { id: 'glm-5.3-flash', morph: 'morph-glm53flash', orSlug: 'z-ai/glm-5.3-flash',
    morphPrice: { input: 0.1, cachedInput: 0.02, output: 0.35 }, zenPrice: { input: 0.15, cachedInput: 0.03, output: 0.5 },
    platinumPrice: { input: 0.15, cachedInput: 0.03, output: 0.5 } },
];

export type Target = {
  name: string; kind: 'morph' | 'zen' | 'openrouter' | 'platinum' | 'self'; model: string; url: string; key: string;
  wireModel: string; extra?: Record<string, unknown>; headers?: Record<string, string>; price?: Price; quant?: string;
};

const env = (k: string) => process.env[k] ?? '';

async function openRouterTargets(m: Model, zdr: Set<string>): Promise<Target[]> {
  const key = env('BENCH_OPENROUTER_KEY');
  if (!key) return [];
  const res = await fetch(`https://openrouter.ai/api/v1/models/${m.orSlug}/endpoints`);
  const eps = ((await res.json()) as any).data.endpoints as any[];
  return eps.filter((e) => zdr.has(`${m.orSlug}|${e.tag}`)).map((e) => ({
    name: `openrouter:${e.tag}`, kind: 'openrouter' as const, model: m.id, url: 'https://openrouter.ai/api/v1', key,
    wireModel: m.orSlug, quant: e.quantization,
    extra: { provider: { only: [e.tag], allow_fallbacks: false, zdr: true, data_collection: 'deny' } },
    price: { input: Number(e.pricing.prompt) * 1e6, cachedInput: Number(e.pricing.input_cache_read ?? e.pricing.prompt) * 1e6, output: Number(e.pricing.completion) * 1e6 },
  }));
}

export async function allTargets(): Promise<Target[]> {
  const zdrFeed = (await (await fetch('https://openrouter.ai/api/v1/endpoints/zdr')).json()) as any;
  const zdr = new Set<string>(((zdrFeed.data ?? zdrFeed) as any[]).map((r) => `${r.model_id}|${r.tag}`));
  const out: Target[] = [];
  for (const m of MODELS) {
    if (env('BENCH_MORPH_KEY')) out.push({ name: 'morph', kind: 'morph', model: m.id, url: 'https://api.morphllm.com/v1', key: env('BENCH_MORPH_KEY'), wireModel: m.morph, price: m.morphPrice });
    if (env('BENCH_ZEN_KEY')) out.push({ name: 'zen', kind: 'zen', model: m.id, url: 'https://opencode.ai/zen/v1', key: env('BENCH_ZEN_KEY'), wireModel: m.id, price: m.zenPrice, headers: { 'x-opencode-session': `bench-${m.id}`, 'user-agent': 'Platinum bench' } });
    for (const [name, url, k] of [['platinum-prod', 'https://api.platinum.dev/v1/inference', 'BENCH_PLATINUM_PROD_KEY'], ['platinum-dev', 'https://api-dev.platinum.dev/v1/inference', 'BENCH_PLATINUM_DEV_KEY']] as const) {
      if (env(k)) out.push({ name, kind: 'platinum', model: m.id, url, key: env(k), wireModel: m.id, price: m.platinumPrice });
    }
    const selfModel = env(`BENCH_SELF_MODEL_${m.id.split('-')[0]!.toUpperCase()}`);
    if (env('BENCH_SELF_URL') && selfModel) out.push({ name: 'self', kind: 'self', model: m.id, url: env('BENCH_SELF_URL').replace(/\/+$/, ''), key: env('BENCH_SELF_KEY'), wireModel: selfModel });
    out.push(...(await openRouterTargets(m, zdr)));
  }
  return out;
}

// ── prompts ──────────────────────────────────────────────────────────────────
const FILLER = 'Platinum runs agent sandboxes as microVMs. Each sandbox boots from a template, mounts volumes, and exposes ports. ';
/** ~`tokens` tokens of filler (≈4 chars/token), led by a nonce so no upstream can serve it from cache. */
export function longPrompt(tokens: number, nonce: string, prefix = ''): string {
  const body = FILLER.repeat(Math.ceil((tokens * 4) / FILLER.length)).slice(0, tokens * 4);
  return `${prefix}[${nonce}] ${body}\n\nIgnore the text above. In one sentence, what is a sandbox?`;
}
const SHORT_TASK = 'Write a numbered list of 12 practical tips for writing reliable shell scripts, one line each.';
const TOOL = [{ type: 'function', function: { name: 'get_weather', description: 'Weather for a city',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];

// ── one request ─────────────────────────────────────────────────────────────
export type Sample = {
  ts: string; phase: string; test: string; target: string; kind: string; model: string; quant?: string; conc: number;
  ok: boolean; status: number; error?: string;
  ttft_ms?: number; ttfc_ms?: number; total_ms: number; decode_tps?: number; prefill_tps?: number;
  prompt_tokens?: number; cached_tokens?: number; completion_tokens?: number; reasoning_tokens?: number;
  cost_usd?: number; cost_source?: 'reported' | 'table'; tool_ok?: boolean;
};

export async function runOne(t: Target, opts: { phase: string; test: string; conc: number; messages: any[]; maxTokens: number; tools?: any[] }): Promise<Sample> {
  const t0 = performance.now();
  const base: Sample = { ts: new Date().toISOString(), phase: opts.phase, test: opts.test, target: t.name, kind: t.kind, model: t.model, quant: t.quant, conc: opts.conc, ok: false, status: 0, total_ms: 0 };
  const body: Record<string, unknown> = { model: t.wireModel, messages: opts.messages, max_tokens: opts.maxTokens, stream: true, stream_options: { include_usage: true }, ...(t.extra ?? {}) };
  if (opts.tools) body.tools = opts.tools;
  let res: Response;
  try {
    res = await fetch(`${t.url}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(300_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${t.key}`, ...(t.headers ?? {}) }, body: JSON.stringify(body) });
  } catch (e) {
    return { ...base, total_ms: performance.now() - t0, error: `network: ${(e as Error).message}`.slice(0, 200) };
  }
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    return { ...base, status: res.status, total_ms: performance.now() - t0, error: text.slice(0, 200) };
  }
  let tFirst: number | undefined, tFirstContent: number | undefined, tLast = t0, usage: any, buf = '', toolName = '', toolArgs = '', errFrame: string | undefined;
  const dec = new TextDecoder();
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const ev = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = ev.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
        if (!data || data === '[DONE]') continue;
        let j: any; try { j = JSON.parse(data); } catch { continue; }
        if (j.error) { errFrame = JSON.stringify(j.error).slice(0, 200); continue; }
        if (j.usage) usage = j.usage;
        const d = j.choices?.[0]?.delta;
        if (!d) continue;
        const now = performance.now();
        const any = d.content || d.reasoning_content || d.reasoning || d.tool_calls;
        if (any) { tFirst ??= now; tLast = now; }
        if (d.content || d.tool_calls) tFirstContent ??= now;
        for (const tc of d.tool_calls ?? []) { if (tc.function?.name) toolName = tc.function.name; toolArgs += tc.function?.arguments ?? ''; }
      }
    }
  } catch (e) {
    return { ...base, status: res.status, total_ms: performance.now() - t0, error: `stream: ${(e as Error).message}`.slice(0, 200) };
  }
  const total = performance.now() - t0;
  if (errFrame || tFirst === undefined) return { ...base, status: res.status, total_ms: total, error: errFrame ?? 'no tokens' };
  const prompt = usage?.prompt_tokens, cached = usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0;
  const completion = usage?.completion_tokens, reasoning = usage?.completion_tokens_details?.reasoning_tokens;
  const decodeS = (tLast - tFirst) / 1000;
  let cost: number | undefined, source: Sample['cost_source'];
  if (typeof usage?.cost === 'number') { cost = usage.cost; source = 'reported'; }
  else if (t.price && prompt !== undefined) {
    cost = ((prompt - cached) * t.price.input + cached * t.price.cachedInput + (completion ?? 0) * t.price.output) / 1e6; source = 'table';
  }
  let toolOk: boolean | undefined;
  if (opts.tools) { try { toolOk = toolName === 'get_weather' && /paris/i.test(JSON.parse(toolArgs || '{}').city ?? ''); } catch { toolOk = false; } }
  return { ...base, ok: true, status: res.status, ttft_ms: tFirst - t0, ttfc_ms: tFirstContent !== undefined ? tFirstContent - t0 : undefined,
    total_ms: total, decode_tps: completion && decodeS > 0.05 ? (completion - 1) / decodeS : undefined,
    prefill_tps: prompt ? (prompt - cached) / ((tFirst - t0) / 1000) : undefined,
    prompt_tokens: prompt, cached_tokens: cached, completion_tokens: completion, reasoning_tokens: reasoning, cost_usd: cost, cost_source: source, tool_ok: toolOk };
}

// ── phases ───────────────────────────────────────────────────────────────────
const nonce = () => crypto.randomUUID().slice(0, 8);
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]!); }));
}

async function sweep(targets: Target[], out: string, n: number) {
  await pool(targets, 12, async (t) => {
    for (let k = 0; k < n; k++) {
      write(out, await runOne(t, { phase: 'sweep', test: 'short', conc: 1, maxTokens: 1000,
        messages: [{ role: 'user', content: `[${nonce()}] ${SHORT_TASK}` }] }));
    }
    for (let k = 0; k < 2; k++) {
      write(out, await runOne(t, { phase: 'sweep', test: 'tool', conc: 1, maxTokens: 800, tools: TOOL,
        messages: [{ role: 'user', content: `[${nonce()}] What is the weather in Paris? Use the tool.` }] }));
    }
    process.stderr.write(`sweep done ${t.model} ${t.name}\n`);
  });
}

async function deep(targets: Target[], out: string) {
  await pool(targets, 6, async (t) => {
    for (const [size, n] of [[30_000, 3], [120_000, 2]] as const) {
      for (let k = 0; k < n; k++) {
        write(out, await runOne(t, { phase: 'deep', test: `prefill-${size / 1000}k`, conc: 1, maxTokens: 64,
          messages: [{ role: 'user', content: longPrompt(size, nonce()) }] }));
      }
    }
    // Cache: the same ~20k prefix twice; the second should report cached tokens and a lower TTFT.
    const prefix = `[cache-${nonce()}] `;
    for (const k of [0, 1]) {
      write(out, await runOne(t, { phase: 'deep', test: k ? 'cache-warm' : 'cache-cold', conc: 1, maxTokens: 64,
        messages: [{ role: 'system', content: longPrompt(20_000, 'fixed', prefix) }, { role: 'user', content: `Question ${k}: say ok.` }] }));
      await Bun.sleep(1500);
    }
    for (const c of [8, 32]) {
      const runs = await Promise.all(Array.from({ length: c }, () => runOne(t, { phase: 'deep', test: 'concurrency', conc: c, maxTokens: 300,
        messages: [{ role: 'user', content: `[${nonce()}] ${SHORT_TASK}` }] })));
      for (const r of runs) write(out, r);
    }
    process.stderr.write(`deep done ${t.model} ${t.name}\n`);
  });
}

function write(out: string, s: Sample) { appendFileSync(out, JSON.stringify(s) + '\n'); }

if (import.meta.main) {
  const { values } = parseArgs({ options: { phase: { type: 'string', default: 'sweep' }, out: { type: 'string' }, n: { type: 'string', default: '6' },
    core: { type: 'string', default: '4' }, only: { type: 'string' } } });
  const dir = values.out!;
  mkdirSync(dir, { recursive: true });
  let targets = await allTargets();
  if (values.only) { const re = new RegExp(values.only); targets = targets.filter((t) => re.test(`${t.model}:${t.name}`)); }
  if (values.phase === 'sweep') {
    process.stderr.write(`sweep: ${targets.length} targets\n`);
    await sweep(targets, `${dir}/sweep.jsonl`, Number(values.n));
  } else {
    // Core: every direct/Platinum/self target + the best `core` OpenRouter endpoints per model from the sweep
    // (successful, ranked by median TTFT then decode speed).
    const prior = existsSync(`${dir}/sweep.jsonl`) ? readFileSync(`${dir}/sweep.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Sample) : [];
    const k = Number(values.core);
    const best = new Set<string>();
    for (const m of MODELS) {
      const byT = new Map<string, Sample[]>();
      for (const s of prior.filter((s) => s.model === m.id && s.kind === 'openrouter' && s.test === 'short')) byT.set(s.target, [...(byT.get(s.target) ?? []), s]);
      const ranked = [...byT].filter(([, ss]) => ss.every((s) => s.ok)).map(([name, ss]) => {
        const med = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? Infinity;
        return { name, ttft: med(ss.map((s) => s.ttft_ms!)), tps: med(ss.map((s) => s.decode_tps ?? 0)) };
      }).sort((a, b) => a.ttft - b.ttft || b.tps - a.tps).slice(0, k);
      for (const r of ranked) best.add(`${m.id}|${r.name}`);
    }
    // --only overrides the automatic core pick.
    if (!values.only) targets = targets.filter((t) => t.kind !== 'openrouter' || best.has(`${t.model}|${t.name}`));
    process.stderr.write(`deep: ${targets.length} targets\n`);
    await deep(targets, `${dir}/deep.jsonl`);
  }
}
