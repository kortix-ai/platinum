// THE DIRECT LISTENER ASKS ITS CONTROL PLANE BEFORE IT SERVES (directRouting.ts).
//
// One POST /internal/hosts/self/direct-admit per (sandbox, port, token), with the host's own key:
// the CP answers the route (the only route a direct request is served with: never a hint from
// the request) or a refusal with its reason. Answers are kept for the TTL the CP names (its own
// route cache's, 1 s), refusals for at most REFUSAL_TTL_MS, so a page load of a few hundred
// requests on one token costs one round trip, and a revocation, rotate or grant change is seen
// within that TTL by a new request. Concurrent asks for one key share one call. At most
// maxInFlight different keys are asked at once; past that the request is refused 503 at once
// (no queue): a client holding many valid tokens cannot make this edge flood its CP.
//
// Only a token the edge has already checked (signed by this installation, unexpired, for this
// sandbox and port: server.ts) is ever asked about, so a junk token costs nothing.

import type { ResumeRoute } from './autoResume';

export type DirectRoute = ResumeRoute & { internalIp: string | null };

export type DirectAdmitAnswer =
  | { ok: true; route: DirectRoute; browser: boolean; cacheMs: number }
  | { ok: false; status: number; reason: string; cacheMs: number; retryAfterS?: number };

export type DirectAdmitAsk = { shortId: string; port: number; token: string; upgrade: boolean };

export const REFUSAL_TTL_MS = 1000;
export const ADMIT_TTL_MAX_MS = 5000;
export const ADMIT_TIMEOUT_MS = 5000;
export const ADMIT_CACHE_MAX = 10_000;

type Entry = { answer: DirectAdmitAnswer; until: number };

export function makeDirectAdmission(deps: {
  /** One call to the control plane. Throws (or rejects) when it did not answer. */
  ask: (a: DirectAdmitAsk, signal: AbortSignal) => Promise<DirectAdmitAnswer>;
  now?: () => number;
  maxInFlight?: number;
  /** Asks for one sandbox at once: one tenant's cheap tokens cannot take every slot. */
  maxInFlightPerSandbox?: number;
  timeoutMs?: number;
}) {
  const now = deps.now ?? (() => Date.now());
  const maxInFlight = deps.maxInFlight ?? 64;
  const maxPerSandbox = deps.maxInFlightPerSandbox ?? 8;
  const perSandbox = new Map<string, number>();
  const timeoutMs = deps.timeoutMs ?? ADMIT_TIMEOUT_MS;
  const cache = new Map<string, Entry>();
  const inFlight = new Map<string, Promise<DirectAdmitAnswer>>();
  const keyOf = (a: DirectAdmitAsk) => `${a.shortId}:${a.port}:${a.upgrade ? 'ws' : 'http'}:${a.token}`;

  function remember(key: string, answer: DirectAdmitAnswer): void {
    const ttl = answer.ok
      ? Math.max(0, Math.min(answer.cacheMs, ADMIT_TTL_MAX_MS))
      : Math.max(0, Math.min(answer.cacheMs, REFUSAL_TTL_MS));
    if (!ttl) return;
    if (cache.size >= ADMIT_CACHE_MAX) {
      const t = now();
      for (const [k, v] of cache) if (v.until <= t) cache.delete(k);
      if (cache.size >= ADMIT_CACHE_MAX) cache.clear();
    }
    cache.set(key, { answer, until: now() + ttl });
  }

  async function admit(a: DirectAdmitAsk): Promise<DirectAdmitAnswer> {
    const key = keyOf(a);
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.answer;
    if (hit) cache.delete(key);
    const running = inFlight.get(key);
    if (running) return running;
    const sbx = a.shortId.toLowerCase();
    if (inFlight.size >= maxInFlight || (perSandbox.get(sbx) ?? 0) >= maxPerSandbox) {
      return { ok: false, status: 503, reason: 'direct-admission-busy', cacheMs: 0, retryAfterS: 1 };
    }
    perSandbox.set(sbx, (perSandbox.get(sbx) ?? 0) + 1);
    const p = (async (): Promise<DirectAdmitAnswer> => {
      try {
        const answer = await deps.ask(a, AbortSignal.timeout(timeoutMs));
        remember(key, answer);
        return answer;
      } catch {
        // No answer is never an admission: the client retries, or takes its control-plane URL.
        return { ok: false, status: 503, reason: 'direct-admission-unavailable', cacheMs: 0, retryAfterS: 1 };
      } finally {
        inFlight.delete(key);
        const left = (perSandbox.get(sbx) ?? 1) - 1;
        if (left > 0) perSandbox.set(sbx, left); else perSandbox.delete(sbx);
      }
    })();
    inFlight.set(key, p);
    return p;
  }

  /** Forget every answer about one sandbox (a close from the control plane). */
  function forgetSandbox(shortId: string): void {
    const prefix = `${shortId.toLowerCase()}:`;
    for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k);
  }

  return { admit, forgetSandbox, cacheSize: () => cache.size, inFlight: () => inFlight.size };
}

/** Parse the control plane's answer; anything malformed is a refusal, never an admission. */
export function parseAdmitResponse(status: number, body: unknown): DirectAdmitAnswer {
  const b = (body ?? {}) as Record<string, any>;
  const cacheMs = Number.isFinite(b.cache_ms) ? Number(b.cache_ms) : 0;
  if (status === 200 && b.ok === true && b.route && typeof b.route === 'object') {
    const r = b.route;
    if (typeof r.id !== 'string' || typeof r.state !== 'string' || !Array.isArray(r.ports)) {
      return { ok: false, status: 502, reason: 'direct-admission-malformed', cacheMs: 0 };
    }
    return {
      ok: true, cacheMs, browser: b.browser === true,
      route: {
        fullId: r.id,
        internalIp: typeof r.internal_ip === 'string' ? r.internal_ip : null,
        ports: r.ports.filter((p: unknown) => Number.isSafeInteger(p)),
        orgId: typeof r.org_id === 'string' ? r.org_id : '',
        state: r.state,
        deleted: r.deleted === true,
        exposures: r.exposures && typeof r.exposures === 'object' ? r.exposures : {},
        autoResume: r.auto_resume !== false,
      },
    };
  }
  const reason = typeof b.reason === 'string' && /^[a-z0-9-]{1,64}$/.test(b.reason) ? b.reason : `direct-admission-${status}`;
  const httpStatus = [403, 404, 409, 429, 503].includes(status) ? status : 502;
  return { ok: false, status: httpStatus, reason, cacheMs, ...(status === 429 || status === 503 ? { retryAfterS: 1 } : {}) };
}
