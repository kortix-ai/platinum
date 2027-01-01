// Error tracking for the Platinum control plane.
//
// Ships unhandled exceptions (with stack, tenant, request context) to a
// Sentry-compatible backend. We run this against Better Stack's Sentry
// ingest endpoint, but the DSN is vendor-neutral — point PT_SENTRY_DSN at
// hosted Sentry, GlitchTip, or Better Stack and the code is identical.
//
// Design choices that make this fit Platinum rather than a generic bolt-on:
//
//   - Errors only, NO transaction/request tracing by default
//     (tracesSampleRate = 0). server.ts deliberately dropped the per-request
//     logger middleware because at 600+ req/s it was pure write amplification;
//     re-adding a span per request would undo that. This layer costs nothing
//     on the hot path — it fires only when something actually throws — but
//     only because PER_REQUEST_INTEGRATIONS are removed below; the SDK's
//     defaults alone cost ~0.18 ms of CPU per request. Opt into perf tracing
//     with PT_SENTRY_TRACES_SAMPLE_RATE if you ever want it.
//
//   - Capture is EXPLICIT, at the handful of sites that own an error
//     (onError, unhandledRejection, uncaughtException). We do NOT monkeypatch
//     console.error into the transport — that indirection is what turns a
//     transport hiccup into a feedback loop (a send failure logs an error,
//     which sends again…). Explicit calls can't spiral.
//
//   - The network-flap ignore list is load-bearing here, not cosmetic. On a
//     public API these are the internet being the internet, not bugs:
//     the sandbox-proxy dials guests that are constantly booting/dying/reaped
//     (ECONNREFUSED — a stray one already crashed prod once; see the
//     uncaughtException note in server.ts), public clients hang up mid-request
//     (ECONNRESET/EPIPE), and calls to hosts/Postgres/Stripe/S3 time out
//     (ETIMEDOUT). Without this filter every flap is a fresh "issue" and the
//     real bugs drown. (Genuinely fatal cases — startup DB-pool exhaustion —
//     surface via other paths and are not masked.)
//
//   - No-op until PT_SENTRY_DSN is set, so this can land and deploy before the
//     backend source even exists — zero behavior change at empty config.

import * as Sentry from '@sentry/bun';
import { infraFingerprint } from './dbErrors';

let enabled = false;

/**
 * Default integrations that do work on EVERY request or log line, and buy
 * nothing while tracing is off.
 *
 * "Errors only" above was true of what we SEND and false of what we RUN. The
 * SDK's defaults include:
 *   - BunServer: wraps every Bun.serve fetch in an isolation scope, parses the
 *     URL, converts the request headers to span attributes (twice: request and
 *     response), and starts an http.server span — a non-recording one when the
 *     sample rate is 0, but every step before the sampling decision still runs.
 *   - Console: wraps console.* and turns each line into a breadcrumb, and the
 *     access log writes one line per request.
 * CPU profile of the Dev control plane under the L9 read load (2026-10-18, 200
 * reads/s): the Sentry packages were 18% of all JavaScript time on the read
 * path, about 0.18 ms per request, ahead of every handler. Nothing was gained
 * for it. Capture is explicit (apiOnError and the process handlers pass method,
 * path, org and key themselves), so a captured error carries the same context
 * without them, and uncaught exceptions and unhandled rejections still come from
 * their own integrations.
 *
 * With PT_SENTRY_TRACES_SAMPLE_RATE > 0 the defaults are kept: someone who asked
 * for per-request traces has accepted per-request work.
 */
export const PER_REQUEST_INTEGRATIONS: readonly string[] = ['BunServer', 'Console'];

// Headers that must never leave the process. Platinum authenticates hosts with
// HMAC and bootstraps them with tokens, so the usual auth/cookie set is not
// enough — strip the platinum-specific carriers too.
const REDACT_HEADERS = [
  'authorization',
  'cookie',
  'x-api-key',
  'x-platinum-token',
  'x-platinum-trace-token',
  'x-hmac-signature',
  'x-hmac-timestamp',
];

/**
 * Initialize error tracking. Safe to call once at process start; a no-op (with
 * a one-line log) when PT_SENTRY_DSN is unset. `release` should be the CP
 * source-version stamp so a spike of errors ties back to the deploy that caused
 * it — the exact signal we lacked when a code-before-migrate deploy 500'd prod.
 */
/** Sentry drops any event whose message contains one of these (substring, case-sensitive):
 *  transport churn between the CP, hosts and guests that heals itself. A report that must
 *  arrive whatever its cause (alert-cron's own fatal) rewrites them first. */
export const IGNORED_ERROR_MESSAGES: readonly string[] = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'AbortError',
  'The operation was aborted',
  'socket hang up',
];

/** `text` with every IGNORED_ERROR_MESSAGES token made unmatchable but still readable
 *  ('ECONNREFUSED' -> 'econnrefused', 'socket hang up' -> 'socket-hang-up'). */
export function unfiltered(text: string): string {
  let out = text;
  for (const t of IGNORED_ERROR_MESSAGES) out = out.split(t).join(t.toLowerCase().replace(/ /g, '-'));
  return out;
}

export function initObservability(opts: { release: string }): void {
  // Read config at init (not import) time so the process is fully configured
  // and the module has no import-time side effects.
  const DSN = process.env.PT_SENTRY_DSN;
  const ENV = process.env.PT_SENTRY_ENV || process.env.PT_ENV || process.env.NODE_ENV || 'dev';
  // Errors-only by default. Any value >0 opts into perf tracing (adds a span per
  // sampled request) — leave at 0 unless you specifically want latency traces.
  const TRACES_SAMPLE_RATE = Number(process.env.PT_SENTRY_TRACES_SAMPLE_RATE ?? '0');

  if (!DSN) {
    enabled = false;
    console.log('[observability] disabled (PT_SENTRY_DSN not set)');
    return;
  }

  Sentry.init({
    dsn: DSN,
    environment: ENV,
    release: `control-plane@${opts.release}`,
    tracesSampleRate: TRACES_SAMPLE_RATE,
    integrations: (defaults) => TRACES_SAMPLE_RATE > 0
      ? defaults
      : defaults.filter((i) => !PER_REQUEST_INTEGRATIONS.includes(i.name)),
    // Never attach IPs/emails automatically; we enrich with non-PII tenant ids
    // (orgId, apiKeyId) explicitly at the capture site instead.
    sendDefaultPii: false,

    // Transport / connectivity churn between the CP, hosts (Tailscale) and
    // guests (vsock proxy). These are expected and self-healing — not bugs.
    ignoreErrors: [...IGNORED_ERROR_MESSAGES],

    beforeSend(event) {
      if (event.tags?.alertKey === 'vol_sharedfs_metadata_evidence') {
        // Metadata diagnostics must not inherit request URLs, headers, tenant
        // context or breadcrumbs, even when per-request tracing is enabled.
        const extra: Record<string, unknown> = {};
        for (const key of ['alertKey', 'operation', 'outcome', 'phase', 'cause', 'elapsedMs', 'timeoutMs', 'attempts', 'endpointIndex', 'upstreamStatus', 'upstreamCode', 'suppressed']) {
          if (event.extra?.[key] !== undefined) extra[key] = event.extra[key];
        }
        event = { type: event.type, event_id: event.event_id, timestamp: event.timestamp, platform: event.platform,
          level: event.level, message: event.message, release: event.release, environment: event.environment,
          fingerprint: event.fingerprint, tags: { alertKey: 'vol_sharedfs_metadata_evidence', region: process.env.PT_REGION ?? 'home' }, extra };
      }
      if (event.tags?.alertKey === 'vol_handled_failure') {
        // Handled upstream errors can contain private paths/provider text.
        // Keep only fixed labels, never inherited request/scope data.
        event = { type: event.type, event_id: event.event_id, timestamp: event.timestamp, platform: event.platform,
          level: event.level, message: 'handled volume server failure', release: event.release, environment: event.environment,
          fingerprint: event.fingerprint, tags: { alertKey: 'vol_handled_failure' },
          extra: { alertKey: 'vol_handled_failure', source: event.extra?.source, suppressed: event.extra?.suppressed } };
      }
      // Scrub request-borne secrets. Only relevant if request data is ever
      // attached (a future HTTP integration, or PT_SENTRY_TRACES_SAMPLE_RATE>0)
      // — but redact defensively so the scrubber can't advertise protection it
      // doesn't deliver. Sentry lowercases header keys, so the list matches.
      if (event.request) {
        const headers = event.request.headers as Record<string, string> | undefined;
        if (headers) for (const h of REDACT_HEADERS) if (headers[h]) headers[h] = '[redacted]';
        if (event.request.cookies) event.request.cookies = '[redacted]' as any;
        if (event.request.data != null) event.request.data = '[redacted]' as any;
      }
      mirrorSentEvent(event);
      return event;
    },

    // Only consulted when tracing is enabled — keep the cheap, high-volume
    // liveness/scrape endpoints out of the trace stream.
    beforeSendTransaction(event) {
      const t = event.transaction ?? '';
      if (t.includes('/health') || t.includes('/metrics')) return null;
      return event;
    },
  });

  // One environment per lane (dev|staging|production) in every region; the
  // region is a tag, as the host agent already sends it. A regional
  // environment (production-us-east) kept us-east out of every rule written
  // for production, and PT_SENTRY_ENV is also the lane marker that the
  // alert-cron's capacity checks and the host and cache roll buttons read.
  const REGION = process.env.PT_REGION;
  if (REGION) Sentry.setTag('region', REGION);
  enabled = true;
  console.log(`[observability] error tracking on (env=${ENV}${REGION ? `, region=${REGION}` : ''}, release=control-plane@${opts.release}, tracing=${TRACES_SAMPLE_RATE > 0 ? TRACES_SAMPLE_RATE : 'off'})`);
}

/** Non-PII context attached to a captured error. */
interface CaptureContext {
  orgId?: string;
  apiKeyId?: string | null;
  method?: string;
  path?: string;
  [key: string]: unknown;
}

/**
 * Report an exception. No-op when disabled, so call sites don't have to guard.
 * orgId/apiKeyId become searchable tags (which tenant hit it); everything else
 * lands as extra context on the event.
 */
export function captureException(error: unknown, context?: CaptureContext): void {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    // Infrastructure classes get a STABLE fingerprint and warning level.
    //
    // A read-only-database window is one event, but it surfaces as a different
    // failing statement in every subsystem that happens to write during it —
    // different SQL, different stack, therefore a different Sentry group each
    // time. On 2026-08-04 that turned a single PlanetScale pooler episode into
    // ~31 alerts per minute across the reconciler, seed-baker, leader lease,
    // billing and host-health, none of which said they shared a cause.
    //
    // Grouping them collapses the flood to ONE issue that stays visible (it is
    // still reported — a condition nobody sees is worse than a noisy one), and
    // 'warning' keeps it out of the error budget for bugs we can actually fix.
    const fp = infraFingerprint(error);
    if (fp) {
      scope.setFingerprint([fp]);
      scope.setLevel('warning');
      scope.setTag('infra', fp);
    }
    if (context?.orgId) scope.setTag('orgId', context.orgId);
    if (context?.apiKeyId) scope.setTag('apiKeyId', context.apiKeyId);
    if (context) {
      for (const [k, v] of Object.entries(context)) {
        if (k === 'orgId' || k === 'apiKeyId') continue;
        scope.setExtra(k, v);
      }
    }
    Sentry.captureException(error);
  });
}

/**
 * One journal line per event that leaves for Better Stack. beforeSend sees only
 * what will be sent (the ignore lists already ran), so the journal holds the
 * same stream as the Better Stack dashboard: readable on the host without a
 * Better Stack read token, and by the watchdog's errwatch, which reports a new
 * signature the tick it appears (2026-11-15: the only way to see "the weird
 * errors" was to ask for a token nobody had). Written to stdout directly, not
 * through console.*, so the console breadcrumb wrapper never sees it and a send
 * can never feed another.
 */
export function sentEventLine(event: { level?: string; message?: string; fingerprint?: string[];
  exception?: { values?: Array<{ type?: string; value?: string }> }; tags?: Record<string, unknown> }): string {
  const ex = event.exception?.values?.[event.exception.values.length - 1];
  const what = ex ? `${ex.type ?? 'Error'}: ${ex.value ?? ''}` : (event.message ?? '');
  const fp = event.fingerprint?.length ? ` fp=${event.fingerprint.join('/')}` : '';
  const key = event.tags?.alertKey ? ` alertKey=${String(event.tags.alertKey)}` : '';
  return `[observability] sent ${event.level ?? 'error'}${fp}${key}: ${what.replace(/\s+/g, ' ').slice(0, 300)}`;
}

function mirrorSentEvent(event: Parameters<typeof sentEventLine>[0]): void {
  try { process.stdout.write(sentEventLine(event) + '\n'); } catch { /* never let the mirror stop a send */ }
}

/** Is error tracking actually wired up? Callers with a fallback path (the
 *  alert cron logs to the journal instead) need to know. */
export function observabilityEnabled(): boolean { return enabled; }

/**
 * Report a NON-exception finding — a domain alert, not a crash. The alert cron
 * uses this: Platinum runs Better Stack, not a Slack webhook, so its alerts
 * belong in the same place every other error already goes rather than behind a
 * second integration nobody maintains. `level` maps our two severities onto
 * Sentry's; the message is the fingerprint, so there is one issue per alert KEY.
 */
export function captureMessage(
  message: string,
  level: 'error' | 'warning',
  context?: CaptureContext,
): void {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    scope.setLevel(level);
    if (context) for (const [k, v] of Object.entries(context)) scope.setExtra(k, v);
    if (context?.alertKey) {
      scope.setTag('alertKey', String(context.alertKey));
      // One issue per alert (and region), however its numbers change: the
      // message carries the live counts, and grouping by it opened a new issue
      // every time a number moved.
      scope.setFingerprint(['alert-cron', String(context.alertKey), String(context.region ?? 'home')]);
    }
    Sentry.captureMessage(message);
  });
}

/**
 * Flush buffered events before the process exits. Mirrors the audit-buffer
 * flush in gracefulShutdown so a blue-green swap doesn't drop the error tail.
 */
export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!enabled) return;
  try {
    await Sentry.flush(timeoutMs);
  } catch {
    /* a flush failure must not block or crash shutdown */
  }
}
