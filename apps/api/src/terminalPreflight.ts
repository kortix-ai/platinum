// The /terminal answers that must come BEFORE the WebSocket upgrade.
//
// server.ts serves the upgrade ahead of app.fetch(), and it used to upgrade
// first and look at the sandbox afterwards, in websocket.open. So every refusal
// arrived as a 101 followed by a close frame — which a browser reports as a
// connection that opened and then crashed — and a plain GET got a 500. Worse,
// a missing sandbox closed 1011 'no sandbox' while another org's closed 1008
// 'forbidden', which told a caller which ids exist. These are the HTTP answers
// the Hono route (api/sandboxes.ts) already gives, in its order.
import { runtimeRefusal } from './runtimeGate';
import { sealedRefusal } from './browsers/sealedSandbox';

/** `sealed`: the sandbox runs a browser that holds a sealed profile's state (browsers/sealedSandbox.ts). */
export type TerminalRow = { orgId: string; state: string; runtime: string | null; deletedAt: Date | string | null; sealed?: boolean };

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The size a caller's window has, as `?rows=50&cols=180`, for the host to pass on. A guest that does not know it, and a side that is not named, starts at 80x24. */
export function terminalSize(asked: URLSearchParams): string | Response {
  const size = new URLSearchParams();
  for (const side of ['rows', 'cols']) {
    const n = asked.get(side);
    if (n === null) continue;
    if (!/^\d{1,4}$/.test(n) || +n < 1 || +n > 1000) return json(400, { error: `${side} must be a whole number from 1 to 1000`, code: 'bad_request' });
    size.set(side, String(+n));
  }
  return size.size ? `?${size}` : '';
}

export function terminalPreflight(
  sandboxId: string,
  sbx: TerminalRow | undefined,
  auth: { role: string; orgId: string | null | undefined },
  upgradeHeader: string | null,
): Response | null {
  // Another org's sandbox is indistinguishable from a missing one.
  if (!sbx || sbx.deletedAt || (auth.role !== 'admin' && sbx.orgId !== auth.orgId)) {
    return json(404, { error: 'sandbox not found', code: 'sandbox_not_found' });
  }
  const refusal = runtimeRefusal(`/${sandboxId}/terminal`, sbx.runtime);
  if (refusal) return json(refusal.status, refusal.body);
  // A sealed browser's sandbox: no shell, for any key (the Hono route's gate says the same).
  if (sbx.sealed === true) {
    const sealed = sealedRefusal('an interactive terminal');
    return json(sealed.status, sealed.body);
  }
  if (sbx.state !== 'running') {
    return json(409, { error: 'sandbox not running', code: 'sandbox_not_running', state: sbx.state });
  }
  if (upgradeHeader?.toLowerCase() !== 'websocket') {
    return json(426, { error: 'use websocket upgrade', code: 'upgrade_required' });
  }
  return null;
}
