// API keys bound to an app, so that a CI job holds one that can deploy one app and do nothing else.
//
// The scope token is `app:<id>` (singular, like `sandbox:<id>`): read the app and change it. `app:<id>:read` only reads
// it. A key may name several apps, and holds no other token (scopes.ts normalizeScopes). apps/keys.ts turns a slug into
// the id, and revokes the key when its last app is deleted.
//
// Such a key is held to OPEN below and to nothing else: the /v1 scope gate (server.ts) asks this file instead of grading
// the route, and scopeAllows (scopes.ts) knows no such token, so what else asks it refuses the key. A new route is
// closed to these keys until it is added here on purpose. appScope.full.int.test.ts asks it of every route there is.
import type { AppSource } from './apps/schema';
import { requiredScope, scopeAllows } from './scopes';

/** What a key may do with an app that it names. `write` includes `read`. */
export type AppGrant = 'read' | 'write';

/** The routes that are open to a key bound to an app, written as the router has them. `:id` is the app. */
export const OPEN: readonly (readonly [method: 'GET' | 'POST' | 'PATCH', path: string, needs: AppGrant])[] = [
  // Which organization it is of, and nothing about who made it (api/auth.ts).
  ['GET', '/v1/auth/me', 'read'],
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

type Caller = { scopes?: string[] | null };

/** Whether this caller may change an app: any session, a key with apps:write, or one bound to this app that may. */
export const mayChangeApp = ({ scopes }: Caller, id: string): boolean =>
  !Array.isArray(scopes) || scopeAllows(scopes, 'apps', 'write') || scopedApps(scopes)?.get(id) === 'write';

/** Whether this caller is shown the values of an app's variables. A key that only reads the app gets their names. */
export const seesValues = ({ scopes }: Caller, id: string): boolean => {
  const bound = scopedApps(scopes);
  return !bound || bound.get(id) === 'write';
};

/**
 * What a key bound to an app may edit of it. Not here, so refused: who may open the app, and its previews, which are apps
 * of their own. A field that is new is refused as well, until it is added on purpose. `volumes` only as they are already
 * (apps/volumes.ts keepsVolumes).
 */
const EDITS = new Set([
  'name', 'source', 'port', 'runtime_env', 'build_env', 'env_mode', 'health_path', 'health_allow_auth', 'release_cmd', 'start_cmd', 'ports',
  'auto_deploy', 'cpu', 'ram_mb', 'disk_gb', 'sleep_after_minutes', 'replicas', 'volumes',
]);
/** Why such a key may not make this edit, or null. */
export function editRefusal({ scopes }: Caller, edit: object) {
  const field = scopedApps(scopes) && Object.keys(edit).find((k) => !EDITS.has(k));
  return field ? { error: `an API key bound to an app cannot change its ${field}`, code: 'insufficient_scope', required: 'apps:write', field } : null;
}

/**
 * Why such a key may not have the app built from `next`, or null. A connection to a git host is the organization's, and
 * opens more than one repository. So the key uses the one that the app has, for the repository that the app has it for.
 * A repository that needs none, or a token that the key sends itself, is its to choose; `restored`: the token is one
 * that an earlier release had.
 */
export function sourceOutOfScope({ scopes }: Caller, was: AppSource, next: AppSource, restored = false) {
  if (!scopedApps(scopes) || next.kind !== 'git' || !(next.connection_id || (restored && next.token_enc))) return null;
  const same = was.kind === 'git' && was.repo === next.repo && (next.connection_id ?? null) === (was.connection_id ?? null);
  return same ? null : { error: 'an API key bound to an app can use a stored git connection only for the repository that the app has it for', code: 'insufficient_scope', required: 'apps:write' };
}
