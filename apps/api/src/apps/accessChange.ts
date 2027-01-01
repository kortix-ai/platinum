// A change to who may open an app, to what serves it, or to a custom domain it
// is reached by, on every control-plane process.
//
// The process that took the change drops the cached route and closes the sockets
// it holds (sandboxProxy.ts evictAppRoute, evictCustomDomainRoute). Any other one (the other
// blue-green colour, a second control plane) hears of it over dbWake.ts and
// judges the sockets it holds against the app as it is now. A notification is a
// hint and can be lost, or not exist at all behind a pooler: every process also
// judges its open app sockets on its own every few seconds
// (APP_ACCESS_SWEEP), and that is what bounds how long an old one can live.
import type * as DbWake from '../dbWake';
import { evictAppRoute, evictCustomDomainRoute, refreshAppAccess, refreshCustomDomain } from '../sandboxProxy';
import { forgetAppRoute, onAppRouteChanged } from '../previewRouteCache';
import { registerDomainRouteEvictor } from './domains';

const CHANNEL = 'pt_app_access';
/** What serves an app changed, and nothing about who may open it: its sockets stay as they are. */
const ROUTE_CHANNEL = 'pt_app_route';
/** Tells the other processes; unset until installAccessChangeWake (server.ts), and then only the sweep covers them. */
let tell: typeof DbWake.publishDbWake | null = null;

/** Call it once the change has committed. `rule`: the app's from now on (accessRule), unless it was deleted. */
export function accessChanged(app: { id: string; slug: string }, reason: string, rule?: string): void {
  evictAppRoute(app, reason, rule);
  tell?.(CHANNEL, { id: app.id, slug: app.slug });
}

// A custom domain verified, deleted or suspended (apps/domains.ts evictDomainRoute).
registerDomainRouteEvictor((hostname, appId) => {
  evictCustomDomainRoute(hostname, appId);
  tell?.(CHANNEL, { hostname });
});

/** Tell other processes of changes made here, and hear theirs. Handed dbWake.ts, so that the routes do not load a listener. */
export function installAccessChangeWake(wake: Pick<typeof DbWake, 'onDbWake' | 'publishDbWake'>): void {
  tell = wake.publishDbWake;
  onAppRouteChanged((app) => tell?.(ROUTE_CHANNEL, app));
  wake.onDbWake(ROUTE_CHANNEL, (m) => {
    const { id, slug } = (m ?? {}) as { id?: unknown; slug?: unknown };
    if (typeof id === 'string' && typeof slug === 'string') forgetAppRoute({ id, slug });
  });
  wake.onDbWake(CHANNEL, (m) => {
    const { id, slug, hostname } = (m ?? {}) as { id?: unknown; slug?: unknown; hostname?: unknown };
    if (typeof hostname === 'string') {
      refreshCustomDomain(hostname).catch((e: any) => console.warn(`[app-access] ${hostname}: open sockets not re-judged, the next sweep will: ${e?.message ?? e}`));
      return;
    }
    if (typeof id !== 'string' || typeof slug !== 'string') return;
    refreshAppAccess({ id, slug }).catch((e: any) => console.warn(`[app-access] ${id}: open sockets not re-judged, the next sweep will: ${e?.message ?? e}`));
  });
}
