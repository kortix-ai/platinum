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
