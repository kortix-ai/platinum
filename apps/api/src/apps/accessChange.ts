// A change to who may open an app, on every control-plane process.
//
// The process that took the change drops the app's cached route and closes the
// sockets it holds (sandboxProxy.ts evictAppRoute). Any other one (the other
// blue-green colour, a second control plane) hears of it over dbWake.ts and
// judges the sockets it holds against the app as it is now. A notification is a
// hint and can be lost, or not exist at all behind a pooler: every process also
// judges its open app sockets on its own every few seconds
// (APP_ACCESS_SWEEP), and that is what bounds how long an old one can live.
import type * as DbWake from '../dbWake';
import { evictAppRoute, refreshAppAccess } from '../sandboxProxy';

const CHANNEL = 'pt_app_access';
/** Tells the other processes; unset until installAccessChangeWake (server.ts), and then only the sweep covers them. */
let tell: typeof DbWake.publishDbWake | null = null;

/** Call it once the change has committed. */
export function accessChanged(app: { id: string; slug: string }, reason: string): void {
  evictAppRoute(app, reason);
  tell?.(CHANNEL, { id: app.id, slug: app.slug });
}

/** Tell other processes of changes made here, and hear theirs. Handed dbWake.ts, so that the routes do not load a listener. */
export function installAccessChangeWake(wake: Pick<typeof DbWake, 'onDbWake' | 'publishDbWake'>): void {
  tell = wake.publishDbWake;
  wake.onDbWake(CHANNEL, (m) => {
    const { id, slug } = (m ?? {}) as { id?: unknown; slug?: unknown };
    if (typeof id !== 'string' || typeof slug !== 'string') return;
    refreshAppAccess({ id, slug }).catch((e: any) => console.warn(`[app-access] ${id}: open sockets not re-judged, the next sweep will: ${e?.message ?? e}`));
  });
}
