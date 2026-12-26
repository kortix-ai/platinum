// AUTO-RESUME ON INBOUND HTTP — E2B parity. A sandbox with an exposed port
// that is stopped or archived gets a /resume against the control plane, then a
// state poll until it is running, and the request carries on. Everything the
// edge needs from the outside world is injected, so the two failure modes that
// bit dev on 2026-09-05 are CLAIMS (autoResume.test.ts), not comments:
//   • a resume the control plane REFUSED (402/403/404/429, 409 sandbox_deleting) must not spend the
//     whole poll budget — ~60 GETs — on a box that will not come up;
//   • a poll the control plane refuses must be SAID once per status change, not
//     swallowed: a 403 (host key outside its allowlist) polled for 30 s and
//     then served a 404 that looked like a slow VM.
export type ResumeRoute = {
  fullId: string;
  internalIp: string | null;
  hostId?: string | null;
  ports: number[];
  orgId: string;
  state: string;
  deleted: boolean;
  exposures: Record<string, { public: boolean; has_token: boolean }>;
  /** The owner's auto_resume setting. Absent = allowed (older control planes). */
  autoResume?: boolean;
};

export type AutoResumeDeps = {
  cpBase: string;
  cpToken: string;
  resumeMs: number;                       // total wait for state=running
  pollMs?: number;                        // between state polls (500 ms)
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  onRunning?: (shortId: string) => void;  // the caller drops its route cache
};

/**
 * AUTO_RESUME_MS from the environment. `parseInt` of a typo ("30s", "") is
 * NaN, and `now() < now() + NaN` is false — the wake would fire the resume and
 * then give up without a single poll, on every host with the typo, silently.
 * Anything that is not a positive number means the default.
 */
export const DEFAULT_RESUME_MS = 30_000;
export function parseResumeMs(raw: string | undefined): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_RESUME_MS;
}

/** The refusal statuses that end a wake at once. */
// 429 = the org's pool is full (pool_exceeded, apps/api/src/orgPool.ts): the
// box will not come up until the org frees compute, so polling only waits.
export const REFUSED = [402, 403, 404, 429] as const;
/** 409 codes that end a wake at once too. Any other 409 (in_progress) is a start in flight: polled.
 *  sandbox_deleting: the browsers expiry sweep is deleting the box (apps/api/src/browsers/lifetimeKey.ts). */
export const REFUSED_409_CODES = ['sandbox_deleting'] as const;
/** After a REFUSED /resume, requests for that sandbox fail fast this long without asking again. */
export const REFUSED_COOLDOWN_MS = 10_000;
const REFUSED_MEMO_MAX = 10_000;

// The control plane's sandbox states, as a wake reads them (OpenAPI
// SandboxState.state):
//   asleep          stopped, archived          -> POST /resume, then poll
//   coming up       pending, provisioning, starting, resuming, restoring,
//                   unarchiving, migrating      -> a start is in flight: join it (poll, no POST)
//   falling asleep  stopping, archiving         -> poll until it settles asleep, then resume
//   dead            failed-*, lost, deleted     -> never polled: no wait brings it up
// Any other (future) state is returned as it is.
const ASLEEP = ['stopped', 'archived'];
const COMING_UP = ['pending', 'provisioning', 'starting', 'resuming', 'restoring', 'unarchiving', 'migrating'];
const FALLING_ASLEEP = ['stopping', 'archiving'];
export const isDeadState = (state: string) => state.startsWith('failed') || state === 'lost' || state === 'deleted';
/** A known state in which the sandbox has no serving guest: asleep, coming up, falling asleep, or dead. */
export const isNotServingState = (state: string) =>
  ASLEEP.includes(state) || COMING_UP.includes(state) || FALLING_ASLEEP.includes(state) || isDeadState(state);

/**
 * How long a /resume is asked to hold its answer until the sandbox runs. The
 * control plane answers when the host reports it, so the wake is noticed then
 * and not at the next poll. It covers a resume from memory and most cold boots;
 * a wake that takes longer is polled for the rest of its time, as every wake was.
 */
export const RESUME_HOLD_MS = 10_000;
/** How many may be held at once: each is a request the control plane has open, and it has room for 1,000. Further wakes are polled. */
export const RESUME_HOLDS_MAX = 16;
/**
 * How long a /resume may take to answer, beyond what it is held: a control
 * plane or a connection that goes silent must not keep the visitor, nor one of
 * the places above. The wake is then polled for. A sandbox in the archive is not
 * held, and has more: its /resume restores the files first, for up to 45 s.
 */
const RESUME_GRACE_MS = 3_000, RESUME_ANSWER_MS = 10_000, RESUME_ARCHIVED_ANSWER_MS = 60_000;

/** The bound of one read of a sandbox: a request waits for it. */
export const CURRENT_ROUTE_TIMEOUT_MS = 5_000;

export function makeAutoResume(deps: AutoResumeDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = deps.log ?? ((l: string) => console.log(l));
  const pollMs = deps.pollMs ?? 500;
  const wakingNow = new Map<string, Promise<ResumeRoute | null>>();   // dedup concurrent wakeups
  const lastPollStatus = new Map<string, number>();                    // last non-OK CP status per wake
  // A refused wake was answered fast but not remembered: every request for a
  // stopped preview (anonymous, any rate) cost one POST /resume to the control
  // plane, which reads the sandbox, the org's credit and pool each time, and
  // two log lines here. The refusal now holds for REFUSED_COOLDOWN_MS.
  const refusedUntil = new Map<string, number>();
  let holds = 0;

  // Post-wake state poll. Sandbox hosts are firewalled away from Postgres (only
  // the CP can reach it), so polling MUST go through the CP API — a direct-DB
  // poll threw CONNECT_TIMEOUT on every host and silently killed auto-resume
  // fleet-wide (caught live 2026-06-10).
  async function routeViaCP(fullId: string, ask: { signal?: AbortSignal; refused?: (status: number) => void } = {}): Promise<ResumeRoute | null> {
    try {
      const r = await fetchImpl(`${deps.cpBase}/v1/sandboxes/${fullId}`, { headers: { 'Authorization': 'Bearer ' + deps.cpToken }, ...(ask.signal ? { signal: ask.signal } : {}) });
      if (!r.ok) {
        if (lastPollStatus.get(fullId) !== r.status) {
          lastPollStatus.set(fullId, r.status);
          log(`[auto-resume] ${fullId} state poll → ${r.status}`);
        }
        ask.refused?.(r.status);
        return null;
      }
      lastPollStatus.delete(fullId);
      const d: any = await r.json();
      const hostId = d.hostId ?? d.host_id;
      return {
        fullId: d.id,
        internalIp: d.internalIp ?? d.internal_ip ?? null,
        ...(hostId !== undefined ? { hostId } : {}),
        ports: d.exposedPorts ?? d.exposed_ports ?? [],
        orgId: d.orgId ?? d.org_id,
        state: d.state,
        deleted: !!(d.deletedAt ?? d.deleted_at),
        exposures: d.metadata?.exposures ?? {},
        autoResume: (d.autoResume ?? d.auto_resume) !== false,
      };
    } catch { return null; }
  }
  /**
   * The sandbox as the control plane sees it now, for a request whose guest has
   * not answered (staleRoute.ts). `gone` is a 404: deleted, or, for a host key,
   * no longer placed on this host. null: no answer, or any other refusal.
   */
  async function currentRoute(fullId: string): Promise<ResumeRoute | 'gone' | null> {
    let refused = 0;
    const r = await routeViaCP(fullId, { signal: AbortSignal.timeout(CURRENT_ROUTE_TIMEOUT_MS), refused: (status) => { refused = status; } });
    return r ?? (refused === 404 ? 'gone' : null);
  }

  async function wakeIfNeeded(shortId: string, route: ResumeRoute): Promise<ResumeRoute | null> {
    if (route.state === 'running' && route.internalIp) return route;
    const known = [...ASLEEP, ...COMING_UP, ...FALLING_ASLEEP];
    if (route.deleted || isDeadState(route.state) || !known.includes(route.state)) return route;
    // The owner turned auto-resume off: only their own /start brings it back.
    // previewGate.ts refuses before calling here; this keeps any other caller
    // from waking it either. The control plane's /resume refuses it as well.
    if (route.autoResume === false) return route;
    if (wakingNow.has(shortId)) return wakingNow.get(shortId)!;
    const held = refusedUntil.get(shortId);
    if (held !== undefined) {
      if (now() < held) return null;
      refusedUntil.delete(shortId);
    }
    const p = (async () => {
      const t0 = now();
      let resumed = false;
      let heldMs = 0; // of resumeMs, how much the /resume itself waited
      /** POST /resume once, held while it can be; false when the control plane refused it for good. */
      const resume = async (state: string, leftMs: number): Promise<boolean> => {
        resumed = true;
        const hold = state !== 'archived' && holds < RESUME_HOLDS_MAX ? Math.min(RESUME_HOLD_MS, leftMs) : 0;
        const at = now();
        if (hold > 0) holds++;
        try {
          const r = await fetchImpl(`${deps.cpBase}/v1/sandboxes/${route.fullId}/resume${hold > 0 ? `?wait_for_state=running&wait_timeout_ms=${hold}` : ''}`, {
            method: 'POST', headers: { 'Authorization': 'Bearer ' + deps.cpToken, 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(hold > 0 ? hold + RESUME_GRACE_MS : state === 'archived' ? RESUME_ARCHIVED_ANSWER_MS : RESUME_ANSWER_MS),
          });
          log(`[auto-resume] ${route.fullId} state=${state} resume → ${r.status}`);
          const code = r.status === 409 ? String(((await r.json().catch(() => null)) as { code?: unknown } | null)?.code ?? '') : '';
          // Definitive refusal — 402 = out of credits (the box will NOT come up
          // until they top up), 403/404 = not this edge's to wake, 429 = the
          // org's pool is full. Fail fast; a
          // repeat hit fails fast again until /resume starts succeeding.
          if ((REFUSED as readonly number[]).includes(r.status) || (REFUSED_409_CODES as readonly string[]).includes(code)) {
            log(`[auto-resume] ${route.fullId} refused (${r.status}${code ? ` ${code}` : ''}) — skipping wake poll for ${REFUSED_COOLDOWN_MS / 1000}s`);
            if (refusedUntil.size >= REFUSED_MEMO_MAX) refusedUntil.clear();
            refusedUntil.set(shortId, now() + REFUSED_COOLDOWN_MS);
            return false;
          }
        } catch (e: any) {
          log(`[auto-resume] ${route.fullId} resume POST failed: ${e?.message ?? e}`);
        } finally {
          if (hold > 0) { holds--; heldMs = Math.min(hold, now() - at); }
        }
        return true;
      };
      if (ASLEEP.includes(route.state) && !(await resume(route.state, deps.resumeMs))) return null;
      // At least one look: the VM can have come up at the very end of the hold.
      const deadline = now() + Math.max(deps.resumeMs - heldMs, pollMs);
      while (now() < deadline) {
        const r = await routeViaCP(route.fullId, { signal: AbortSignal.timeout(CURRENT_ROUTE_TIMEOUT_MS) });
        if (r && r.state === 'running' && r.internalIp) {
          log(`[auto-resume] ${route.fullId} running after ${now() - t0}ms`);
          deps.onRunning?.(shortId);
          return r;
        }
        if (r && r.deleted) return r;
        // A start that failed, a lost host: no wait brings it up.
        if (r && isDeadState(r.state)) {
          log(`[auto-resume] ${route.fullId} is ${r.state} — not waiting`);
          return r;
        }
        // A stop or archive that settled: now it can be resumed.
        if (r && !resumed && ASLEEP.includes(r.state) && r.autoResume !== false) {
          if (!(await resume(r.state, deadline - now()))) return null;
          continue;
        }
        await sleep(pollMs);
      }
      log(`[auto-resume] ${route.fullId} did not reach running within ${deps.resumeMs}ms`);
      return null;
    })().finally(() => wakingNow.delete(shortId));
    wakingNow.set(shortId, p);
    return p;
  }

  return { wakeIfNeeded, routeViaCP, currentRoute };
}
