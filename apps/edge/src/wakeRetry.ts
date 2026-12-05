// A REQUEST THAT WOKE A SANDBOX ARRIVES BEFORE THE GUEST LISTENS.
//
// A cell's stop → resume is a cold boot (measured 2026-09-05 on dev): the
// control plane says `running` when the VM process is up, and the guest starts
// answering on its port 1.4–1.8 s later. The edge forwards once. Today that
// works only because the kernel retransmits the SYN after 1 s while the guest
// finishes booting — a guest slower than ~3 s to listen, or one that answers the
// SYN with a reset because celld is not yet bound, turns the wake into a 502.
//
// So, for the request that woke the sandbox and only for it: a connect-level
// failure is retried every stepMs until untilMs after the wake. Only GET and
// HEAD — they carry no body to replay, and a connect failure means the request
// never reached the guest, so nothing is duplicated. Everything else, and every
// request to an already-running sandbox, keeps the single forward.
import { EDGE_VERDICT_HEADER } from './verdict';

/** Verdicts that mean "the request never reached the guest" — safe to try again. */
export const WAKE_RETRY_VERDICTS: ReadonlySet<string> = new Set(['upstream-unreachable', 'upstream-closed-before-headers']);
export const DEFAULT_WAKE_RETRY_MS = 5_000;
export const DEFAULT_WAKE_RETRY_STEP_MS = 250;

export type WakeRetryOpts = {
  justWoke: boolean;
  method: string;
  untilMs?: number;
  stepMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

export function isWakeRetryable(resp: Response): boolean {
  return resp.status === 502 && WAKE_RETRY_VERDICTS.has(resp.headers.get(EDGE_VERDICT_HEADER) ?? '');
}

export async function forwardWithWakeRetry(forward: () => Promise<Response>, opts: WakeRetryOpts): Promise<Response> {
  const retryable = opts.justWoke && (opts.method === 'GET' || opts.method === 'HEAD');
  if (!retryable) return forward();
  const now = opts.now ?? (() => performance.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const untilMs = opts.untilMs ?? DEFAULT_WAKE_RETRY_MS;
  const stepMs = opts.stepMs ?? DEFAULT_WAKE_RETRY_STEP_MS;
  const t0 = now();
  let attempt = 0;
  for (;;) {
    attempt++;
    const resp = await forward();
    if (!isWakeRetryable(resp)) return resp;
    const elapsed = now() - t0;
    if (elapsed + stepMs >= untilMs) {
      opts.log?.(`[edge] wake retry gave up after ${attempt} attempt(s), ${Math.round(elapsed)}ms — ${resp.headers.get(EDGE_VERDICT_HEADER)}`);
      return resp;
    }
    if (attempt === 1) opts.log?.(`[edge] guest not listening yet after wake (${resp.headers.get(EDGE_VERDICT_HEADER)}) — retrying every ${stepMs}ms for up to ${untilMs}ms`);
    await sleep(stepMs);
  }
}

// THE SAME, FOR A WEBSOCKET UPGRADE. A browser's CDP connection is a WebSocket,
// and connecting to a paused browser is how it is woken (docs/browsers.md): the
// upgrade that woke it arrives while the guest's CDP proxy is still starting
// (a browser's resume is a cold boot), its connect is refused, and the client
// got a 502 instead of a socket (Dev 2026-12-03: the first connect after every
// pause failed, the next one 3 s later worked). The raw TCP tunnel retried a
// refused dial for 15 s and a GET for 5 s; the WebSocket path dialled once.
//
// Retried: a failure before the guest answered the handshake (the connect
// refused or reset, the socket closed before a complete status line), for the
// upgrade that woke the sandbox. As on the GET path, that can include a guest
// that read the request and closed: an upgrade is a GET with no body, so a
// retry duplicates nothing. A guest that answered (any status) is an answer,
// and a client that went away ends it.
export const DEFAULT_WS_WAKE_RETRY_MS = 15_000;

/** A guest WebSocket dial that failed before the guest answered (guestWebSocket.ts errors). */
export function isWsConnectFailure(e: unknown): boolean {
  if (!(e instanceof Error) || (e as { status?: unknown }).status !== undefined) return false;
  return /^guest WebSocket (connect to .* failed|closed before acceptance|error)/.test(e.message);
}

export async function dialWithWakeRetry<T>(dial: () => Promise<T>, opts: {
  justWoke: boolean;
  signal?: AbortSignal;
  untilMs?: number;
  stepMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}): Promise<T> {
  if (!opts.justWoke) return dial();
  const now = opts.now ?? (() => performance.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const untilMs = opts.untilMs ?? DEFAULT_WS_WAKE_RETRY_MS;
  const stepMs = opts.stepMs ?? DEFAULT_WAKE_RETRY_STEP_MS;
  const t0 = now();
  for (let attempt = 1; ; attempt++) {
    try {
      return await dial();
    } catch (e) {
      const elapsed = now() - t0;
      if (!isWsConnectFailure(e) || opts.signal?.aborted || elapsed + stepMs >= untilMs) {
        if (attempt > 1) opts.log?.(`[edge-ws] wake retry gave up after ${attempt} attempt(s), ${Math.round(elapsed)}ms: ${(e as Error)?.message ?? e}`);
        throw e;
      }
      if (attempt === 1) opts.log?.(`[edge-ws] guest not listening yet after wake (${(e as Error).message}); retrying every ${stepMs}ms for up to ${untilMs}ms`);
      await sleep(stepMs);
    }
  }
}
