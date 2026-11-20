// A ROUTE THAT WENT STALE WHILE THE EDGE WAITED ON ITS GUEST.
//
// Prod 2026-11-16, docs verification: a sandbox with `auto_resume: false` and a
// server behind a preview URL, stopped. The first preview request after the
// stop hung ~36 s and answered `502 upstream-closed-before-headers`; every
// later one answered `404 auto-resume-disabled` at once. The first one carried
// a route that still said `running` (the control plane's 1 s route cache), so
// the gate (previewGate.ts) forwarded it to the guest the stop was freezing. A
// guest forward has no dial or first-byte deadline (rawHttpForward.ts, on
// purpose: a slow guest is not a dead one), a frozen or killed VM never resets
// the connection, and the request waited for the edge's own idle timeout
// (EDGE_IDLE_TIMEOUT_S: 35 s with AUTO_RESUME_MS at 30 s, which Bun fires on
// its 4 s tick, at 36 s) to close the control plane's socket. The control
// plane reports that as `upstream-closed-before-headers`.
//
// So a guest that has not answered is a question for the control plane, not a
// deadline: is the sandbox still running at the address the edge dialled?
//   - yes, or no answer: keep waiting, exactly as before, and ask again later
//     (after `firstMs`, then at doubling intervals, `checks` times in all);
//   - no (stopping, stopped, archived, failed, deleted, or running at another
//     address): drop the dial and judge the request again with the sandbox as
//     it is now (server.ts): `404 auto-resume-disabled`, or the wake.
// A dial that fails at connect level (refused, unreachable, closed or reset
// before a response head) asks at once: a stopping guest's kernel can refuse
// before it freezes.
import { EDGE_VERDICT_HEADER } from './verdict';
import { isNotServingState } from './autoResume';

/** The part of a route that says whether its guest is there, and where. */
export type GuestRoute = { state: string; internalIp: string | null; deleted: boolean };
/** The sandbox now: its route, `gone` (the control plane answered 404), or null (no answer). */
export type FreshRoute<R extends GuestRoute> = R | 'gone' | null;

export const RECHECK_FIRST_MS_DEFAULT = 1_000;
/** Asks at 1, 3, 7 and 15 s of silence; the edge's idle timeout ends the request at 36 s. */
export const RECHECK_COUNT_DEFAULT = 4;
/** Waits on one sandbox share an answer this long: a burst costs one read. */
export const RECHECK_SHARE_MS_DEFAULT = 500;

/** Pre-header verdicts of rawHttpForward.ts that say the guest is not there, or went away. */
export const GUEST_GONE_VERDICTS: ReadonlySet<string> = new Set(['upstream-unreachable', 'upstream-closed-before-headers', 'upstream-error']);
export function isGuestGoneVerdict(resp: Response): boolean {
  return resp.status === 502 && GUEST_GONE_VERDICTS.has(resp.headers.get(EDGE_VERDICT_HEADER) ?? '');
}

/**
 * Has the guest at `dialledIp` stopped being this sandbox's? Only on a clear
 * answer: no answer, a state this edge does not know, or `running` with no
 * address keeps the dial, as before this check existed.
 */
export function isStale<R extends GuestRoute>(dialledIp: string, fresh: FreshRoute<R>): fresh is R | 'gone' {
  if (fresh === null) return false;
  if (fresh === 'gone' || fresh.deleted) return true;
  if (fresh.state === 'running') return !!fresh.internalIp && fresh.internalIp !== dialledIp;
  return isNotServingState(fresh.state);
}

export type DialOutcome<T, R> =
  | { kind: 'answered'; value: T }
  | { kind: 'stale'; fresh: R | 'gone' };

export type DialUnlessStaleOpts<T, R extends GuestRoute> = {
  /** Dial the guest. Settles when the guest answers or the dial fails; aborting `signal` tears it down. */
  dial: (signal: AbortSignal) => Promise<T>;
  /** The address dialled. */
  dialledIp: string;
  /** The sandbox now (makeSharedRecheck). */
  recheck: () => Promise<FreshRoute<R>>;
  /** The client's signal: aborts the dial as before. */
  signal?: AbortSignal;
  /** A settled dial that failed at connect level. A rejected dial is one too. */
  guestGone?: (value: T) => boolean;
  firstMs?: number;
  checks?: number;
};

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Run `dial`, and while it has not settled ask whether its guest is still the
 * sandbox's. The answer of a dial that settles is returned unchanged, except a
 * connect-level failure on a route the control plane no longer serves there.
 * A rejected dial rethrows unless its route is stale.
 */
export async function dialUnlessStale<T, R extends GuestRoute>(o: DialUnlessStaleOpts<T, R>): Promise<DialOutcome<T, R>> {
  const ctrl = new AbortController();
  // The client's abort reaches the dial for as long as it runs, the response
  // body included, exactly as when the dial held the client's signal itself.
  if (o.signal?.aborted) ctrl.abort();
  else o.signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
  const dialled: Promise<Settled<T>> = o.dial(ctrl.signal).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
  const ask = () => o.recheck().catch(() => null);

  const settle = async (s: Settled<T>, asked?: Promise<FreshRoute<R>>): Promise<DialOutcome<T, R>> => {
    const failedAtConnect = !s.ok || (o.guestGone?.(s.value) ?? false);
    if (failedAtConnect && !ctrl.signal.aborted) {
      const fresh = await (asked ?? ask());
      if (isStale(o.dialledIp, fresh)) return { kind: 'stale', fresh };
    }
    if (s.ok) return { kind: 'answered', value: s.value };
    throw s.error;
  };

  let wait = o.firstMs ?? RECHECK_FIRST_MS_DEFAULT;
  let left = o.checks ?? RECHECK_COUNT_DEFAULT;
  while (left-- > 0 && wait > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = new Promise<'tick'>((resolve) => { timer = setTimeout(() => resolve('tick'), wait); });
    const first = await Promise.race([dialled, tick]);
    clearTimeout(timer);
    if (first !== 'tick') return settle(first);
    if (ctrl.signal.aborted) break; // the client left: the dial settles on its own
    const asked = ask();
    const next = await Promise.race([dialled, asked.then((fresh) => ({ fresh }))]);
    // The guest answered while the control plane was asked: that answer stands.
    if (!('fresh' in next)) return settle(next, asked);
    if (isStale(o.dialledIp, next.fresh)) {
      ctrl.abort(); // rawHttpForward.ts / wsProxy.ts drop the guest socket on abort
      return { kind: 'stale', fresh: next.fresh };
    }
    wait *= 2;
  }
  return settle(await dialled);
}

/**
 * One control-plane read per sandbox at a time, its answer shared for
 * `shareMs`: a hundred waits on one silent guest cost one read, not a hundred.
 */
export function makeSharedRecheck<R extends GuestRoute>(
  read: (fullId: string) => Promise<FreshRoute<R>>,
  opts: { shareMs?: number; now?: () => number; max?: number } = {},
): (fullId: string) => Promise<FreshRoute<R>> {
  const shareMs = opts.shareMs ?? RECHECK_SHARE_MS_DEFAULT;
  const now = opts.now ?? (() => Date.now());
  const max = opts.max ?? 10_000;
  const inFlight = new Map<string, Promise<FreshRoute<R>>>();
  const answers = new Map<string, { at: number; fresh: FreshRoute<R> }>();
  return (fullId) => {
    const held = answers.get(fullId);
    if (held && now() - held.at < shareMs) return Promise.resolve(held.fresh);
    const running = inFlight.get(fullId);
    if (running) return running;
    const p = read(fullId).catch(() => null).then((fresh) => {
      if (answers.size >= max) answers.clear();
      answers.set(fullId, { at: now(), fresh });
      return fresh;
    }).finally(() => inFlight.delete(fullId));
    inFlight.set(fullId, p);
    return p;
  };
}
