// The Apps reference (openapi/apps.ts) against the source of the routes, and that none of it is in the public spec.
// What the routes answer is held to it by the integration tests (apps/documented.ts, api/apps.openapi.int.test.ts).
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { appsRoute } from '../api/apps';
import { onHostedFleet } from '../publicUrl';
import { appsOverlay, FIELDS, OPERATIONS } from './apps';
import { generateOpenApi, liveOps } from './generate';

const src = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const server = src('server.ts'), routes = src('api/apps.ts');
/** As server.ts mounts them. */
const withApps = () => {
  const app = new Hono<any>().get('/v1/other', (c) => c.json({}));
  for (const [, method, path] of server.matchAll(/^app\.(get|post)\('(\/v1\/apps\/[^']+)'/gm)) (app as any)[method!](path!, (c: any) => c.text(''));
  return app.route('/v1/apps', appsRoute);
};
const uniq = (xs: Iterable<string>) => [...new Set(xs)].sort();

test('every route is in the reference, and nothing else is', () => {
  expect(liveOps(withApps()).map((o) => `${o.method} ${o.path}`).filter((o) => o.includes('/v1/apps')).sort()).toEqual(Object.keys(OPERATIONS).sort());
});

test('every error code and query parameter of the routes is in the reference, and none that is gone', () => {
  const documented = uniq(Object.values(OPERATIONS).flatMap((op) => Object.values(op.answers).flatMap((a) => a.codes ?? [])));
  const said = uniq([...routes.matchAll(/code: '([a-z_]+)'/g), ...routes.matchAll(/AccessRefused\('([a-z_]+)'/g), ...src('apps/domains.ts').matchAll(/\bno\('([a-z_]+)'/g), ...src('apps/git.ts').matchAll(/GitSourceError\(\d+, '([a-z_]+)'/g)].map((m) => m[1]!));
  expect(said.length).toBeGreaterThan(20);
  expect(said.filter((c) => !documented.includes(c))).toEqual([]);
  const shared = ['server.ts', 'apiOnError.ts', 'jsonBodyCap.ts', 'imageTag.ts', 'buildContextKey.ts'].map(src).join('\n');
  expect(documented.filter((c) => !said.includes(c) && !shared.includes(`'${c}'`))).toEqual([]);
  expect(uniq(Object.values(OPERATIONS).flatMap((op) => Object.keys(op.query ?? {})))).toEqual(uniq([...routes.matchAll(/c\.req\.query\('(\w+)'\)/g)].map((m) => m[1]!)));
});

test('every field a request takes says what it is for', () => {
  const taken: string[] = [], silent: string[] = [];
  const see = (props: Record<string, any>, prefix = '') => { for (const [k, p] of Object.entries(props)) { taken.push(prefix + k); if (!p.description) silent.push(prefix + k); } };
  for (const op of Object.values(appsOverlay().operations)) {
    const body = (op as any).requestBody?.content['application/json'].schema;
    if (!body) continue;
    see(body.properties);
    for (const kind of body.properties.source?.oneOf ?? []) see(kind.properties, 'source.');
  }
  expect({ silent: uniq(silent), gone: Object.keys(FIELDS).filter((f) => !taken.includes(f)) }).toEqual({ silent: [], gone: [] });
});

test('the document is whole: limits come from the routes, every reference leads somewhere, every write says how it fails', () => {
  const doc = generateOpenApi(withApps(), [], appsOverlay()) as any, text = JSON.stringify(doc);
  const create = doc.paths['/v1/apps'].post;
  const body = create.requestBody.content['application/json'].schema;
  expect(body.required).toEqual(['slug', 'port']);
  expect(body.properties.port).toMatchObject({ type: 'integer', minimum: 1, maximum: 65535 });
  expect(body.properties.runtime_env.additionalProperties.properties.value).toMatchObject({ type: 'string', maxLength: 65536 });
  expect(body.properties.source.oneOf.map((k: any) => k.properties.kind.const)).toEqual(['image', 'source', 'git']);
  expect(doc.components.schemas.App.properties.source).toMatchObject({ $ref: '#/components/schemas/AppSource' });
  for (const [, ref] of text.matchAll(/"\$ref":"#\/components\/schemas\/(\w+)"/g)) expect([ref, ref! in doc.components.schemas]).toEqual([ref, true]);
  expect(text).not.toContain('$defs');
  for (const [key, op] of Object.entries(OPERATIONS)) {
    expect([key, Object.keys(op.answers).some((s) => s[0] === '2'), Object.keys(op.answers).filter((s) => s[0] === '4').length > 0]).toEqual([key, true, true]);
    if (!op.unsigned) expect([key, ['401', '403', '404'].every((s) => s in op.answers), !op.body || '400' in op.answers]).toEqual([key, true, true]);
  }
  expect(doc.paths['/v1/apps/{id}/git-push'].post.security).toEqual([]);
  // Start and restart pass on a refusal of the VM's API, whose codes are not in the list; no other operation does.
  const vmBusy = { error: 'the app could not be started: it is stopping', code: 'sandbox_not_startable', state: 'stopping' };
  expect(OPERATIONS['POST /v1/apps/{id}/start']!.answers[409]!.body.safeParse(vmBusy).success).toBe(true);
  expect(OPERATIONS['POST /v1/apps/{id}/stop']!.answers[409]!.body.safeParse(vmBusy).success).toBe(false);
});

// ── the public spec ──
const HIDDEN = ['/v1/apps', '/v1/templates/from-git'];
test('the public spec is what it was without Apps, and the committed one names none of it', () => {
  const before = generateOpenApi(new Hono<any>().get('/v1/other', (c) => c.json({})), HIDDEN);
  expect(JSON.stringify(generateOpenApi(withApps(), HIDDEN))).toBe(JSON.stringify(before));
  const names = Object.keys(appsOverlay().components);
  expect(names).toContain('AppDeployment');
  const codegen = readFileSync(join(import.meta.dir, '../../openapi.codegen.json'), 'utf8');
  for (const text of [codegen, JSON.stringify(before)]) {
    expect(text).not.toContain('/v1/apps');
    expect(names.filter((n) => text.includes(`"${n}"`))).toEqual([]);
  }
});

test('server.ts hides Apps outside any flag, and shows them only through openApiWithApps', () => {
  const start = server.indexOf('const hiddenApiPrefixes = ');
  expect(server.slice(start, server.indexOf('\n];', start))).toMatch(/^ {2}'\/v1\/apps', '\/v1\/templates\/from-git',$/m);
  expect(server).toContain('if (onHostedFleet() || !cfgBool(K.APPS_ENABLED)) return null;');
  expect(server.match(/appsOverlay\(\)/g)).toHaveLength(1);
  // The file a deploy writes is the public one.
  expect(server).toContain('bootOpenApiJSON = JSON.stringify(generateOpenApi(app, hiddenApiPrefixes()), null, 2);');
});

const env = { PT_PUBLIC_API_URL: process.env.PT_PUBLIC_API_URL, PT_PRODUCTION: process.env.PT_PRODUCTION };
afterEach(() => { for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
test('every platinum.dev control plane is on the hosted fleet, and in doubt so is any other', () => {
  for (const [url, production, hosted] of [
    ['https://api.platinum.dev', '1', true], ['https://api-dev.platinum.dev', '0', true], ['https://api-staging.platinum.dev', undefined, true], ['https://us-east.api.platinum.dev', undefined, true],
    ['https://API.Platinum.dev/', '1', true], [undefined, '1', true], ['not a url', undefined, true], ['   ', '1', true],
    [undefined, undefined, false], [undefined, '0', false], ['http://localhost:3121', undefined, false], ['http://127.0.0.1:3000', '0', false], ['https://sandboxes.example.com', '1', false], ['https://notplatinum.dev', '1', false],
  ] as const) {
    for (const [k, v] of [['PT_PUBLIC_API_URL', url], ['PT_PRODUCTION', production]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    expect([url, production, onHostedFleet()]).toEqual([url, production, hosted]);
  }
});
