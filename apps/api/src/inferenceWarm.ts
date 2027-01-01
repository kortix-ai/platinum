// Keeps one TLS connection per upstream open on this control-plane node.
//
// The upstreams sit far from fr-par, and a new TLS connection costs several
// round trips before the request is even sent. Measured 2026-10-22: a reused
// connection survived 30 s idle and was gone after 90 s (Morph, OpenCode Zen,
// OpenRouter alike), and a request on a fresh connection took 500–770 ms
// against 140–250 ms on a warm one. So every WARM_MS, each upstream that served
// nothing in that time gets one cheap authenticated GET; fetch keeps the
// connection in its pool for the next real request. An upstream in use is
// never touched. PT_INFERENCE_WARM_MS overrides the period (0 turns it off).

import { selfUpstreams, upstreamAccess, upstreamAuth, type UpstreamName } from './inferenceModels';

const lastUsed = new Map<string, number>();

/** A real request just used this upstream: no warming needed for a while. */
export function noteUpstreamUse(upstream: string): void {
  lastUsed.set(upstream, Date.now());
}

// The cheapest authenticated GET each upstream answers.
const WARM_PATH: Record<UpstreamName, string> = {
  morph: '/models', zen: '/models', openrouter: '/key', groq: '/models', inworld: '/tts/v1/voices', google: '/models', bedrock: '/models',
};

function targets(): Array<{ upstream: string; url: string; auth: string }> {
  const out: Array<{ upstream: string; url: string; auth: string }> = [];
  for (const name of Object.keys(WARM_PATH) as UpstreamName[]) {
    const access = upstreamAccess(name);
    if (access) out.push({ upstream: name, url: `${access.url}${WARM_PATH[name]}`, auth: upstreamAuth(name, access.key) });
  }
  for (const box of selfUpstreams()) {
    out.push({ upstream: `self:${box.name}`, url: `${box.url.replace(/\/+$/, '')}/models`, auth: box.key ? `Bearer ${box.key}` : '' });
  }
  return out;
}

export async function warmUpstreams(periodMs: number, now = Date.now()): Promise<string[]> {
  const warmed: string[] = [];
  await Promise.all(targets().map(async (t) => {
    if (now - (lastUsed.get(t.upstream) ?? 0) < periodMs) return;
    try {
      const res = await fetch(t.url, {
        headers: t.auth ? { authorization: t.auth } : {},
        signal: AbortSignal.timeout(10_000),
      });
      await res.arrayBuffer();
      lastUsed.set(t.upstream, Date.now());
      warmed.push(t.upstream);
    } catch { /* unreachable now: the next real request fails over as usual */ }
  }));
  return warmed;
}

export function startInferenceWarmer(): void {
  const periodMs = Number(process.env.PT_INFERENCE_WARM_MS ?? 20_000);
  if (!(periodMs > 0)) return;
  const timer = setInterval(() => { void warmUpstreams(periodMs); }, periodMs);
  (timer as any).unref?.();
}
