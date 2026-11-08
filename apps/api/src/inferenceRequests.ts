// One row per named-model inference request (db/schema.ts inferenceRequests):
// the internal record behind the /admin inference panel and own-GPU capacity
// planning. Written off the response path, retried like the meter, and never
// allowed to fail or slow the caller. No prompt or response content.
import { createHash } from 'node:crypto';
import { lt, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { inferenceRequests } from './db/schema';

export const INFERENCE_REQUEST_RETENTION_DAYS = 90;

// `hedge_lost`: an attempt the router aborted because another attempt of the
// same request ended it first (PT_INFERENCE_HEDGE_MS). Not a fault.
export type AttemptOutcome =
  | 'served' | 'status' | 'error_frame' | 'header_timeout' | 'unreachable' | 'bad_body' | 'full' | 'skipped_open'
  | 'hedge_lost';
/** `hedge`: the attempt started while another attempt of the request was in flight. */
export type Attempt = { upstream: string; outcome: AttemptOutcome; status?: number; ms: number; hedge?: boolean };
export type RequestStatus = 'served' | 'request_error' | 'failed' | 'aborted' | 'unavailable';

export type InferenceRequestRecord = {
  orgId: string; userId: string | null; apiKeyId: string | null; model: string; stream: boolean;
  status: RequestStatus; httpStatus: number; upstream: string | null; trail: Attempt[];
  ttftMs: number | null; totalMs: number | null;
  inputTokens: number; cachedInputTokens: number; outputTokens: number; estimated: boolean;
  chargeMicros: number; upstreamCostMicros: number; session: string; errorClass: string | null;
  /** Hot-path timings in ms from arrival, and the `hedged` flag (api/inference.ts Phases). */
  phases?: Record<string, number | boolean | undefined>;
};

export const sessionHash = (session: string) => createHash('sha256').update(session).digest('hex').slice(0, 16);

/** The class of a failure, from the last attempt (or the client). */
export function errorClassOf(trail: Attempt[], status: RequestStatus): string | null {
  if (status === 'served') return null;
  if (status === 'aborted') return 'client_abort';
  if (status === 'request_error') return 'request_error';
  if (status === 'unavailable') return 'no_upstream';
  const last = trail.at(-1);
  if (!last) return 'no_upstream';
  if (last.outcome === 'header_timeout') return 'timeout';
  if (last.outcome === 'unreachable') return 'unreachable';
  if (last.status === 429) return 'rate_limited';
  if (last.status === 401 || last.status === 403) return 'upstream_auth';
  if (last.status === 402) return 'upstream_balance';
  return 'upstream_error';
}

const ATTEMPTS = 3;
const BACKOFF_MS = [250, 1_000];
let writes = 0;

async function prune(): Promise<void> {
  // Bounded batch, so retention never turns into one long lock.
  await db.execute(sql`DELETE FROM inference_requests WHERE id IN (
    SELECT id FROM inference_requests
     WHERE ts < now() - make_interval(days => ${INFERENCE_REQUEST_RETENTION_DAYS}) LIMIT 5000)`);
}

/** Record one request, once. Fire and forget: errors are logged, never thrown. */
export function recordInferenceRequest(r: InferenceRequestRecord, ts = new Date()): void {
  const row = {
    id: `ir_${ulid()}`, ts, orgId: r.orgId, userId: r.userId, apiKeyId: r.apiKeyId, model: r.model, stream: r.stream,
    status: r.status, httpStatus: r.httpStatus, upstream: r.upstream, attempts: r.trail.filter((a) => a.outcome !== 'full' && a.outcome !== 'skipped_open').length,
    trail: r.trail, ttftMs: r.ttftMs, totalMs: r.totalMs,
    inputTokens: r.inputTokens, cachedInputTokens: r.cachedInputTokens, outputTokens: r.outputTokens, estimated: r.estimated,
    chargeMicros: r.chargeMicros, upstreamCostMicros: r.upstreamCostMicros,
    region: process.env.PT_REGION ?? null, sessionHash: sessionHash(r.session),
    errorClass: r.errorClass ?? errorClassOf(r.trail, r.status),
    phases: r.phases ?? null,
  };
  void (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        await db.insert(inferenceRequests).values(row).onConflictDoNothing();
        break;
      } catch (e) {
        if (attempt >= ATTEMPTS) {
          console.error(`[inference] request record lost org=${r.orgId} model=${r.model}: ${(e as Error)?.message ?? e}`);
          return;
        }
        await Bun.sleep(BACKOFF_MS[attempt - 1] ?? 1_000);
      }
    }
    if (++writes % 500 === 0) await prune().catch((e) => console.warn(`[inference] request prune failed: ${(e as Error)?.message ?? e}`));
  })();
}

/** Test seam: delete everything older than `before`. */
export async function __pruneInferenceRequestsForTest(before: Date): Promise<void> {
  await db.delete(inferenceRequests).where(lt(inferenceRequests.ts, before));
}
