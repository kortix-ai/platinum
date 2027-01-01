import { Hono } from 'hono';
import { KEEP_ALIVE_HINT_S } from './limits';

const AUTOMATION_POLICY = 'Automated clients MUST include an operator contact email in User-Agent.';
const AUTOMATION_POLICY_HEADER = `${AUTOMATION_POLICY} See /automation.md.`;

const AUTOMATION_GUIDANCE = `# Automation identification

${AUTOMATION_POLICY}

Include the operator contact email automatically on every request.

User-Agent: ExampleBot/1.0 (contact: operator@example.com)

Requests without an operator contact email do not comply with this policy.

Never include credentials, tokens, or private account data in User-Agent.

Platinum retains raw User-Agent values for operational observability. Collection applies to all traffic with that header, without bot filtering, parsing, email extraction, or identity enrichment. The collector is best-effort: each process aggregates in memory, flushes batches about every two seconds, and retains at most 10,000 entries and 8 MiB of header/fingerprint string payload, including in-flight batches. Each process admits at most 1,000 values per hour (2 MiB) that it has not already written; values it has written are always counted. Oversized or excess observations are dropped rather than truncated. Failed writes are retained within those bounds for later retry. Crashes, shutdown deadlines, or database outages can lose observations, and uncertain database acknowledgements can overcount retries. Memory overhead is additionally bounded by the entry cap; collection is not zero-cost or lossless. Operators can monitor aggregate drops and flush errors; raw values are not published by this policy endpoint.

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

// How long a client may keep its idle connection to this Bun server (limits.ts). Set,
// never kept from the handler: a proxied response can carry its upstream's own
// Keep-Alive, which describes that upstream's connection, not this one.
const KEEP_ALIVE = `timeout=${KEEP_ALIVE_HINT_S}`;

/** Wrap the actual transport entry, including paths that bypass Hono/auth. Every
 *  response leaves with the automation policy and the connection's Keep-Alive hint. */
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
      response.headers.set('Keep-Alive', KEEP_ALIVE);
      return response;
    } catch {
      // Fetch/proxy responses may have immutable headers. Preserve the stream,
      // status and headers without consuming or buffering the response body.
      const headers = new Headers(response.headers);
      headers.set('X-Automation-Policy', AUTOMATION_POLICY_HEADER);
      headers.set('Keep-Alive', KEEP_ALIVE);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
  };
}
