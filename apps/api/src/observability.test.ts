// Exhaustive tests for the error-tracking layer.
//
// Strategy: stand up a fake Sentry-ingest HTTP server, point PT_SENTRY_DSN at
// it, and assert on the *parsed* envelopes the SDK actually sends — shipped
// events, their tags/extras/redactions, and the client-reports that prove a
// discarded (ignored) event. The disabled/no-op path is checked in a fresh
// subprocess so it's a real cold import with no DSN.

import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';

// ─── Fake ingest server ──────────────────────────────────────────────────────

interface ParsedEvent {
  message?: string;
  exceptionValue?: string;
  release?: string;
  environment?: string;
  tags: Record<string, string>;
  extra: Record<string, unknown>;
  requestHeaders?: Record<string, string>;
  hasUserPii: boolean;
  raw: any;
}

let server: ReturnType<typeof Bun.serve>;
let rawEnvelopes: string[] = [];

function reset() { rawEnvelopes = []; }

function parseItems(): { events: ParsedEvent[]; discarded: number; transactions: any[] } {
  const events: ParsedEvent[] = [];
  const transactions: any[] = [];
  let discarded = 0;
  for (const env of rawEnvelopes) {
    const lines = env.split('\n').filter(Boolean);
    for (let i = 1; i < lines.length; i += 2) {
      let hdr: any;
      try { hdr = JSON.parse(lines[i]); } catch { continue; }
      const payload = lines[i + 1] ?? '';
      if (hdr.type === 'event') {
        let p: any; try { p = JSON.parse(payload); } catch { continue; }
        events.push({
          message: p.message,
          exceptionValue: p.exception?.values?.[0]?.value,
          release: p.release,
          environment: p.environment,
          tags: p.tags ?? {},
          extra: p.extra ?? {},
          requestHeaders: p.request?.headers,
          hasUserPii: Boolean(p.user?.ip_address || p.user?.email),
          raw: p,
        });
      } else if (hdr.type === 'transaction') {
        try { transactions.push(JSON.parse(payload)); } catch {}
      } else if (hdr.type === 'client_report') {
        try {
          const r = JSON.parse(payload);
          discarded += (r.discarded_events ?? []).reduce((s: number, d: any) => s + (d.quantity ?? 0), 0);
        } catch {}
      }
    }
  }
  return { events, discarded, transactions };
}

// Flush the SDK and give the fake server a beat to record the POST.
async function settle(o: any) {
  await o.flushSentry(5000);
  await Bun.sleep(150);
}

let obs: typeof import('./observability');

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname.includes('/envelope')) rawEnvelopes.push(await req.text());
      return new Response('ok', { status: 200 });
    },
  });
  process.env.PT_SENTRY_DSN = `http://deadbeefdeadbeefdeadbeefdeadbeef@127.0.0.1:${server.port}/1`;
  process.env.PT_SENTRY_ENV = 'test-suite';
  process.env.PT_REGION = 'us-east';
  delete process.env.PT_SENTRY_TRACES_SAMPLE_RATE; // default (errors-only)
  obs = await import('./observability');
  obs.initObservability({ release: 'git:testsha123' });
});

afterAll(() => { server?.stop(true); });
beforeEach(() => reset());

// ─── Core: an error actually ships ───────────────────────────────────────────

describe('shipping real errors', () => {
  test('a thrown Error is delivered with its message + stack', async () => {
    obs.captureException(new Error('boom-unique-marker-A'));
    await settle(obs);
    const { events } = parseItems();
    expect(events).toHaveLength(1);
    expect(events[0].exceptionValue).toBe('boom-unique-marker-A');
    expect(events[0].raw.exception.values[0].stacktrace?.frames?.length).toBeGreaterThan(0);
  });

  test('release is tagged as control-plane@<version>', async () => {
    obs.captureException(new Error('boom-release'));
    await settle(obs);
    expect(parseItems().events[0].release).toBe('control-plane@git:testsha123');
  });

  test('environment carries through', async () => {
    obs.captureException(new Error('boom-env'));
    await settle(obs);
    expect(parseItems().events[0].environment).toBe('test-suite');
  });

  test('the region is a tag, never part of the environment', async () => {
    // One environment per lane in every region, so a rule written for
    // production sees every region's errors (us-east once sent production-us-east).
    obs.captureException(new Error('boom-region'));
    await settle(obs);
    const [e] = parseItems().events;
    expect(e.tags.region).toBe('us-east');
    expect(e.environment).toBe('test-suite');
  });

  test('a deploy removes a per-node PT_SENTRY_ENV, the lane marker the code reads', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const bundle = readFileSync(join(import.meta.dir, '../../../infra/deploy-bundle.sh'), 'utf8');
    expect(bundle).toContain(`sed -i '/^PT_SENTRY_ENV=/d' /etc/platinum/node.env`);
    // ...before the new colour starts: the removal sits in the install session, ahead of the swap.
    expect(bundle.indexOf(`sed -i '/^PT_SENTRY_ENV=/d'`)).toBeLessThan(bundle.indexOf('cp-swap.sh; then'));
  });

  test('orgId + apiKeyId become searchable tags; other context lands as extras', async () => {
    obs.captureException(new Error('boom-ctx'), {
      orgId: 'org_abc', apiKeyId: 'key_123', path: '/v1/sandboxes', method: 'POST',
    });
    await settle(obs);
    const e = parseItems().events[0];
    expect(e.tags.orgId).toBe('org_abc');
    expect(e.tags.apiKeyId).toBe('key_123');
    expect(e.extra.path).toBe('/v1/sandboxes');
    expect(e.extra.method).toBe('POST');
    // ids used as tags should NOT be duplicated into extras
    expect(e.extra.orgId).toBeUndefined();
  });

  test('no PII (ip/email) is attached by default', async () => {
    obs.captureException(new Error('boom-pii'), { orgId: 'org_x' });
    await settle(obs);
    expect(parseItems().events[0].hasUserPii).toBe(false);
  });
});

// ─── ignoreErrors: the noise filter ──────────────────────────────────────────

describe('ignoreErrors drops expected network/abort noise', () => {
  const NOISE = [
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
    'ENETUNREACH', 'EHOSTUNREACH', 'AbortError',
    'The operation was aborted', 'socket hang up',
  ];
  for (const pattern of NOISE) {
    test(`"${pattern}" is discarded, not shipped`, async () => {
      obs.captureException(new Error(`connection problem: ${pattern} happened`));
      await settle(obs);
      const { events, discarded } = parseItems();
      expect(events).toHaveLength(0);
      expect(discarded).toBeGreaterThanOrEqual(1);
    });
  }

  test('a NON-noise error still ships (filter is not swallowing everything)', async () => {
    obs.captureException(new Error('TypeError: cannot read property of undefined'));
    await settle(obs);
    const { events } = parseItems();
    expect(events).toHaveLength(1);
    expect(events[0].exceptionValue).toContain('cannot read property');
  });
});

// ─── beforeSend: header redaction ────────────────────────────────────────────

describe('sensitive headers are redacted', () => {
  const SECRET = ['authorization', 'cookie', 'x-api-key', 'x-platinum-token', 'x-hmac-signature', 'x-hmac-timestamp'];
  test('each secret header is scrubbed; a normal header survives', async () => {
    const headers: Record<string, string> = { 'user-agent': 'platinum-cli/1.0', 'x-request-id': 'req_keep' };
    for (const h of SECRET) headers[h] = 'super-secret-value';
    // Attach a request with headers via scope, then capture.
    const Sentry = await import('@sentry/bun');
    Sentry.withScope((scope) => {
      scope.setSDKProcessingMetadata({});
      scope.addEventProcessor((ev) => { ev.request = { headers }; return ev; });
      Sentry.captureException(new Error('boom-headers'));
    });
    await settle(obs);
    const e = parseItems().events.find(x => x.exceptionValue === 'boom-headers');
    expect(e).toBeDefined();
    for (const h of SECRET) expect(e!.requestHeaders?.[h]).toBe('[redacted]');
    expect(e!.requestHeaders?.['user-agent']).toBe('platinum-cli/1.0');
    expect(e!.requestHeaders?.['x-request-id']).toBe('req_keep');
  });
});

// ─── Robustness: capture must never throw / spiral ───────────────────────────

describe('captureException is crash-proof', () => {
  test('a non-Error string is accepted', async () => {
    expect(() => obs.captureException('plain string failure')).not.toThrow();
    await settle(obs);
    expect(parseItems().events.length).toBeGreaterThanOrEqual(1);
  });

  test('null / undefined do not throw', () => {
    expect(() => obs.captureException(null)).not.toThrow();
    expect(() => obs.captureException(undefined)).not.toThrow();
  });

  test('a circular context object does not throw', () => {
    const circular: any = { a: 1 }; circular.self = circular;
    expect(() => obs.captureException(new Error('boom-circular'), circular)).not.toThrow();
  });
});

describe('transport failure does not crash the caller (no logging spiral)', () => {
  test('capture + flush against a dead endpoint neither throws nor hangs', async () => {
    // Re-init against a black-hole port (connection refused) in a subprocess so
    // this test does not poison the shared server for the others.
    const script = `
      const o = await import('${import.meta.dir}/observability.ts');
      process.env.PT_SENTRY_DSN = 'http://x@127.0.0.1:1/1';
      o.initObservability({ release: 'git:dead' });
      o.captureException(new Error('into the void'));
      await o.flushSentry(1500);
      console.log('SURVIVED');
    `;
    const proc = Bun.spawn(['bun', '-e', script], { stdout: 'pipe', stderr: 'pipe' });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(out).toContain('SURVIVED');
    expect(proc.exitCode).toBe(0);
  });
});

// ─── Errors-only by default (no per-request tracing) ─────────────────────────

describe('tracing defaults off', () => {
  test('no transaction envelopes are produced during normal error capture', async () => {
    obs.captureException(new Error('boom-notrace'));
    await settle(obs);
    expect(parseItems().transactions).toHaveLength(0);
  });
});

// ─── No per-request work while tracing is off ────────────────────────────────
//
// CPU profile of the Dev control plane at 200 reads/s (2026-10-18): the SDK's
// default BunServer and Console integrations were 18% of all JavaScript time on
// the read path (~0.18 ms per request), on a process whose header comment said
// error tracking "costs nothing on the hot path".

describe('no per-request work while tracing is off', () => {
  test('BunServer and Console are not installed; the error integrations are', async () => {
    const Sentry = await import('@sentry/bun');
    const client = Sentry.getClient();
    expect(client).toBeDefined();
    expect([...obs.PER_REQUEST_INTEGRATIONS].sort()).toEqual(['BunServer', 'Console']);
    for (const name of obs.PER_REQUEST_INTEGRATIONS) {
      expect(client!.getIntegrationByName(name), `${name} is back on the request path`).toBeUndefined();
    }
    // What error tracking actually needs stays: uncaught exceptions and
    // unhandled rejections, cause chains, and the ignoreErrors filter.
    for (const name of ['OnUncaughtException', 'OnUnhandledRejection', 'LinkedErrors', 'InboundFilters']) {
      expect(client!.getIntegrationByName(name), `${name} must stay installed`).toBeDefined();
    }
  });

  test('a request served by Bun.serve runs without a per-request Sentry scope', async () => {
    // BunServer forks an isolation scope (and starts a span) around every fetch.
    // Without it the handler sees the process's own isolation scope.
    const Sentry = await import('@sentry/bun');
    const outer = Sentry.getIsolationScope();
    const srv = Bun.serve({ port: 0, fetch: () => new Response(String(Sentry.getIsolationScope() === outer)) });
    try {
      expect(await (await fetch(`http://127.0.0.1:${srv.port}/v1/sandboxes`)).text()).toBe('true');
    } finally { srv.stop(true); }
  });

  test('a log line is not turned into a breadcrumb', async () => {
    console.log('[req] GET /v1/sandboxes/sbx_breadcrumb_marker 200 1ms org:org_marker');
    obs.captureException(new Error('boom-after-a-log-line'));
    await settle(obs);
    const e = parseItems().events.find((x) => x.exceptionValue === 'boom-after-a-log-line');
    expect(e).toBeDefined();
    expect(JSON.stringify(e!.raw.breadcrumbs ?? [])).not.toContain('sbx_breadcrumb_marker');
  });

  test('an error still ships with the context the caller passes', async () => {
    // apiOnError passes method, path, org and key itself, which is why the
    // request integration is not needed for a useful event.
    obs.captureException(new Error('boom-in-a-handler'), { method: 'GET', path: '/v1/sandboxes/sbx_x', orgId: 'org_ctx', apiKeyId: 'key_ctx' });
    await settle(obs);
    const e = parseItems().events.find((x) => x.exceptionValue === 'boom-in-a-handler');
    expect(e?.tags.orgId).toBe('org_ctx');
    expect(e?.extra.path).toBe('/v1/sandboxes/sbx_x');
  });

  test('with tracing on, the SDK defaults are kept', async () => {
    const script = `
      const o = await import('${import.meta.dir}/observability.ts');
      o.initObservability({ release: 'git:traced' });
      const S = await import('@sentry/bun');
      const c = S.getClient();
      console.log('NAMES=' + ['BunServer', 'Console'].filter((n) => c.getIntegrationByName(n)).join(','));
    `;
    const proc = Bun.spawn(['bun', '-e', script], {
      stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, PT_SENTRY_DSN: `http://x@127.0.0.1:${server.port}/1`, PT_SENTRY_TRACES_SAMPLE_RATE: '1' },
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(out).toContain('NAMES=BunServer,Console');
  });
});

// ─── Disabled / no-op path (fresh cold import, no DSN) ────────────────────────

describe('disabled when PT_SENTRY_DSN is unset', () => {
  test('init logs disabled and capture/flush are silent no-ops', async () => {
    const script = `
      delete process.env.PT_SENTRY_DSN;
      const o = await import('${import.meta.dir}/observability.ts');
      o.initObservability({ release: 'git:x' });
      o.captureException(new Error('should never ship'));
      await o.flushSentry();
      console.log('NOOP_OK');
    `;
    const proc = Bun.spawn(['bun', '-e', script], {
      stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, PT_SENTRY_DSN: '' },
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(out).toContain('[observability] disabled');
    expect(out).toContain('NOOP_OK');
    expect(proc.exitCode).toBe(0);
  });
});

// ─── The journal mirror: one line per event that leaves for Better Stack ─────

describe('every shipped event is mirrored to the journal, and only those', () => {
  const capture = async (fn: () => void) => {
    const lines: string[] = [];
    const real = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
      const s = String(chunk);
      if (s.startsWith('[observability] sent ')) lines.push(s);
      return real(chunk, ...rest);
    };
    try { fn(); await settle(obs); } finally { (process.stdout as any).write = real; }
    return lines;
  };

  test('an exception and an alert message each print one line that names them', async () => {
    const lines = await capture(() => {
      obs.captureException(new Error('mirror-marker-exc\nsecond line'));
      obs.captureMessage('mirror-marker-alert', 'warning', { alertKey: 'k_mirror' });
    });
    expect(lines.length).toBe(2);
    for (const l of lines) expect(l.trimEnd()).not.toContain('\n');
    expect(lines.some((l) => /^\[observability\] sent error: Error: mirror-marker-exc second line\n$/.test(l))).toBe(true);
    // An alert carries its stable fingerprint (captureMessage), and the line names it.
    expect(lines.some((l) => /^\[observability\] sent warning fp=alert-cron\/k_mirror\/home alertKey=k_mirror: mirror-marker-alert\n$/.test(l))).toBe(true);
    expect(parseItems().events).toHaveLength(2);           // and they were really sent
  });

  test('an alert groups by its key and region, not its message, whose numbers move', async () => {
    reset();
    await capture(() => {
      obs.captureMessage('runner jobs wait 449s for a runner at p90', 'warning', { alertKey: 'runner_queue_p90', region: 'eu-west' });
      obs.captureMessage('runner jobs wait 461s for a runner at p90', 'warning', { alertKey: 'runner_queue_p90', region: 'eu-west' });
      obs.captureMessage('runner jobs wait 452s for a runner at p90', 'warning', { alertKey: 'runner_queue_p90' });
    });
    const fps = parseItems().events.map((e) => e.raw.fingerprint);
    expect(fps).toEqual([
      ['alert-cron', 'runner_queue_p90', 'eu-west'],
      ['alert-cron', 'runner_queue_p90', 'eu-west'],
      ['alert-cron', 'runner_queue_p90', 'home'],
    ]);
  });

  test('an ignored network error prints nothing (the mirror sees only what is sent)', async () => {
    const lines = await capture(() => obs.captureException(new Error('dial failed: ECONNRESET')));
    expect(lines).toHaveLength(0);
    expect(parseItems().events).toHaveLength(0);
  });

  test('sentEventLine keeps the last exception and the stable fingerprint', () => {
    expect(obs.sentEventLine({ level: 'warning', fingerprint: ['db-read-only'],
      exception: { values: [{ type: 'Cause', value: 'inner' }, { type: 'PostgresError', value: 'read-only' }] } }))
      .toBe('[observability] sent warning fp=db-read-only: PostgresError: read-only');
  });
});
