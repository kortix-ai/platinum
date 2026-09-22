// Unit tests for the OpenAPI auto-generator. Paths/methods/params/auth are
// 100% live-derived; the SUMMARIES display-name overlay is cosmetic with a
// generic fallback. Uses a SYNTHETIC Hono app so it exercises the generator logic
// deterministically without importing server.ts (whose boot fires background
// workers). Runs in CI with no DB. Coverage against the real app is guaranteed by
// construction (generation walks the live app.routes).
import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import { generateOpenApi, routeCoverage, liveOps } from './generate';
import { COMPONENTS, HEADER_PARAMS, RESPONSES } from './registry';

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
  expect(listQ).toEqual(expect.arrayContaining(['state', 'runtime']));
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

test('Shared Volume operations and schema disappear when the global beta gate is off', () => {
  const volumes = new Hono()
    .post('/', (c) => c.text('create'))
    .post('/:id/attach', (c) => c.text('attach'))
    .post('/:id/detach', (c) => c.text('detach'))
    .get('/:id/files', (c) => c.text('list'))
    .put('/:id/files', (c) => c.text('upload'))
    .post('/:id/files/presign', (c) => c.text('presign'));
  const app = new Hono()
    .post('/v1/sandboxes', (c) => c.text('create'))
    .route('/v1/volumes', volumes);
  const s = generateOpenApi(app, ['/v1/volumes/{id}/files'], { sharedVolumes: false }) as any;

  expect(s.paths['/v1/volumes/{id}/files']).toBeUndefined();
  expect(s.paths['/v1/volumes/{id}/files/presign']).toBeUndefined();
  const create = s.paths['/v1/volumes'].post.requestBody.content['application/json'].schema;
  expect(create.properties.type.enum).toEqual(['local']);
  const attach = s.paths['/v1/volumes/{id}/attach'].post.requestBody.content['application/json'].schema;
  expect(attach.properties.subpath).toBeUndefined();
  expect(attach.properties.mode).toBeUndefined();
  expect(s.components.schemas.VolumeAttachmentRequest.properties.read_only.enum).toEqual([false]);
  expect(s.components.schemas.VolumeAttachmentRequest.properties.sub_path.enum).toEqual(['']);
});

test('JuiceFS discovery is independently hidden while Local and object-FUSE Shared Volumes remain visible', () => {
  const volumes = new Hono()
    .post('/', (c) => c.text('create'))
    .post('/:id/resize', (c) => c.text('resize'))
    .post('/:id/usage/reconcile', (c) => c.text('reconcile'))
    .post('/:id/snapshots', (c) => c.text('checkpoint'))
    .post('/:id/snapshots/:snapshotId/restore', (c) => c.text('restore'))
    .post('/:id/attach', (c) => c.text('attach'))
    .post('/:id/detach', (c) => c.text('detach'));
  const operations = new Hono().get('/:id', (c) => c.text('operation'));
  const app = new Hono()
    .route('/v1/volumes', volumes)
    .route('/v1/volume-operations', operations);
  const s = generateOpenApi(app, ['/v1/volume-operations', '/v1/volumes/{id}/usage/reconcile'], { sharedVolumes: true, juicefsVolumes: false }) as any;

  expect(s.paths['/v1/volume-operations/{id}']).toBeUndefined();
  expect(s.paths['/v1/volumes/{id}/usage/reconcile']).toBeUndefined();
  const create = s.paths['/v1/volumes'].post;
  expect(create.requestBody.content['application/json'].schema.properties.driver.enum).toEqual(['local', 'object_fuse']);
  expect(create.requestBody.content['application/json'].schema.properties.inode_quota).toBeUndefined();
  expect(create.responses['200']).toBeUndefined();
  expect(create.responses['202']).toBeUndefined();
  expect(s.components.schemas.JuicefsVolumeOperation).toBeUndefined();
  expect(s.components.schemas.Volume.properties.driver.enum).toEqual(['local', 'object_fuse']);
  expect(s.components.schemas.Volume.properties.usage_inodes).toBeUndefined();
  expect(s.components.schemas.VolumeSnapshot.properties.logical_bytes).toBeUndefined();
  expect(s.components.schemas.VolumeSnapshot.properties.source_generation).toBeUndefined();
});

test('JuiceFS remains discoverable when object-FUSE Shared Volumes are disabled', () => {
  const volumes = new Hono()
    .post('/', (c) => c.text('create'))
    .post('/:id/attach', (c) => c.text('attach'));
  const s = generateOpenApi(new Hono().route('/v1/volumes', volumes), [], { sharedVolumes: false, juicefsVolumes: true }) as any;
  const create = s.paths['/v1/volumes'].post.requestBody.content['application/json'].schema;
  expect(create.properties.type.enum).toEqual(['local', 'shared']);
  expect(create.properties.driver.enum).toEqual(['local', 'juicefs']);
  expect(create.properties.inode_quota).toBeTruthy();
  expect(s.paths['/v1/volumes/{id}/attach'].post.requestBody.content['application/json'].schema.properties.mode).toBeTruthy();
  expect(s.components.schemas.Volume.properties.driver.enum).toEqual(['local', 'juicefs']);
});

test('JuiceFS Git discovery is independently hidden until its capability gate is enabled', () => {
  const volumes = new Hono().post('/:id/git/workspaces', (c) => c.text('workspace'));
  const git = new Hono()
    .get('/', (c) => c.text('projects'))
    .get('/:id', (c) => c.text('workspace'))
    .post('/:id/checkpoints', (c) => c.text('checkpoint'));
  const projects = new Hono().post('/:projectId/merge', (c) => c.text('merge')).post('/:projectId/usage/reconcile', (c) => c.text('usage')).delete('/:projectId', (c) => c.text('delete'));
  const app = new Hono().route('/v1/volumes', volumes).route('/v1/git-workspaces', git).route('/v1/git-projects', projects);
  const hidden = generateOpenApi(app, ['/v1/volumes/{id}/git', '/v1/git-workspaces', '/v1/git-projects'], { sharedVolumes: true, juicefsVolumes: true, juicefsGitWorkspaces: false }) as any;
  expect(hidden.paths['/v1/volumes/{id}/git/workspaces']).toBeUndefined();
  expect(hidden.paths['/v1/git-workspaces/{id}']).toBeUndefined();
  expect(hidden.paths['/v1/git-projects/{projectId}']).toBeUndefined();
  expect(hidden.components.schemas.JuicefsGitWorkspace).toBeUndefined();
  expect(hidden.components.schemas.JuicefsGitProjectDeleteResponse).toBeUndefined();

  const enabled = generateOpenApi(app, [], { sharedVolumes: true, juicefsVolumes: true, juicefsGitWorkspaces: true }) as any;
  expect(enabled.paths['/v1/volumes/{id}/git/workspaces'].post.responses['202'].content['application/json'].schema.$ref).toBe('#/components/schemas/JuicefsGitWorkspaceCreateResponse');
  expect(enabled.paths['/v1/git-workspaces/{id}/checkpoints'].post.parameters).toContainEqual(expect.objectContaining({ name: 'Idempotency-Key', in: 'header' }));
  expect(enabled.paths['/v1/git-projects/{projectId}/merge'].post.requestBody.content['application/json'].schema.required).toEqual(['source_branch', 'target_branch']);
  expect(enabled.paths['/v1/git-projects/{projectId}/usage/reconcile'].post.parameters).toContainEqual(expect.objectContaining({ name: 'Idempotency-Key', in: 'header' }));
  expect(enabled.paths['/v1/git-projects/{projectId}'].delete.parameters).toContainEqual(expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true, schema: expect.objectContaining({ minLength: 8, maxLength: 255 }) }));
  expect(enabled.paths['/v1/git-projects/{projectId}'].delete.responses['202'].content['application/json'].schema.$ref).toBe('#/components/schemas/JuicefsGitProjectDeleteResponse');
  expect(enabled.components.schemas.JuicefsGitOperation.properties.kind.enum).toEqual(expect.arrayContaining(['git_project_usage', 'git_project_delete']));
  expect(enabled.components.schemas.JuicefsGitProject.properties).not.toHaveProperty('remote');
  expect(enabled.components.schemas.JuicefsGitReadPending).toBeUndefined();
  for (const mode of ['status', 'diff', 'log', 'branches']) {
    const read = RESPONSES[`GET /v1/git-workspaces/{id}/${mode}`];
    expect(read?.['200']).toEqual({ $ref: '#/components/schemas/JuicefsGitRead' });
    expect(read?.['202']).toBeUndefined();
    expect(read?.['503']).toEqual({ $ref: '#/components/schemas/ApiError' });
  }
});

test('JuiceFS async operations advertise bounded polling and caller-owned idempotency keys', () => {
  expect(HEADER_PARAMS['POST /v1/volumes/{id}/usage/reconcile']).toContainEqual(expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: false, schema: expect.objectContaining({ minLength: 8, maxLength: 255 }) }));
  expect(HEADER_PARAMS['POST /v1/volumes/{id}/snapshots/{snapshotId}/restore']).toContainEqual(expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: false, schema: expect.objectContaining({ minLength: 8, maxLength: 255 }) }));
  expect(RESPONSES['GET /v1/volume-operations/{id}']?.['200']).toEqual({ $ref: '#/components/schemas/JuicefsVolumeOperation' });
  expect((COMPONENTS.JuicefsVolumeOperation as any)?.properties?.state).toMatchObject({ enum: expect.arrayContaining(['dispatched', 'succeeded', 'failed']) });
  expect((COMPONENTS.JuicefsVolumeOperation as any)?.properties?.kind).toMatchObject({ enum: expect.arrayContaining(['bootstrap', 'snapshot_delete']) });
  for (const operation of ['POST /v1/volumes/{id}/git/workspaces', 'POST /v1/git-workspaces/{id}/checkpoints', 'POST /v1/git-workspaces/{id}/restore', 'DELETE /v1/git-workspaces/{id}', 'POST /v1/git-projects/{projectId}/merge', 'POST /v1/git-projects/{projectId}/usage/reconcile', 'DELETE /v1/git-projects/{projectId}']) {
    expect(HEADER_PARAMS[operation]).toContainEqual(expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true, schema: expect.objectContaining({ minLength: 8, maxLength: 255 }) }));
  }
});

test('Local Volume snapshot operations advertise their asynchronous response', () => {
  for (const operation of [
    'POST /v1/volumes/{id}/snapshots',
    'POST /v1/volumes/{id}/snapshots/{snapshotId}/restore',
    'DELETE /v1/volumes/{id}/snapshots/{snapshotId}',
  ]) {
    expect(RESPONSES[operation]?.['202']).toBeDefined();
  }
});

test('clone and fork advertise explicit volume policies and their receipts', () => {
  const sandboxes = new Hono()
    .post('/:id/clone', (c) => c.text('clone'))
    .post('/:id/fork', (c) => c.text('fork'));
  const s = generateOpenApi(new Hono().route('/v1/sandboxes', sandboxes)) as any;
  const clone = s.paths['/v1/sandboxes/{id}/clone'].post;
  const fork = s.paths['/v1/sandboxes/{id}/fork'].post;
  expect(clone.requestBody.content['application/json'].schema.properties.volume_policy.enum).toEqual(['omit', 'reattach', 'clone']);
  expect(fork.requestBody.content['application/json'].schema.properties.volume_policy.enum).toEqual(['omit', 'reattach', 'clone']);
  expect(clone.responses['201'].content['application/json'].schema.$ref).toBe('#/components/schemas/SandboxCloneResult');
  expect(fork.responses['409'].content['application/json'].schema.$ref).toBe('#/components/schemas/VolumePolicyError');
});

test('VolumeSnapshot includes its asynchronous restoring and deleting states', () => {
  const restore = RESPONSES['POST /v1/volumes/{id}/snapshots/{snapshotId}/restore']?.['202'] as any;
  expect(restore.oneOf).toContainEqual({ $ref: '#/components/schemas/VolumeSnapshot' });
  expect(restore.oneOf).toContainEqual({ $ref: '#/components/schemas/JuicefsRestoreForkResponse' });
  const schema = COMPONENTS.VolumeSnapshot as any;
  expect(schema.properties.state.enum).toContain('restoring');
  expect(schema.properties.state.enum).toContain('deleting');
});

test('Shared Volume direct files declare streamed binary media, not JSON', () => {
  const volumes = new Hono()
    .put('/:id/files', (c) => c.text('uploaded'))
    .get('/:id/files/download', (c) => c.text('bytes'));
  const spec = generateOpenApi(new Hono().route('/v1/volumes', volumes)) as any;
  const upload = spec.paths['/v1/volumes/{id}/files'].put;
  expect(upload.requestBody.content['application/octet-stream'].schema).toMatchObject({ type: 'string', format: 'binary' });
  expect(upload.requestBody.content['application/json']).toBeUndefined();
  const download = spec.paths['/v1/volumes/{id}/files/download'].get;
  expect(download.responses['200'].content['application/octet-stream'].schema).toMatchObject({ type: 'string', format: 'binary' });
  expect(download.responses['200'].content['application/json']).toBeUndefined();
});

test('named volumes expose an exact case-insensitive lookup and download-only presign contract', () => {
  const volumes = new Hono()
    .get('/by-name', (c) => c.text('get by name'))
    .post('/:id/files/presign', (c) => c.text('presign'));
  const spec = generateOpenApi(new Hono().route('/v1/volumes', volumes)) as any;
  const byName = spec.paths['/v1/volumes/by-name'].get;
  expect(byName.parameters).toContainEqual(expect.objectContaining({ name: 'name', in: 'query', required: true }));
  expect(byName.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/Volume');
  const presign = spec.paths['/v1/volumes/{id}/files/presign'].post;
  expect(presign.requestBody.content['application/json'].schema.properties.operation.enum).toEqual(['download']);
  expect(presign.responses['200'].content['application/json'].schema.properties.operation.enum).toEqual(['download']);
});
