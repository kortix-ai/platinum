// The browser API never answers 502 or 504: the edge in front of the API (Cloudflare) swaps those
// bodies for its own HTML page, so a client read "error code: 502" instead of the code and the reason
// (Dev 2026-12-03 and 2026-12-06). A refusal raised as either (an upstream failed: the proxy's exit,
// the guest, the sandbox layer) is answered 500 with its code (service.ts BrowserError).
//
// The SDKs retried a 502/504, and only on an idempotent request (sdk-ts retry.ts, sdk-py _retry.py),
// and they read the server's Should-Retry before the status: an idempotent request keeps that retry
// through Should-Retry: true, and a POST is still not retried. Published SDKs included.

/** Whether a refusal raised with `status` is an upstream failure the edge would swallow. */
export const isUpstream = (status: number): boolean => status === 502 || status === 504;

const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'DELETE']);

/** Keeps the SDKs' retry of a 502/504 on an idempotent request answered 500 instead. */
export function upstreamRetryHint(c: { req: { method: string }; header: (k: string, v: string) => void }, e: { upstream?: boolean }): void {
  if (e.upstream && IDEMPOTENT.has(c.req.method.toUpperCase())) c.header('Should-Retry', 'true');
}
