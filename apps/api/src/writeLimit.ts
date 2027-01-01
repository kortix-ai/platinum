// Which org-wide write budget a /v1 request draws from.
//
// THE DEFECT THIS FIXES (giga L19 `load.rate_limits`, 2026-10-17). Every
// POST/PUT/PATCH/DELETE on /v1/* drew from ONE per-org bucket, 20/s sustained,
// so process I/O on a sandbox the caller already owns — a keystroke on stdin, a
// PTY resize, a signal — competed with creates and deletes for the same twenty
// tokens. Measured on prod over 7 days (CP journal, 2026-10-10..17):
//
//   - 171,989 refusals in total; 170,860 of them (99.3%) were
//     POST /v1/sandboxes/:id/processes/:handle/stdin;
//   - 1.40 M stdin writes from one workspace across 1,077 sandboxes, 12.2% of
//     them refused, while the busiest single sandbox peaked at 54/s — inside the
//     per-sandbox guest-RPC guard's 100 burst, so that guard was never the one
//     answering. The org total was >= 20/s for 40,608 seconds and peaked at 79/s.
//
// So an org running many interactive agents was throttled by its OWN typing,
// and the per-sandbox guard (the limiter that actually protects the vsock path)
// was dead code behind it.
//
// THE CONTRACT NOW.
//
//   mutation    — every other write: create/start/stop/delete/env/files…
//                 Unchanged: PT_ORG_MUT_RATE / PT_ORG_MUT_BURST (20 / 60).
//   process I/O — POST /v1/sandboxes/:id/processes/:handle/{stdin,resize,signal}.
//                 Governed per sandbox by the guest-RPC guard (execFlood,
//                 PT_SBX_RPC_RATE / PT_SBX_RPC_BURST, 50 / 100) and, so a leaked
//                 key cannot fan a flood across a thousand sandboxes, by an
//                 org-wide process-I/O ceiling: PT_ORG_PROC_IO_RATE /
//                 PT_ORG_PROC_IO_BURST, 1000 / 2000. It was 200 / 400 (2.5x the
//                 org peak of 79/s measured 2026-10-17). One org's interactive
//                 agents reached 213/s on 2026-10-18 and were refused 5.5k times
//                 in 10 minutes. A stdin call costs the database nothing now that
//                 its audit row is folded per process (sandboxes.ts
//                 auditProcIo), so the ceiling only has to stop a leaked key
//                 fanning out across sandboxes; the per-sandbox guard (50/s)
//                 still bounds each guest. `0` disables.
//   expose      — POST /v1/sandboxes/:id/expose, DELETE /v1/sandboxes/:id/expose/:port.
//                 Its own per-org bucket at the SAME rate and burst as mutation
//                 (PT_ORG_MUT_RATE / PT_ORG_MUT_BURST; `0` disables both). Over
//                 one week (2026-11) one org had 1,365 writes refused, 654 of them
//                 exposes and 589 stops: a batch of sessions starting together
//                 exposes its ports in the same second, and those cheap calls
//                 drained the tokens the stops needed. An expose is one row
//                 UPDATE and an audit row (a no-op re-expose is a cached read
//                 and hands its token back, orgExposeRefund), so it does not need
//                 a looser ceiling than lifecycle writes, only a separate one.
//                 Deriving it from the mutation knobs adds no new setting and
//                 keeps one dial for an operator: an org's worst-case write load
//                 is now 2x the mutation rate, still bounded. Token revoke
//                 (POST …/expose/revoke) stays a mutation: an expose flood must
//                 never delay revoking a leaked preview token.
//
//   S3 object write — one write call on the volume S3 API (PutObject, CopyObject,
//                 the multipart calls but a part's own bytes, DeleteObject, and
//                 each DELETE_KEYS_PER_TOKEN keys of a DeleteObjects or a
//                 lifecycle sweep). Its own per-org bucket, orgS3WriteDecision:
//                 PT_ORG_S3_WRITE_RATE / PT_ORG_S3_WRITE_BURST, 200 / 400, and
//                 per org s3MutRatePerS / s3MutBurst in limits.org_overrides
//                 (orgMutLimits, same maxima as mutRatePerS / mutBurst). It drew
//                 from the mutation bucket, so an app storing small objects
//                 spent the 20/s a sandbox create needs and was itself capped at
//                 20 objects/s. A PutObject is the same class of work as a file
//                 write through the files API (it is one, plus at most a row in
//                 volume_s3_objects), so it is bounded like the other per-call
//                 cheap class, not like a create. `0` disables.
//
// Process READS (the stream, logs, list) are GETs and were never in either org
// budget; they stay under the per-sandbox guard only.

import { envInt, rateAllow, rateCheck, rateRefund } from './rateLimit';
import { orgMutationCheck, orgMutRatePerS, orgMutBurst } from './orgMutationLimit';
import { orgMutLimits } from './config';

/** Documented in OPS.md. */
const DEFAULT_PROC_IO_RATE = 1000;
const DEFAULT_PROC_IO_BURST = 2000;

const orgProcIoRatePerS = (): number => envInt('PT_ORG_PROC_IO_RATE', DEFAULT_PROC_IO_RATE);
const orgProcIoBurst = (): number => envInt('PT_ORG_PROC_IO_BURST', DEFAULT_PROC_IO_BURST);

/** Documented in OPS.md. */
const DEFAULT_S3_WRITE_RATE = 200;
const DEFAULT_S3_WRITE_BURST = 400;

const orgS3WriteRatePerS = (): number => envInt('PT_ORG_S3_WRITE_RATE', DEFAULT_S3_WRITE_RATE);
const orgS3WriteBurst = (): number => envInt('PT_ORG_S3_WRITE_BURST', DEFAULT_S3_WRITE_BURST);

// Matches the id segments loosely on purpose: a sandbox id may arrive in its
// canonical `sbx_…` form or as a compat short id (canonicalised later), and a
// handle is opaque to the control plane.
const PROC_IO_RE = /^\/v1\/sandboxes\/[^/]+\/processes\/[^/]+\/(stdin|resize|signal)\/?$/;

// `/expose` exactly, and `/expose/:port` for the DELETE, so `/expose/revoke`
// (a POST) never matches either.
const EXPOSE_RE = /^\/v1\/sandboxes\/[^/]+\/expose\/?$/;
const UNEXPOSE_RE = /^\/v1\/sandboxes\/[^/]+\/expose\/[^/]+\/?$/;

type WriteClass = 'proc_io' | 'expose' | 'mutation' | 'none';

export function writeClass(method: string, path: string): WriteClass {
  const m = method.toUpperCase();
  if (m !== 'POST' && m !== 'PUT' && m !== 'PATCH' && m !== 'DELETE') return 'none';
  if (m === 'POST' && PROC_IO_RE.test(path)) return 'proc_io';
  if ((m === 'POST' && EXPOSE_RE.test(path)) || (m === 'DELETE' && UNEXPOSE_RE.test(path))) return 'expose';
  return 'mutation';
}

let procIoDenied = 0;
let exposeDenied = 0;
let s3WriteDenied = 0;

type WriteDecision =
  | { ok: true; class: WriteClass | 's3' }
  | { ok: false; class: 'proc_io' | 'expose' | 'mutation' | 's3'; ratePerS: number; burst: number; retryAfterS: number };

/**
 * The org-wide write decision for one request. The caller keeps the exemptions
 * that are policy about WHO is limited (admins, the volume block PUT).
 */
export function orgWriteDecision(orgId: string, method: string, path: string, now: number = Date.now()): WriteDecision {
  const cls = writeClass(method, path);
  if (cls === 'none') return { ok: true, class: cls };
  if (cls === 'mutation') {
    const d = orgMutationCheck(orgId, now);
    return d.ok ? { ok: true, class: cls } : { ok: false, class: cls, ratePerS: d.ratePerS, burst: d.burst, retryAfterS: d.retryAfterS };
  }
  if (cls === 'expose') {
    const ratePerS = orgMutRatePerS();
    const burst = orgMutBurst();
    if (ratePerS <= 0) return { ok: true, class: cls };
    const r = rateCheck(`orgexpose:${orgId}`, ratePerS, burst, now);
    if (r.ok) return { ok: true, class: cls };
    exposeDenied += 1;
    return { ok: false, class: cls, ratePerS, burst, retryAfterS: r.retryAfterS };
  }
  const ratePerS = orgProcIoRatePerS();
  const burst = orgProcIoBurst();
  if (ratePerS <= 0) return { ok: true, class: cls };
  const r = rateCheck(`orgprocio:${orgId}`, ratePerS, burst, now);
  if (r.ok) return { ok: true, class: cls };
  procIoDenied += 1;
  return { ok: false, class: cls, ratePerS, burst, retryAfterS: r.retryAfterS };
}

/**
 * The org-wide decision for one S3 object write (see "S3 object write" above).
 * The caller decides what is a write; this never charges the mutation bucket.
 */
export function orgS3WriteDecision(orgId: string, now: number = Date.now()): WriteDecision {
  const { ratePerS, burst } = orgMutLimits(orgId, orgS3WriteRatePerS(), orgS3WriteBurst(), 's3Mut');
  if (ratePerS <= 0) return { ok: true, class: 's3' };
  const r = rateCheck(`orgs3:${orgId}`, ratePerS, burst, now);
  if (r.ok) return { ok: true, class: 's3' };
  s3WriteDenied += 1;
  return { ok: false, class: 's3', ratePerS, burst, retryAfterS: r.retryAfterS };
}

/** What this process enforces for S3 object writes (platform values, before per-org overrides), for /metrics. */
export function orgS3WriteCounters(): { ratePerS: number; burst: number; denied: number } {
  return { ratePerS: orgS3WriteRatePerS(), burst: orgS3WriteBurst(), denied: s3WriteDenied };
}

/** What this process enforces for process I/O, for /metrics. */
export function orgProcIoCounters(): { ratePerS: number; burst: number; denied: number } {
  return { ratePerS: orgProcIoRatePerS(), burst: orgProcIoBurst(), denied: procIoDenied };
}

/**
 * Return the expose token a request was charged when the expose changed nothing.
 *
 * A periodic client re-exposes every sandbox's ports: prod 2026-11-04, one org
 * sent up to 92 POST /expose in one second, nearly all no-ops. A no-op costs one
 * cached read, so it should not spend the budget a real expose needs. Bounded
 * per sandbox (1/s, burst 5) so refunds cannot turn repeated no-ops on one box
 * into an unlimited expose budget.
 */
export function orgExposeRefund(orgId: string, sandboxId: string, now: number = Date.now()): void {
  if (orgMutRatePerS() <= 0) return;
  if (!rateAllow(`orgexposerefund:${sandboxId}`, 1, 5, now)) return;
  rateRefund(`orgexpose:${orgId}`, orgMutBurst());
}

/** Refusals from the expose bucket, for /metrics. Its rate and burst are the mutation gauges. */
export function orgExposeDenied(): number {
  return exposeDenied;
}

export function __resetWriteLimitForTest(): void {
  procIoDenied = 0;
  exposeDenied = 0;
  s3WriteDenied = 0;
}
