// API keys bound to an app, so that a CI job holds one that can deploy one app and do nothing else.
//
// The scope token is `app:<id>` (singular, like `sandbox:<id>`): read the app and change it. `app:<id>:read` only reads
// it. A key may name several apps, and holds no other token.
//
// Such a key is held to OPEN below and to nothing else: the /v1 scope gate (server.ts) asks this file instead of grading
// the route, and scopeAllows (scopes.ts) knows no such token, so what else asks it refuses the key. A new route is
// closed to these keys until it is added here on purpose. appScope.full.int.test.ts asks it of every route there is.
import { requiredScope } from './scopes';

/** What a key may do with an app that it names. `write` includes `read`. */
export type AppGrant = 'read' | 'write';

/** The routes that are open to a key bound to an app, written as the router has them. `:id` is the app. */
export const OPEN: readonly (readonly [method: 'GET' | 'POST' | 'PATCH', path: string, needs: AppGrant])[] = [
  // The apps that the key names, and no other (api/apps.ts).
  ['GET', '/v1/apps', 'read'],
  ['GET', '/v1/apps/:id', 'read'],
  ['GET', '/v1/apps/:id/deployments', 'read'],
  ['GET', '/v1/apps/:id/deployments/:d', 'read'],
  ['GET', '/v1/apps/:id/deployments/:d/logs', 'read'],
  ['GET', '/v1/apps/:id/previews', 'read'],
  ['GET', '/v1/apps/:id/domains', 'read'],
  ['GET', '/v1/apps/:id/alerts', 'read'],
  ['GET', '/v1/apps/:id/traces', 'read'],
  ['GET', '/v1/apps/:id/traces/:trace', 'read'],
  ['GET', '/v1/apps/:id/metrics', 'read'],
  ['GET', '/v1/apps/:id/logs', 'read'],
  ['GET', '/v1/apps/:id/logs/search', 'read'],
  ['GET', '/v1/apps/:id/logs/summary', 'read'],
  ['GET', '/v1/apps/:id/requests', 'read'],
  ['GET', '/v1/apps/:id/telemetry', 'read'],
  ['GET', '/v1/apps/:id/vms/:vm/logs', 'read'],
  ['PATCH', '/v1/apps/:id', 'write'],
  ['POST', '/v1/apps/:id/deploy', 'write'],
  ['POST', '/v1/apps/:id/deployments/:d/cancel', 'write'],
  ['POST', '/v1/apps/:id/rollback', 'write'],
  ['POST', '/v1/apps/:id/previews/:number/deploy', 'write'],
  ['POST', '/v1/apps/:id/stop', 'write'],
  ['POST', '/v1/apps/:id/start', 'write'],
  ['POST', '/v1/apps/:id/restart', 'write'],
  ['POST', '/v1/apps/:id/exec', 'write'],
  ['POST', '/v1/apps/:id/vms/:vm/exec', 'write'],
  // Where the files of a deploy are uploaded to. The answer names no app, and holds nothing of the organization's.
  ['POST', '/v1/apps/static/presign', 'write'],
  ['POST', '/v1/templates/from-build/presign', 'write'],
];

/** The apps that a scope set binds its key to, by id, or null: it is no such key. */
export function scopedApps(scopes: unknown): ReadonlyMap<string, AppGrant> | null {
  if (!Array.isArray(scopes) || scopes.includes('*')) return null;
  const tokens = scopes.map(String).filter((s) => s.startsWith('app:'));
  if (!tokens.length) return null;
  const out = new Map<string, AppGrant>();
  for (const t of tokens) {
    // One that names no app opens nothing, and the key stays one that is bound.
    const [, id, read] = /^app:([A-Za-z0-9_-]+)(:read)?$/.exec(t) ?? [];
    if (id && (!read || !out.has(id))) out.set(id, read ? 'read' : 'write');
  }
  return out;
}

const segments = (path: string) => path.split('/');
const ROUTES = OPEN.map(([method, path, needs]) => ({ method, parts: segments(path), needs }));

/**
 * Why a key bound to `apps` may not make this request, or null when it may. The answer is the same whether the app that
 * is asked for exists or not.
 */
export function appKeyRefusal(apps: ReadonlyMap<string, AppGrant>, method: string, path: string): { error: string; code: string; required?: string } | null {
  const asked = segments(path), verb = method === 'HEAD' ? 'GET' : method;
  const route = ROUTES.find((r) => r.method === verb && r.parts.length === asked.length && r.parts.every((p, i) => (p.startsWith(':') ? asked[i] !== '' : p === asked[i]))
    // '/v1/apps/deployments' is not the app 'deployments'.
    && (!r.parts.includes(':id') || asked[r.parts.indexOf(':id')]!.startsWith('app_')));
  if (!route) {
    const { resource, action } = requiredScope(method, path);
    return { error: 'this API key is bound to an app, and this is not open to such a key', code: 'insufficient_scope', required: resource ? `${resource}:${action}` : '*' };
  }
  const at = route.parts.indexOf(':id'), id = at < 0 ? null : asked[at]!;
  if (id !== null && !apps.has(id)) return { error: 'this API key is not bound to this app', code: 'app_out_of_scope' };
  if (route.needs === 'read') return null;
  const may = id === null ? [...apps.values()].includes('write') : apps.get(id) === 'write';
  return may ? null : { error: 'this API key may only read the app it is bound to', code: 'insufficient_scope', required: `app:${id ?? '<id>'}` };
}
