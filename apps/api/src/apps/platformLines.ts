// Our own lines in an app's saved log: what happened to the app beside what it printed. They are stored with it
// (telemetry/client.ts offer) where an installation has a store, and are nothing anywhere else. Saying one takes no
// time, waits for nothing and cannot fail.
//
// Only the control plane writes them: `source` tells them from the app's, whatever an app prints.
import { offer } from '../telemetry/client';
import type { LogRow } from '../telemetry/rows';

/**
 * `event`: which event it is, the same however often and by whoever it is said; a page shows each once. `vm`: the VM it
 * is about, if it is about one. What the app, its release or a host said has to be masked before it comes here (log.ts
 * storable).
 */
export function platformLine(app: { orgId: string; id: string }, event: string, text: string, o: { vm?: string | null; release?: number; level?: LogRow['level'] } = {}): void {
  offer('logs', [{
    org_id: app.orgId, app_id: app.id, ts: new Date().toISOString(), source: 'platform', event_key: event, level: o.level ?? 'info',
    ...(o.vm ? { sandbox_id: o.vm } : {}), ...(o.release === undefined ? {} : { release: o.release }), line: `platinum: ${text}`,
  }]);
}
