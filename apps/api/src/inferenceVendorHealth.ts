// Inference vendor health, for alert-cron (scripts/alert-cron.ts).
//
// Why: between 2026-10-28 and 2026-11-11 four inference vendors failed on
// prod and nothing paged. OpenRouter's account was deleted (401 "User not
// found"), Morph and then Zen ran out of balance (402), and Groq stopped
// answering (401). Groq was the only vendor behind the Kortix voice's speech-to-text
// and fast models, so voice calls went silent for days until a person tried
// one. The router's failover hid the rest: it skipped the dead vendor and
// nobody saw the margin of safety go to zero.
//
// Three checks, every alert-cron tick (2 min), on each control plane:
//   1. probe   : one cheap authenticated request per vendor in use (a 1-token
//                completion on the model Platinum routes there, or Inworld's
//                voice list). A refusal (401/402/403, a retired model 404,
//                Google's 400 for an invalid key) pages `inference_vendor_refused:<vendor>`,
//                even when no traffic reaches that vendor (a fallback nobody
//                is using is exactly the one that is dead when it is needed).
//   2. traffic : the same refusals seen by real requests in the last window
//                (inference_requests.trail) page the same key, so an empty
//                balance pages within one tick of the first refused request.
//   3. impact  : requests that no vendor served in the window page
//                `inference_unserved:<model>`; a model left with fewer than
//                MIN_VENDORS_PER_MODEL usable vendors warns
//                `inference_redundancy_lost`.
//
// Imports nothing that opens a database pool: alert-cron hands in its own
// connection. Probes never log a key; a failure names the vendor, status and
// the start of the vendor's message only.
import type postgres from 'postgres';
import { AUDIO_MODELS, INFERENCE_MODELS, MIN_VENDORS_PER_MODEL, upstreamAccess, upstreamAuth, vendorSteps, type UpstreamName } from './inferenceModels';

type Severity = 'critical' | 'warning';
interface VendorAlert { key: string; severity: Severity; message: string; count: number }

/** ok: the vendor served the probe. refused: it rejected Platinum's key, balance or model. down: no usable answer (transient or not). */
type VendorVerdict = 'ok' | 'refused' | 'down' | 'unconfigured';
export interface VendorProbe { upstream: UpstreamName; verdict: VendorVerdict; status?: number; detail: string; ms: number }

/** Refusals a vendor gives for Platinum's own account: key, balance, permission. */
const REFUSED_STATUSES = [401, 402, 403] as const;

/** Every vendor some model or audio model routes to, with the ids behind it, in routing order. */
export function vendorsInUse(): Map<UpstreamName, string[]> {
  const out = new Map<UpstreamName, string[]>();
  const add = (u: UpstreamName, id: string) => {
    const ids = out.get(u) ?? [];
    if (!ids.includes(id)) ids.push(id);
    out.set(u, ids);
  };
  for (const m of INFERENCE_MODELS) for (const s of m.chain) if (s.upstream !== 'self') add(s.upstream, m.id);
  for (const m of AUDIO_MODELS) { add(m.upstream, m.id); add(m.fallback.upstream, m.id); }
  return out;
}

/** The vendor-side model Platinum sends a vendor first (the probe asks for it, so a model the vendor retired shows too). */
export function probeModel(upstream: UpstreamName): string | undefined {
  for (const m of INFERENCE_MODELS) {
    for (const s of m.chain) {
      if (s.upstream !== upstream) continue;
      if (s.upstream === 'zen') return s.model ?? m.id;
      if ('model' in s) return s.model;
    }
  }
  return undefined;
}

/** The probe request for a vendor with a key, or null when there is no cheap authenticated request for it. */
export function probeRequest(upstream: UpstreamName, access: { url: string; key: string }): { url: string; init: RequestInit } | null {
  const auth = { authorization: upstreamAuth(upstream, access.key) };
  if (upstream === 'inworld') return { url: `${access.url}/tts/v1/voices`, init: { headers: auth } };
  if (upstream === 'openrouter') return { url: `${access.url}/key`, init: { headers: auth } };
  const model = probeModel(upstream);
  if (!model) return { url: `${access.url}/models`, init: { headers: auth } };
  return {
    url: `${access.url}/chat/completions`,
    init: {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json',
        ...(upstream === 'zen' ? { 'x-opencode-session': 'platinum-vendor-probe', 'user-agent': 'Platinum (https://platinum.dev)' } : {}) },
      body: JSON.stringify({ model, max_tokens: 4, messages: [{ role: 'user', content: 'Reply with OK.' }] }),
    },
  };
}

/**
 * The verdict on a vendor's answer to its probe. Google answers an invalid key
 * with 400 API_KEY_INVALID; any other 400 is a probe the vendor disliked, not
 * a refusal. 404: the model Platinum routes there no longer exists.
 */
export function verdictOf(upstream: UpstreamName, status: number, body: string): VendorVerdict {
  if (status >= 200 && status < 300) return 'ok';
  if ((REFUSED_STATUSES as readonly number[]).includes(status) || status === 404) return 'refused';
  if (upstream === 'google' && status === 400 && /API_KEY_INVALID|API key not valid|API key expired/i.test(body)) return 'refused';
  return 'down';
}

const PROBE_TIMEOUT_MS = 15_000;

/** Probe every vendor in use, in parallel. Never throws. */
export async function probeVendors(
  fetchFn: typeof fetch = fetch,
  access: (u: UpstreamName) => { url: string; key: string } | null = upstreamAccess,
): Promise<VendorProbe[]> {
  return Promise.all([...vendorsInUse().keys()].map(async (upstream): Promise<VendorProbe> => {
    const a = access(upstream);
    if (!a) return { upstream, verdict: 'unconfigured', detail: 'no key configured', ms: 0 };
    const req = probeRequest(upstream, a);
    if (!req) return { upstream, verdict: 'ok', detail: 'no probe', ms: 0 };
    const t = Date.now();
    try {
      const res = await fetchFn(req.url, { ...req.init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      const body = await res.text().catch(() => '');
      const verdict = verdictOf(upstream, res.status, body);
      return { upstream, verdict, status: res.status, ms: Date.now() - t,
        detail: verdict === 'ok' ? 'ok' : vendorMessage(body) };
    } catch (e) {
      return { upstream, verdict: 'down', ms: Date.now() - t, detail: `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? e}`.slice(0, 160) };
    }
  }));
}

/** The vendor's own words, short, with anything that looks like a credential removed. */
export function vendorMessage(body: string): string {
  let text = body;
  try {
    const j = JSON.parse(body);
    const e = Array.isArray(j) ? j[0]?.error : j?.error;
    text = typeof e === 'string' ? e : e?.message ?? body;
  } catch { /* not JSON: the raw start */ }
  return String(text).replace(/\s+/g, ' ').replace(/\b(sk|gsk|AIza)[\w-]{8,}/g, '[key]').slice(0, 160);
}

interface TrafficRefusal { upstream: string; status: number; n: number }
interface Unserved { model: string; n: number; errorClass: string | null }

/** Refusals real requests met in the last `windowMin` minutes, per vendor and status (inference_requests.trail). */
async function readTrafficRefusals(sql: postgres.Sql, windowMin: number): Promise<TrafficRefusal[]> {
  const rows = await sql`
    SELECT a->>'upstream' AS upstream, (a->>'status')::int AS status, count(*)::int AS n
      FROM inference_requests r, jsonb_array_elements(r.trail) a
     WHERE r.ts > now() - make_interval(mins => ${windowMin})
       AND a->>'outcome' = 'status'
       AND (a->>'status')::int IN (401, 402, 403)
     GROUP BY 1, 2`;
  return rows.map((r: any) => ({ upstream: String(r.upstream), status: Number(r.status), n: Number(r.n) }));
}

/** Requests in the last `windowMin` minutes that no vendor served, per model, with the most common error class. */
async function readUnserved(sql: postgres.Sql, windowMin: number): Promise<Unserved[]> {
  const rows = await sql`
    SELECT model, count(*)::int AS n, mode() WITHIN GROUP (ORDER BY error_class) AS error_class
      FROM inference_requests
     WHERE ts > now() - make_interval(mins => ${windowMin})
       AND status IN ('failed', 'unavailable')
     GROUP BY model`;
  return rows.map((r: any) => ({ model: String(r.model), n: Number(r.n), errorClass: r.error_class ?? null }));
}

const STATUS_MEANING: Record<number, string> = {
  400: 'rejected the key', 401: 'rejected the key', 402: 'is out of balance', 403: 'refused the account', 404: 'no longer serves the model',
};
const VENDOR_FIX: Partial<Record<UpstreamName, string>> = {
  zen: 'top up OpenCode Zen or rotate PT_INFERENCE_ZEN_API_KEY',
  morph: 'top up Morph or rotate PT_INFERENCE_MORPH_API_KEY',
  google: 'check the Google AI Studio project and PT_INFERENCE_GOOGLE_API_KEY',
  bedrock: 'check the Bedrock API key (IAM user platinum-inference-<lane>) and PT_INFERENCE_BEDROCK_API_KEY',
  inworld: 'check the Inworld workspace and PT_INFERENCE_INWORLD_API_KEY',
  openrouter: 'renew the OpenRouter account or remove PT_INFERENCE_OPENROUTER_API_KEY',
  groq: 'remove PT_INFERENCE_GROQ_API_KEY (Groq is not a vendor)',
};

interface InferenceAlertConfig { unservedMin: number; windowMin: number }

/**
 * The alerts from one tick's probes, refusals and unserved requests. Messages
 * carry no counts (Better Stack groups an issue by its message); the count
 * carries them, so the re-notify gate re-pages when a key gets worse.
 */
export function inferenceVendorAlerts(probes: VendorProbe[], refusals: TrafficRefusal[], unserved: Unserved[],
  cfg: InferenceAlertConfig): VendorAlert[] {
  const alerts: VendorAlert[] = [];
  const inUse = vendorsInUse();
  const refusedBy = new Map<string, { statuses: Set<number>; requests: number; probe?: VendorProbe }>();
  for (const p of probes) {
    if (p.verdict !== 'refused') continue;
    refusedBy.set(p.upstream, { statuses: new Set(p.status ? [p.status] : []), requests: 0, probe: p });
  }
  for (const r of refusals) {
    const e = refusedBy.get(r.upstream) ?? { statuses: new Set<number>(), requests: 0 };
    e.statuses.add(r.status);
    e.requests += r.n;
    refusedBy.set(r.upstream, e);
  }
  for (const [upstream, e] of [...refusedBy].sort(([a], [b]) => a.localeCompare(b))) {
    const statuses = [...e.statuses].sort((a, b) => a - b);
    const meaning = statuses.map((s) => STATUS_MEANING[s] ?? `answered ${s}`).filter((v, i, a) => a.indexOf(v) === i).join(' and ');
    const models = inUse.get(upstream as UpstreamName) ?? [];
    const seen = [e.probe ? 'the probe' : '', e.requests ? 'live requests' : ''].filter(Boolean).join(' and ');
    alerts.push({
      key: `inference_vendor_refused:${upstream}`,
      severity: 'critical',
      count: Math.max(1, e.requests),
      message: `inference vendor ${upstream} ${meaning || 'refused Platinum'} (HTTP ${statuses.join('/') || '?'}, seen by ${seen}). `
        + `Its models fail over to their next vendor: ${models.join(', ') || 'none'}. `
        + `${VENDOR_FIX[upstream as UpstreamName] ?? `check PT_INFERENCE_${upstream.toUpperCase()}_API_KEY`} `
        + `(docs/internal/inference-router.md, "A vendor refuses Platinum").`,
    });
  }
  for (const u of [...unserved].sort((a, b) => a.model.localeCompare(b.model))) {
    if (u.n < cfg.unservedMin) continue;
    alerts.push({
      key: `inference_unserved:${u.model}`,
      severity: 'critical',
      count: u.n,
      message: `inference model ${u.model}: requests in the last ${cfg.windowMin} min got an error because no vendor served them `
        + `(most common class: ${u.errorClass ?? 'unknown'}). Customers see 5xx. Check inference_vendor_refused and /admin → Inference.`,
    });
  }
  const unusable = new Set(probes.filter((p) => p.verdict === 'refused' || p.verdict === 'unconfigured').map((p) => p.upstream as string));
  for (const upstream of refusedBy.keys()) unusable.add(upstream);
  const thin: string[] = [];
  for (const m of [...INFERENCE_MODELS.map((x) => ({ id: x.id, vendors: [...new Set(vendorSteps(x, '').flatMap((s) => (s.upstream === 'self' ? [] : [s.upstream])))], min: x.singleVendor ? 1 : MIN_VENDORS_PER_MODEL })),
    ...AUDIO_MODELS.map((x) => ({ id: x.id, vendors: [x.upstream, x.fallback.upstream], min: MIN_VENDORS_PER_MODEL }))]) {
    const usable = m.vendors.filter((v) => !unusable.has(v));
    if (usable.length < m.min) thin.push(`${m.id} (${usable.join('+') || 'no vendor'})`);
  }
  if (thin.length) {
    alerts.push({
      key: 'inference_redundancy_lost',
      severity: 'warning',
      count: thin.length,
      message: `inference models with fewer than ${MIN_VENDORS_PER_MODEL} usable vendors: ${thin.join(', ')}. `
        + `One more vendor failure takes them down. Restore the refused or unconfigured vendor.`,
    });
  }
  return alerts;
}

/**
 * One tick of the inference checks. Each part fails on its own: a probe that
 * cannot run, or a query that rejects, drops only its part and says so in the
 * log; the checks that could run still alert.
 */
export async function inferenceVendorCheck(sql: postgres.Sql, cfg: InferenceAlertConfig,
  probe: () => Promise<VendorProbe[]> = () => probeVendors()): Promise<VendorAlert[]> {
  const [probes, refusals, unserved] = await Promise.all([
    probe().catch((e) => { console.error('[alert-cron] inference probes failed:', (e as Error)?.message ?? e); return [] as VendorProbe[]; }),
    readTrafficRefusals(sql, cfg.windowMin).catch((e) => { console.error('[alert-cron] inference refusals unreadable:', (e as Error)?.message ?? e); return [] as TrafficRefusal[]; }),
    readUnserved(sql, cfg.windowMin).catch((e) => { console.error('[alert-cron] inference unserved unreadable:', (e as Error)?.message ?? e); return [] as Unserved[]; }),
  ]);
  console.log(`[alert-cron] inference vendors: ${probes.map((p) => `${p.upstream}=${p.verdict}${p.status ? `(${p.status})` : ''}`).join(' ') || 'not probed'}`);
  return inferenceVendorAlerts(probes, refusals, unserved, cfg);
}
