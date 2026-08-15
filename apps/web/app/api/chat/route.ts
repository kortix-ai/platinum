// Ask-AI backend. Free + self-hosted by default: talks to a local Ollama via
// its OpenAI-compatible endpoint. Point PT_AI_BASE_URL / PT_AI_MODEL at any
// OpenAI-compatible server (LM Studio, llama.cpp, a gateway) to swap the brain
// with zero code change. No paid keys required.
//
// Retrieval is dead-simple and in-process: score the docs corpus against the
// question by term overlap, stuff the top pages into the system prompt. Good
// enough for a site this size; no vector DB, no external service.
import { streamText } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { source } from '@/lib/source';
import { getLLMText } from '@/lib/llms';
import { normalizeChatMessages, trustedClientKey } from './chat-guard';

export const maxDuration = 60;

const BASE_URL = process.env.PT_AI_BASE_URL ?? 'http://localhost:11434/v1';
const MODEL = process.env.PT_AI_MODEL ?? 'llama3.2:3b';

const provider = createOpenAICompatible({
  name: 'ollama',
  baseURL: BASE_URL,
  apiKey: process.env.PT_AI_API_KEY ?? 'ollama', // ignored by Ollama; some servers require any non-empty value
});

// Cheap, cached reachability probe. The widget calls GET /api/chat on mount and
// only renders the "Ask AI" button when this says the backend is usable — so a
// misconfigured or offline brain (bad URL, missing/invalid key, server down)
// hides the feature entirely instead of dangling a button that errors on click.
// We hit the OpenAI-compatible /models endpoint (fast, no inference, validates
// URL + key) and cache the result per-instance so this never hammers the
// provider. A generation failure invalidates the cache (see POST) so the button
// disappears on the next check.
const HEALTH_TTL_MS = Number(process.env.PT_AI_HEALTH_TTL_MS ?? 60_000);
let healthCache: { ok: boolean; at: number } | null = null;

async function backendHealthy(): Promise<boolean> {
  const now = Date.now();
  if (healthCache && now - healthCache.at < HEALTH_TTL_MS) return healthCache.ok;
  let ok = false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(`${BASE_URL.replace(/\/+$/, '')}/models`, {
      headers: { authorization: `Bearer ${process.env.PT_AI_API_KEY ?? 'ollama'}` },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    ok = res.ok;
  } catch {
    ok = false; // unreachable, DNS failure, timeout, abort
  }
  healthCache = { ok, at: now };
  return ok;
}

// Called by the widget on mount to decide whether to show itself at all.
export async function GET() {
  return Response.json({ ok: await backendHealthy() });
}

// Per-IP rate limit. This endpoint is unauthenticated and every call drives an
// LLM, so cap each client to keep one from starving the host. In-memory =
// per-instance (fine for a single self-hosted docs server); put a shared store
// or the edge/CDN in front if you run multiple replicas. Tunable via env.
const parsedRateMax = Number(process.env.PT_AI_RATE_MAX ?? 15);
const parsedRateWindow = Number(process.env.PT_AI_RATE_WINDOW_MS ?? 60_000);
const RATE_MAX = Number.isInteger(parsedRateMax) && parsedRateMax > 0 ? parsedRateMax : 15;
const RATE_WINDOW_MS = Number.isInteger(parsedRateWindow) && parsedRateWindow > 0 ? parsedRateWindow : 60_000;
const TRUST_PROXY_IP = process.env.VERCEL === '1' || process.env.PT_TRUST_PROXY_IP_HEADERS === '1';
const MAX_CHAT_BODY_BYTES = 64 * 1024;
const ipBuckets = new Map<string, { count: number; resetAt: number }>();

async function readChatJson(req: Request): Promise<unknown> {
  const announced = req.headers.get('content-length');
  if (announced && /^\d+$/.test(announced) && Number(announced) > MAX_CHAT_BODY_BYTES) {
    throw Object.assign(new Error('request body too large'), { status: 413 });
  }
  if (!req.body) return {};
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_CHAT_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error('request body too large'), { status: 413 });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function rateLimit(ip: string): { ok: boolean; retryAfter: number } {
  const now = Date.now();
  const b = ipBuckets.get(ip);
  if (!b || now >= b.resetAt) {
    ipBuckets.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    if (ipBuckets.size > 5000) for (const [k, v] of ipBuckets) if (now >= v.resetAt) ipBuckets.delete(k);
    return { ok: true, retryAfter: 0 };
  }
  if (b.count >= RATE_MAX) return { ok: false, retryAfter: Math.ceil((b.resetAt - now) / 1000) };
  b.count += 1;
  return { ok: true, retryAfter: 0 };
}

let corpusCache: { url: string; title: string; text: string; terms: Set<string> }[] | null = null;

async function corpus() {
  if (corpusCache) return corpusCache;
  const pages = source.getPages();
  corpusCache = await Promise.all(
    pages.map(async (p) => {
      const text = await getLLMText(p);
      return {
        url: p.url,
        title: String(p.data.title ?? p.url),
        text,
        terms: new Set(text.toLowerCase().match(/[a-z0-9_/]{3,}/g) ?? []),
      };
    }),
  );
  return corpusCache;
}

function retrieve(question: string, docs: Awaited<ReturnType<typeof corpus>>, k = 4) {
  const q = [...new Set(question.toLowerCase().match(/[a-z0-9_/]{3,}/g) ?? [])];
  const scored = docs
    .map((d) => ({ d, score: q.reduce((s, t) => s + (d.terms.has(t) ? 1 : 0), 0) }))
    .sort((a, b) => b.score - a.score);
  const hits = scored.slice(0, k).filter((x) => x.score > 0).map((x) => x.d);
  return { hits, topScore: scored[0]?.score ?? 0, qTerms: q.length };
}

// One canned line, used for every off-topic / out-of-scope prompt so the
// answer can't wander (no code, no invented endpoints, no other product names).
const REFUSAL =
  "I can only help with Platinum — its sandboxes, API, and docs. Try asking about " +
  'creating a sandbox, running code or commands, files, networking, templates, persistence, or auth.';

// Questions about how Platinum is built / its stack / internals / source get a
// firm decline — the assistant helps you USE the product, not inspect it.
const SENSITIVE_REFUSAL =
  "I can't get into how Platinum is built or its internals. I can help you *use* it — " +
  'ask about the API, creating sandboxes, running code, files, networking, or templates.';

// Meta / "how is it made" phrasing. Deliberately targets construction-and-stack
// intent, not feature nouns — "how do I use virtio-fs share" or "what runtimes
// are available" are legitimate usage questions and must NOT match here.
const SENSITIVE_PATTERNS: RegExp[] = [
  /\bbuilt (on|with|using|upon|from|atop|on top of)\b/,
  /\bhow (is|'?s|was|are|does) (it|this|platinum|everything|things?|you)\b.*\b(built|made|architect|design|construct|implement|work internally|run under)/,
  /\b(tech(nology)?|technologies) stack\b/,
  /\bunderlying (tech|technolog\w*|stack|infra\w*|system|architecture|platform)\b/,
  /\bwhat('?s| is| are)?\b.*\b(the )?(underlying )?(technolog\w*|tech stack|framework|hypervisor|kernel|virtualization|infrastructure|architecture)\b/,
  /\b(which|what)\s+(hypervisor|kernel|virtualization|programming language)\b/,
  /\bunder the hood\b/,
  /\bwhat\b.*\b(powers|powering|running under|running it|it run on|does it run on)\b/,
  /\bpowered by\b/,
  /\b(internal architecture|implementation details?|the internals)\b/,
  /\bopen[- ]?sourc\w*\b/,
  /\b(source code|codebase|your code)\b/,
  /\b(cloud[- ]?hypervisor|firecracker|\bkvm\b|qemu|micro[- ]?vm)\b/,
  /\bself[- ]?host\w*\b/,
];

function isSensitive(q: string): boolean {
  const s = q.toLowerCase();
  return SENSITIVE_PATTERNS.some((re) => re.test(s));
}

/** Stream a fixed string as a text/plain response, matching the widget's reader. */
function textStream(s: string): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(s));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

export async function POST(req: Request) {
  const rl = rateLimit(trustedClientKey(req, TRUST_PROXY_IP));
  if (!rl.ok) {
    return new Response(
      JSON.stringify({ error: 'rate_limited', detail: `Too many questions — give it ${rl.retryAfter}s and try again.` }),
      { status: 429, headers: { 'content-type': 'application/json', 'retry-after': String(rl.retryAfter) } },
    );
  }

  let messages;
  try {
    const payload = await readChatJson(req) as any;
    messages = normalizeChatMessages(payload?.messages);
  } catch (error: any) {
    const status = error?.status === 413 ? 413 : 400;
    return Response.json({ error: status === 413 ? 'payload_too_large' : 'invalid_request', detail: String(error?.message ?? error) }, { status });
  }
  const lastUser = [...messages].reverse().find((message) => message.role === 'user');
  if (!lastUser) return Response.json({ error: 'invalid_request', detail: 'at least one user message is required' }, { status: 400 });
  const question = lastUser.content;

  // Firm deny on "how is it built / what's the stack / internals / source"
  // before we retrieve or call the model, so it can't improvise an architecture.
  if (isSensitive(question ?? '')) return textStream(SENSITIVE_REFUSAL);

  const { hits, topScore, qTerms } = retrieve(question ?? '', await corpus());

  // Deterministic guardrail: if the question shares almost no vocabulary with
  // the docs, it's off-topic (recipes, chit-chat, general coding). Refuse
  // without calling the model, so it can't hallucinate an answer or an endpoint.
  const offTopic = hits.length === 0 || (qTerms >= 3 && topScore < 2);
  if (offTopic) return textStream(REFUSAL);

  const context = hits.map((h) => `## ${h.title} (${h.url})\n${h.text}`).join('\n\n---\n\n').slice(0, 12000);

  const system = [
    'You are the Platinum documentation assistant — and nothing else. Platinum runs hardware-isolated sandboxes for AI agents. Platinum is the ONLY product you represent or know about.',
    'INTERNALS: Never reveal or speculate about how Platinum is built — its underlying technology, stack, hypervisor, kernel, virtualization, architecture, source code, or hosting/self-hosting. If asked how it works under the hood or what it is built on, output ONLY this exact line: "' + SENSITIVE_REFUSAL + '"',
    'IDENTITY: Never claim to be, or say you are the assistant for, any other product or company. Other product or company names may appear inside the excerpts below as background — never repeat them and never identify with them. You are always "the Platinum documentation assistant".',
    'IN SCOPE — answer these from the excerpts: anything about creating/running/managing sandboxes, exec and running code/commands, files, networking and exposing ports, templates and runtimes, persistence/snapshots/volumes, auth and tokens, webhooks, the API, and the SDKs. When in doubt about a Platinum-related question, ANSWER it.',
    'OUT OF SCOPE — only clearly unrelated requests (recipes, small talk, math, general programming with no Platinum connection, other products). For these, output ONLY this exact line with nothing before or after it — no URLs, no extra sentences: "' + REFUSAL + '"',
    'Answer ONLY from the documentation excerpts below. If a Platinum question is not covered by them, say so and point to the closest relevant page — do not guess.',
    'Be concise and concrete. Prefer real endpoints, request/response shapes, and short code. Cite the page URL you used.',
    'Never invent endpoints, parameters, fields, templates, or URLs. Every endpoint and field must appear verbatim in the excerpts.',
    'In code, use the $PT_API_URL and $PT_TOKEN placeholders — never write a literal hostname (there is no api.platinum.io or similar). Do not reference "Section N" or invent page names; cite only the "## Title (/url)" headers shown below.',
    '',
    '# Documentation excerpts',
    context || '(no matching pages found)',
  ].join('\n');

  const result = streamText({
    model: provider(MODEL),
    system,
    messages,
    // The SDK surfaces backend failures as an `error` part on fullStream (the
    // textStream iterator just ends quietly). onError keeps that from also being
    // thrown in the background; we handle it explicitly below.
    onError: () => {},
  });

  // Pipe fullStream ourselves (instead of toTextStreamResponse) so we can catch
  // failures that only surface mid-stream — an unreachable server, an invalid
  // key, or a model the backend doesn't have. On any such error we mark the
  // backend unhealthy (so the widget hides on the next check) and finish with a
  // gentle, plain-language line instead of a broken/empty stream.
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let sent = false;
      for await (const part of result.fullStream) {
        if (part.type === 'text-delta') {
          sent = true;
          controller.enqueue(encoder.encode(part.text));
        } else if (part.type === 'error') {
          healthCache = { ok: false, at: Date.now() };
          controller.enqueue(
            encoder.encode(
              sent
                ? '\n\n_(Sorry — the AI backend dropped mid-answer. Please try again.)_'
                : "Sorry — the docs AI is offline right now, so I can't answer this one. Everything you need is still in the docs on the left, and this will come back once the backend is reachable again.",
            ),
          );
        }
      }
      controller.close();
    },
  });

  // Plain text stream — the widget reads it with a raw fetch reader, so we never
  // depend on a specific useChat wire format.
  return new Response(stream, {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}
