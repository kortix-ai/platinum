// Every /v1/apps route is described (registry.ts), or is on this list with a reason. The routes are read off the
// routers that server.ts mounts, so one that is added without a description fails here.
// The public /openapi.json leaves all of them out (server.ts hiddenApiPrefixes); the SDKs' types are made from them.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESPONSES } from './registry';

const LATER = 'not described yet';
const NOT_DESCRIBED: Record<string, string> = {
  'GET /v1/apps/github/callback': 'the page a browser is sent back to after it connected GitHub: no client calls it',
  'POST /v1/apps/{id}/git-push': 'called by the git host, which signs it in place of a key',
  'POST /v1/apps/static/presign': LATER,
  'GET /v1/apps/deployments': LATER,
  'POST /v1/apps/connections': LATER,
  'GET /v1/apps/connections': LATER,
  'DELETE /v1/apps/connections/{cid}': LATER,
  'GET /v1/apps/connections/{cid}/repos': LATER,
  'GET /v1/apps/github/install': LATER,
  'POST /v1/apps/{id}/deploy': LATER,
  'GET /v1/apps/{id}/deployments': LATER,
  'GET /v1/apps/{id}/deployments/{d}': LATER,
  'GET /v1/apps/{id}/deployments/{d}/logs': LATER,
  'POST /v1/apps/{id}/deployments/{d}/cancel': LATER,
  'POST /v1/apps/{id}/rollback': LATER,
  'POST /v1/apps/{id}/domains': LATER,
  'GET /v1/apps/{id}/domains': LATER,
  'POST /v1/apps/{id}/domains/{did}/verify': LATER,
  'DELETE /v1/apps/{id}/domains/{did}': LATER,
  'POST /v1/apps/{id}/stop': LATER,
  'POST /v1/apps/{id}/start': LATER,
  'POST /v1/apps/{id}/restart': LATER,
};

/** "METHOD /v1/apps/…" of all that server.ts serves there, by a router or by itself. */
async function served(): Promise<string[]> {
  const server = readFileSync(join(import.meta.dir, '../server.ts'), 'utf8');
  const found = [...server.matchAll(/^app\.(get|post|put|patch|delete)\('(\/v1\/apps[^']*)'/gm)].map(([, method, path]) => ({ method: method!, path: path! }));
  for (const [, at, name] of server.matchAll(/^app\.route\('(\/v1\/apps[^']*)', (\w+)\)/gm)) {
    const from = server.match(new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from '\\./([^']+)'`))?.[1];
    expect(from, `where server.ts has ${name} from`).toBeTruthy();
    for (const r of (await import(`../${from}`))[name!].routes) found.push({ method: r.method, path: at + (r.path === '/' ? '' : r.path) });
  }
  return [...new Set(found.filter((r) => r.method !== 'ALL').map((r) => `${r.method.toUpperCase()} ${r.path.replace(/:(\w+)/g, '{$1}')}`))].sort();
}

test('every /v1/apps route is described, or is left out for a reason', async () => {
  const routes = await served();
  // It does see the routes of each router, and those server.ts serves by itself.
  expect(routes).toEqual(expect.arrayContaining(['POST /v1/apps', 'GET /v1/apps/{id}/alerts', 'POST /v1/apps/{id}/git-push']));
  expect(routes.filter((r) => !(r in RESPONSES) && !(r in NOT_DESCRIBED))).toEqual([]);
  // And neither tells of a route that is gone.
  const told = [...Object.keys(RESPONSES).filter((r) => / \/v1\/apps(\/|$)/.test(r)), ...Object.keys(NOT_DESCRIBED)];
  expect(told.filter((r) => !routes.includes(r))).toEqual([]);
});
