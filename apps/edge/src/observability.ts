// Error tracking for the edge proxy.
//
// Same shape as the control-plane layer (see apps/api/src/observability.ts),
// trimmed to what the edge needs: it has no per-request tenant context and no
// graceful-shutdown drain, so this is init + capture + flush against the
// process-level backstops only.
//
// Deliberately NOT wired into the 502 upstream-error path: those are the edge
// dialing sandboxes that are booting, paused, or reaped — expected churn, not
// bugs. We capture only what reaches the unhandledRejection/uncaughtException
// backstops, i.e. a genuine defect in the proxy itself.
//
// Errors-only (no tracing) so there's zero cost on the hot proxy path, and a
// no-op until PT_SENTRY_DSN is set. Shares the DSN with the control plane and
// host-agent; the `service` tag distinguishes them.
//
// The @sentry/bun module is loaded via DYNAMIC import gated on PT_SENTRY_DSN, NOT
// a top-level `import`. A top-level import runs at module-evaluation time on EVERY
// startup — even with no DSN — so a missing, corrupt, or half-installed
// @sentry/bun (a `bun install` race on a fresh host, a partial node_modules)
// would throw during import and ABORT the whole edge-proxy before it ever binds
// :80. That turned an optional observability dependency into a hard startup
// dependency and fed the silent crash-loop the .121 incident hid behind. With the
// dynamic import, a host without a DSN never touches @sentry/bun at all, and a
// host WITH a DSN but a broken module logs + degrades to no-tracking instead of
// failing to start.

// Loaded lazily in initObservability() so a broken @sentry/bun can't abort boot.
let Sentry: typeof import('@sentry/bun') | null = null;
let enabled = false;

const NOISE = [
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
  'ENETUNREACH', 'EHOSTUNREACH', 'AbortError',
  'The operation was aborted', 'socket hang up',
];

/**
 * One journal line per event that leaves for Better Stack (apps/api/src/
 * observability.ts sentEventLine, the same format): the host journal, and the
 * watchdog's errwatch, hold what the dashboard holds, with no read token.
 * stdout directly, never console.*, so a send cannot feed another.
 */
export function sentEventLine(event: { level?: string; message?: string; fingerprint?: string[];
  exception?: { values?: Array<{ type?: string; value?: string }> } }): string {
  const ex = event.exception?.values?.[event.exception.values.length - 1];
  const what = ex ? `${ex.type ?? 'Error'}: ${ex.value ?? ''}` : (event.message ?? '');
  const fp = event.fingerprint?.length ? ` fp=${event.fingerprint.join('/')}` : '';
  return `[observability] sent ${event.level ?? 'error'}${fp}: ${what.replace(/\s+/g, ' ').slice(0, 300)}`;
}

function mirrorSentEvent(event: Parameters<typeof sentEventLine>[0]): void {
  try { process.stdout.write(sentEventLine(event) + '\n'); } catch { /* never let the mirror stop a send */ }
}

export async function initObservability(): Promise<void> {
  const dsn = process.env.PT_SENTRY_DSN;
  const env = process.env.PT_SENTRY_ENV || process.env.PT_ENV || process.env.NODE_ENV || 'dev';
  const release = process.env.PT_SOURCE_VERSION || 'dev';
  if (!dsn) {
    console.log('[observability] disabled (PT_SENTRY_DSN not set)');
    return;
  }
  // Dynamic import — only reached when a DSN is set. A broken/missing @sentry/bun
  // here logs + degrades to no-tracking; it must NEVER abort the edge-proxy (which
  // is load-bearing for every sandbox's preview/agent traffic). See the header.
  try {
    Sentry = await import('@sentry/bun');
  } catch (e) {
    console.error('[observability] @sentry/bun failed to load — running WITHOUT error tracking:', e);
    return;
  }
  Sentry.init({
    dsn,
    environment: env,
    release: `edge-proxy@${release}`,
    tracesSampleRate: 0,
    sendDefaultPii: false,
    ignoreErrors: NOISE,
    // Defensive: the edge only captures process-level errors (no request is
    // attached today), but scrub request secrets in case that ever changes.
    beforeSend(event) {
      if (event.request) {
        const h = event.request.headers as Record<string, string> | undefined;
        if (h) for (const k of ['authorization', 'cookie', 'x-api-key', 'x-platinum-token']) if (h[k]) h[k] = '[redacted]';
        if (event.request.cookies) event.request.cookies = '[redacted]' as any;
        if (event.request.data != null) event.request.data = '[redacted]' as any;
      }
      mirrorSentEvent(event);
      return event;
    },
  });
  Sentry.setTag('service', 'edge-proxy');
  // Region as a tag, never as the environment (see apps/api/src/observability.ts).
  if (process.env.PT_REGION) Sentry.setTag('region', process.env.PT_REGION);
  enabled = true;
  console.log(`[observability] error tracking on (env=${env}, release=edge-proxy@${release})`);
}

export function captureException(error: unknown, context?: Record<string, unknown>): void {
  if (!enabled || !Sentry) return;
  const S = Sentry;
  S.withScope((scope) => {
    if (context) for (const [k, v] of Object.entries(context)) scope.setExtra(k, v);
    S.captureException(error);
  });
}

export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!enabled || !Sentry) return;
  try { await Sentry.flush(timeoutMs); } catch { /* never block shutdown */ }
}
