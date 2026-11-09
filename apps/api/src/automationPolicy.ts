import { Hono } from 'hono';

export const AUTOMATION_POLICY = 'Automated clients MUST include their configured operator email in User-Agent.';
const AUTOMATION_POLICY_HEADER = `${AUTOMATION_POLICY} See /automation.md.`;

export const AUTOMATION_GUIDANCE = `# Automation identification

${AUTOMATION_POLICY}

Configure the operator contact once in the client and send it automatically on every request.

User-Agent: ExampleBot/1.0 (contact: operator@example.com)

Use the email the operator has configured for this automation. If no contact is configured, configure it before making automated requests.

Platinum retains raw User-Agent values for operational observability. Collection applies to all traffic with that header, without bot filtering, parsing, email extraction, or identity enrichment. The collector is best-effort: each process aggregates in memory, flushes batches about every two seconds, and retains at most 10,000 entries and 8 MiB of header/fingerprint string payload, including in-flight batches. Oversized or excess observations are dropped rather than truncated. Failed writes are retained within those bounds for later retry. Crashes, shutdown deadlines, or database outages can lose observations, and uncertain database acknowledgements can overcount retries. Memory overhead is additionally bounded by the entry cap; collection is not zero-cost or lossless. Operators can monitor aggregate drops and flush errors; raw values are not published by this policy endpoint.

Counts describe collected observations, not exact global request totals: web ingress can coalesce repeated identical User-Agent values briefly before forwarding them. The API observes each incoming header once, including the web telemetry request itself. Missing headers do not produce a fabricated value.
`;

// Public routes never read a request body. Telemetry is captured once by the
// same ingress collector as every other request, not again in this handler.
export const automationRoute = new Hono()
  .get('/automation.md', (c) => c.text(AUTOMATION_GUIDANCE, 200, {
    'content-type': 'text/markdown; charset=utf-8',
    'cache-control': 'public, max-age=300',
  }))
  .post('/telemetry/user-agent', (c) => c.body(null, 204));

/** Wrap the actual transport entry, including paths that bypass Hono/auth. */
export function automationIngress<S>(
  observe: (raw: string | null) => void,
  handle: (request: Request, server: S) => Response | undefined | Promise<Response | undefined>,
) {
  return async (request: Request, server: S): Promise<Response | undefined> => {
    observe(request.headers.get('user-agent'));
    const response = await handle(request, server);
    // Undefined is a successful Bun WebSocket upgrade; leave it untouched.
    if (!response) return response;
    try {
      response.headers.set('X-Automation-Policy', AUTOMATION_POLICY_HEADER);
      return response;
    } catch {
      // Fetch/proxy responses may have immutable headers. Preserve the stream,
      // status and headers without consuming or buffering the response body.
      const headers = new Headers(response.headers);
      headers.set('X-Automation-Policy', AUTOMATION_POLICY_HEADER);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
  };
}
