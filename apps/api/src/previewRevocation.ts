// Database-isolated host edges receive signed route hints from the CP. They
// cannot poll token_revocations, so the gateway enforces revocation before
// forwarding HTTP or a WebSocket upgrade. HMAC verification stays at the edge;
// this is an additional deny-list check, not a second verifier.
//
// Only a token this CP signed for this sandbox, still unexpired, is looked up.
// Anything else cannot be on the list (revoke stores only signed tokens) and
// is refused by the edge's (or the WS pre-upgrade) verifier anyway, so it
// costs no database round trip: before, any `?t=junk` on a private port ran
// this SELECT on the shared pool, from an anonymous caller the pre-auth
// limiter does not meter on preview hosts.
import { sql } from './db/client';
import { extractPreviewToken, previewTokenSignedFor } from '../../edge/src/previewToken';
import { previewTokenSecret } from './hmac';
import { reliabilityMetricsEnabled, recordRevocation, recordPreviewVerdict } from './reliabilityMetrics';

class RevocationDeadline extends Error {
  constructor() { super('preview revocation lookup timed out'); }
}

// replica-local: concurrent lookups of one token share one query. A Kortix App
// page sends ~200 requests at once with the same token, and each ran its own
// SELECT on the shared pool: the pool queued them past the 2 s deadline and
// prod answered 503 revocation-unavailable to up to half of a page load
// (2026-12-03). An entry lives only while its query runs and no answer is kept,
// so a request that starts after a lookup finished runs a fresh one ("no stale
// allow caching", sandboxProxy.revocation.test.ts).
const lookups = new Map<string, Promise<boolean>>();

/** Whether `token` is on token_revocations: one query per token at a time, no answer kept, a
 *  rejection when the database did not answer in 2 s. The direct-routing admission asks it too
 *  (directRouting.ts), so the two paths judge revocation the same way. */
export function tokenRevoked(token: string): Promise<boolean> {
  const running = lookups.get(token);
  if (running) return running;
  const lookup = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = reliabilityMetricsEnabled() ? performance.now() : null;
    try {
      const query = sql`SELECT true AS revoked FROM token_revocations WHERE token = ${token} LIMIT 1`;
      const rows = await Promise.race([
        query,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new RevocationDeadline());
            try { void Promise.resolve(query.cancel?.()).catch(() => {}); } catch {}
          }, 2000);
        }),
      ]);
      recordRevocation(start, 'ok');
      return rows.some((row: any) => row.revoked === true);
    } catch (e) {
      recordRevocation(start, e instanceof RevocationDeadline ? 'deadline' : 'error');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => {
    if (lookups.get(token) === lookup) lookups.delete(token);
  });
  lookups.set(token, lookup);
  return lookup;
}

/** A revocation read started before the route was read (flags.browser_fast_cdp_connect: an upgrade whose
 *  token this CP signed for the Host's sandbox, sandboxProxy.ts signedPreviewGrant): the token, the sandbox
 *  its signature names, and the read's answer. */
export type EarlyRevocation = { token: string; sbxId: string; revoked: Promise<boolean> };

/** Starts the revocation read of `token` now, for previewRevocationDenial to answer from. Its own read, made
 *  for this request (shared, like any, with a read of the same token already running): never an answer kept
 *  from an earlier request. */
export function startRevocationRead(token: string, sbxId: string): EarlyRevocation {
  const revoked = tokenRevoked(token);
  revoked.catch(() => {}); // judged (or left unread) by previewRevocationDenial
  return { token, sbxId, revoked };
}

/** `early`: a read startRevocationRead started for this request. Used only for the very token and sandbox
 *  judged here, once the same signature check has passed; else the read is made now, as without it. */
export async function previewRevocationDenial(req: Request, isPublic: boolean, sandboxId: string, early?: EarlyRevocation): Promise<Response | null> {
  if (isPublic) { recordPreviewVerdict('public'); return null; }
  const token = extractPreviewToken(req.headers, new URL(req.url));
  if (!token) { recordPreviewVerdict('unverified'); return null; } // The edge rejects missing/invalid signatures.
  const denied = (status: number, verdict: string) => new Response('Preview access denied', {
    status, headers: { 'x-pt-edge-verdict': verdict, 'cache-control': 'no-store' },
  });
  if (token.length > 8192) { recordPreviewVerdict('bad_token'); return denied(404, 'bad-token'); }
  const secret = previewTokenSecret();
  if (!secret || !(await previewTokenSignedFor(token, secret, sandboxId))) { recordPreviewVerdict('unverified'); return null; }
  try {
    const revoked = early && early.token === token && early.sbxId === sandboxId ? early.revoked : tokenRevoked(token);
    const answer = await revoked;
    recordPreviewVerdict(answer ? 'revoked' : 'allowed');
    return answer ? denied(404, 'bad-token') : null;
  } catch (e) {
    recordPreviewVerdict(e instanceof RevocationDeadline ? 'deadline' : 'error');
    // Never turn an unavailable revocation catalogue into authorized traffic.
    return denied(503, 'revocation-unavailable');
  }
}

/** Which of `tokens` are on token_revocations, in one query (directRouting.ts sync). Rejects when
 *  the database did not answer in 2 s: never an empty set taken for "none revoked". */
export async function revokedAmong(tokens: string[]): Promise<Set<string>> {
  const uniq = [...new Set(tokens)].filter((t) => t.length <= 8192);
  if (!uniq.length) return new Set();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = reliabilityMetricsEnabled() ? performance.now() : null;
  const query = sql`SELECT token FROM token_revocations WHERE token = ANY(${uniq})`;
  try {
    const rows = await Promise.race([
      query,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new RevocationDeadline());
          try { void Promise.resolve(query.cancel?.()).catch(() => {}); } catch {}
        }, 2000);
      }),
    ]);
    recordRevocation(start, 'ok');
    return new Set(rows.map((r: any) => String(r.token)));
  } catch (e) {
    recordRevocation(start, e instanceof RevocationDeadline ? 'deadline' : 'error');
    throw e;
  } finally { clearTimeout(timer); }
}
