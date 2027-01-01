// Unit tests for the OpenAPI auto-generator. Paths/methods/params/auth are
// 100% live-derived; the SUMMARIES display-name overlay is cosmetic with a
// generic fallback. Uses a SYNTHETIC Hono app so it exercises the generator logic
// deterministically without importing server.ts (whose boot fires background
// workers). Runs in CI with no DB. Coverage against the real app is guaranteed by
// construction (generation walks the live app.routes).
import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import { generateOpenApi, routeCoverage, liveOps, SUMMARIES } from './generate';
import { REQUEST_BODIES, RESPONSES, QUERY_PARAMS } from './registry';
import { DEPRECATED_VOLUME_OPERATIONS } from '../vol/publicApi';

function makeApp() {
  const sandboxes = new Hono()
    .get('/', (c) => c.text('list'))
    .post('/', (c) => c.text('create'))
    .get('/:id', (c) => c.text('get'))
    .post('/:id/exec', (c) => c.text('exec'))
    .get('/:id/files', (c) => c.text('files'))               // files sub-tag
    .get('/:id/files/stat', (c) => c.text('stat'))
    .post('/:id/filesystem', (c) => c.text('fsx'))           // NOT files (prefix boundary)
    .get('/:id/logs/*', (c) => c.text('logs'))               // wildcard -> {path}
    .get('/num/:id{[0-9]+}', (c) => c.text('num'));          // regex-constrained param
  const templates = new Hono().post('/:id/materialize', (c) => c.text('materialize'));
  const hosts = new Hono().post('/:id/heartbeat', (c) => c.text('hb'));
  return new Hono()
    .get('/health', (c) => c.text('ok'))
    .get('/install.sh', (c) => c.text('#!/bin/sh'))          // static asset — excluded
    .get('/docs/:slug{.+\\.md}', (c) => c.text('doc'))       // docs — excluded
    .use('/v1/*', (_c, next) => next())                      // middleware (ALL) — skipped
    .route('/v1/sandboxes', sandboxes)
    .route('/v1/templates', templates)
    .route('/internal/hosts', hosts);
}

test('liveOps: real methods only; :param -> {param}; wildcard; regex stripped; middleware + static skipped', () => {
  const set = new Set(liveOps(makeApp()).map((o) => `${o.method} ${o.path}`));
  expect(set.has('GET /health')).toBe(true);
  expect(set.has('POST /v1/sandboxes')).toBe(true);
  expect(set.has('GET /v1/sandboxes/{id}')).toBe(true);
  expect(set.has('POST /v1/sandboxes/{id}/exec')).toBe(true);
  expect(set.has('GET /v1/sandboxes/{id}/logs/{path}')).toBe(true);   // wildcard
  expect(set.has('GET /v1/sandboxes/num/{id}')).toBe(true);           // regex stripped to {id}
  expect(set.has('POST /v1/templates/{id}/materialize')).toBe(true);
  expect(set.has('POST /internal/hosts/{id}/heartbeat')).toBe(true);
  expect([...set].some((k) => k.startsWith('ALL'))).toBe(false);      // no middleware
  expect([...set].some((k) => k.includes('install.sh') || k.includes('/docs'))).toBe(false); // no static
});

test('100% auto: every route present with tags/operationId/params/security/responses — no hand-authored input', () => {
  const spec = generateOpenApi(makeApp()) as any;
  const exec = spec.paths['/v1/sandboxes/{id}/exec'].post;
  expect(exec.operationId).toBeTruthy();
  expect(exec.tags).toEqual(['sandboxes']);
  expect(exec.security).toEqual([{ bearerAuth: [] }]);
  expect(exec.responses['200']).toBeTruthy();
  expect(exec.responses['401']).toBeTruthy();
  expect(spec.paths['/v1/sandboxes/{id}'].get.parameters[0]).toMatchObject({ name: 'id', in: 'path', required: true });
  expect(spec.paths['/v1/sandboxes/num/{id}'].get.parameters[0].name).toBe('id');      // no regex leak
  // non-API excluded
  const paths = Object.keys(spec.paths);
  expect(paths).not.toContain('/install.sh');
  expect(paths.some((p) => p.startsWith('/docs'))).toBe(false);
  expect(paths.some((p) => /\[0-9\]|\{id\[/.test(p))).toBe(false);
  // fixed meta (config, not hand-authored ops)
  expect(spec.openapi).toBe('3.1.0');
  expect(spec.info.title).toBe('Platinum API');
  expect(spec.servers[0].url).toBeTruthy();
  expect(spec.components.securitySchemes.bearerAuth).toEqual({ type: 'http', scheme: 'bearer' });
});

test('files sub-tag: /files* carved out of sandboxes; prefix boundary respected; summary overlay + fallback', () => {
  const spec = generateOpenApi(makeApp()) as any;
  expect(spec.paths['/v1/sandboxes/{id}/files'].get.tags).toEqual(['files']);
  expect(spec.paths['/v1/sandboxes/{id}/files/stat'].get.tags).toEqual(['files']);
  expect(spec.paths['/v1/sandboxes/{id}/filesystem'].post.tags).toEqual(['sandboxes']); // no false prefix match
  // verified route gets the curated display name
  expect(spec.paths['/v1/sandboxes/{id}/files'].get.summary).toBe('Download a file (raw bytes)');
  // route with no overlay entry falls back to the generic summary
  expect(spec.paths['/v1/sandboxes/{id}/filesystem'].post.summary).toBe('POST /v1/sandboxes/{id}/filesystem');
});

test('public route (/health) has no bearer security + ops tag', () => {
  const g = generateOpenApi(makeApp()) as any;
  expect(g.paths['/health'].get.security).toBeUndefined();
  expect(g.paths['/health'].get.tags).toEqual(['ops']);
});

test('what a signature or a key of its own opens is not said to take an API key; the routes beside it do', () => {
  const app = new Hono().post('/v1/apps/:id/git-push', (c) => c.text('')).post('/v1/apps/:id/deploy-hook/run', (c) => c.text('')).post('/v1/apps/:id/deploy-hook', (c) => c.text(''));
  const op = (path: string) => (generateOpenApi(app).paths as any)[`/v1/apps/{id}/${path}`].post;
  expect([op('git-push').security, op('deploy-hook/run').security, op('deploy-hook').security]).toEqual([[], [], [{ bearerAuth: [] }]]);
  expect(op('git-push').parameters.find((p: any) => p.in === 'header' && p.required)?.name).toBe('X-Hub-Signature-256');
});

test('routeCoverage lists every operation', () => {
  const cov = routeCoverage(makeApp());
  expect(cov.total).toBeGreaterThan(6);
  expect(cov.operations).toContain('POST /v1/sandboxes/{id}/exec');
  expect(cov.operations).toContain('POST /v1/templates/{id}/materialize');
});

test('registry overlay: request bodies, typed responses, query params, components', () => {
  const s = generateOpenApi(makeApp()) as any;

  // list: the filters the SDKs expose are declared, so a consumer generating
  // a client from this spec gets the same surface the hand-written ones have.
  const listQ = s.paths['/v1/sandboxes'].get.parameters.filter((p: any) => p.in === 'query').map((p: any) => p.name);
  expect(listQ).toEqual(expect.arrayContaining(['state', 'runtime', 'name']));
  const listed = s.paths['/v1/sandboxes'].get.responses;
  expect(listed['200'].content['application/json'].schema.oneOf.map((o: any) => o.type)).toEqual(['object', 'array']);
  expect(listed['400'].content['application/json'].schema.$ref).toBe('#/components/schemas/ApiError');
  expect(s.components.schemas.SandboxState?.properties?.runtime ?? s.components.schemas.Sandbox?.properties?.runtime).toBeTruthy();

  // request body from the registry (curated create)
  const create = s.paths['/v1/sandboxes'].post;
  expect(create.requestBody.content['application/json'].schema.properties.template).toBeTruthy();
  // typed response by $ref, not a bare 200:OK
  expect(create.responses['201'].content['application/json'].schema.$ref).toBe('#/components/schemas/SandboxCreated');
  // query params merged in alongside path params
  const cq = create.parameters.filter((p: any) => p.in === 'query').map((p: any) => p.name);
  expect(cq).toEqual(['wait_for_state', 'wait_timeout_ms']);

  // exec: body + ExecResponse
  const exec = s.paths['/v1/sandboxes/{id}/exec'].post;
  expect(exec.requestBody.content['application/json'].schema.properties.cmd).toBeTruthy();
  expect(exec.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/ExecResponse');

  // get: SandboxState; path param preserved, no query
  const get = s.paths['/v1/sandboxes/{id}'].get;
  expect(get.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/SandboxState');
  expect(get.parameters[0]).toMatchObject({ name: 'id', in: 'path' });

  const materialize = s.paths['/v1/templates/{id}/materialize'].post;
  expect(materialize.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/TemplateMaterialization');
  expect(materialize.responses['404'].content['application/json'].schema.$ref).toBe('#/components/schemas/ApiError');
  expect(materialize.responses['409'].content['application/json'].schema.$ref).toBe('#/components/schemas/ApiError');

  // components emitted
  expect(s.components.schemas.SandboxState).toBeTruthy();
  expect(s.components.schemas.ExecResult).toBeTruthy();
  expect(s.components.schemas.ApiError.required).toEqual(['error', 'code']);

  // public route still typed but unsecured
  expect(s.paths['/health'].get.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/Health');
  expect(s.paths['/health'].get.responses['401']).toBeUndefined();
});

test('registry overlay degrades gracefully: unregistered op keeps generic 200 + no body', () => {
  const s = generateOpenApi(makeApp()) as any;
  const fsx = s.paths['/v1/sandboxes/{id}/filesystem'].post; // no registry entry
  expect(fsx.requestBody).toBeUndefined();
  expect(fsx.responses['200']).toEqual({ description: 'OK' });
});

test('clone and fork advertise their receipts', () => {
  const sandboxes = new Hono()
    .post('/:id/clone', (c) => c.text('clone'))
    .post('/:id/fork', (c) => c.text('fork'));
  const s = generateOpenApi(new Hono().route('/v1/sandboxes', sandboxes)) as any;
  const clone = s.paths['/v1/sandboxes/{id}/clone'].post;
  const fork = s.paths['/v1/sandboxes/{id}/fork'].post;
  expect(clone.requestBody.content['application/json'].schema.properties).toHaveProperty('snapshot_id');
  expect(clone.responses['201'].content['application/json'].schema.$ref).toBe('#/components/schemas/SandboxCloneResult');
  expect(fork.responses['201'].content['application/json'].schema.$ref).toBe('#/components/schemas/SandboxForkResult');
});

test('a wildcard handler emits the operations the registry names for it, with their bodies', () => {
  const inference = new Hono().get('/models', (c) => c.text('m')).all('/*', (c) => c.text('proxy'));
  const spec = generateOpenApi(new Hono().route('/v1/inference', inference)) as any;
  const op = spec.paths['/v1/inference/chat/completions']?.post;
  expect(op).toBeDefined();
  expect(op.tags).toEqual(['inference']);
  expect(op.requestBody.content['application/json'].schema).toEqual({ $ref: '#/components/schemas/ChatCompletionRequest' });
  expect(op.responses['200'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/ChatCompletion' });
  // Without the wildcard route the operation is not emitted.
  const bare = generateOpenApi(new Hono().route('/v1/inference', new Hono().get('/models', (c) => c.text('m')))) as any;
  expect(bare.paths['/v1/inference/chat/completions']).toBeUndefined();
  // Hidden prefixes still hide it.
  expect((generateOpenApi(new Hono().route('/v1/inference', inference), ['/v1/inference']) as any).paths['/v1/inference/chat/completions']).toBeUndefined();
});

test('every operation the public reference shows has a title, not its bare path', () => {
  // What the docs site leaves out (apps/web/lib/openapi.ts) and what the control plane never names (server.ts hiddenApiPrefixes).
  // Any other /v1 operation is a page there, titled by SUMMARIES or else by "METHOD /path".
  const hidden = new RegExp([
    '^/v1/(admin|auth|gpu|capacity|runtimes|browser-captcha|browser-recordings|public|referrals|web-bot-auth|apps)(/|$)',
    '^/v1/billing/(?!(usage|events|volume-usage|limits|user-limits|user-limits/{userId}|auto-topup)$)',
    '^/v1/sandboxes/{id}/(migrate|layout)$', '^/v1/templates/from-git$',
  ].map((r) => r.replace(/[{}]/g, '\\$&')).join('|'));
  const shown = [...new Set([REQUEST_BODIES, RESPONSES, QUERY_PARAMS].flatMap((m) => Object.keys(m)))]
    .filter((op) => op.includes(' /v1/') && !hidden.test(op.split(' ')[1]!) && !(op in DEPRECATED_VOLUME_OPERATIONS));
  expect(shown).toEqual(expect.arrayContaining(['POST /v1/volumes/{v}/convert', 'POST /v1/workers/{name}/versions']));
  expect(shown.filter((op) => !SUMMARIES[op]).sort()).toEqual([]);
});

test('only the schemas of the operations shown: a hidden namespace is not told of by its schemas', () => {
  const app = new Hono()
    .route('/v1/apps', new Hono().get('/:id/previews', (c) => c.text('p')).get('/:id/alerts', (c) => c.text('a')))
    .route('/v1/sandboxes', new Hono().get('/:id', (c) => c.text('get')).post('/', (c) => c.text('create')));
  const schemas = (hidden: string[]) => Object.keys((generateOpenApi(app, hidden) as any).components.schemas);
  // AppPullRequest is named by AppPreviews alone, not by an operation.
  expect(schemas([])).toEqual(expect.arrayContaining(['AppAlert', 'AppPreviews', 'AppPullRequest', 'SandboxState']));
  const shown = schemas(['/v1/apps']);
  expect(shown.filter((name) => name.startsWith('App'))).toEqual([]);
  expect(shown).toEqual(expect.arrayContaining(['SandboxState', 'SandboxCreated', 'SecretAttach']));
  // Each one that is named is there.
  for (const [, name] of JSON.stringify(generateOpenApi(app, ['/v1/apps'])).matchAll(/"#\/components\/schemas\/([^"]+)"/g)) expect(shown).toContain(name!);
});
