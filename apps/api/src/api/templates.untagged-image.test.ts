// An untagged image is :latest, and the build refuses it like any floating tag.
//
// pickBuildHost read the tag as `image.split(':')[1]`: undefined for `alpine`,
// so an untagged image skipped the guard and built an implicit :latest (prod
// 2026-11-17: `{"image":{"base_image":"alpine","steps":[]}}` answered 201), and
// `5000/img` for `localhost:5000/img`, so a registry port passed as a pin. The
// tag is now read by imageTag.ts. /from-image and /from-spec qualify the ref
// first (bare `python` -> docker.io/library/python), and a tagged ref still
// builds under its qualified name.
// Run: `bun test src/api/templates.untagged-image.test.ts`
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

const enqueued: any[] = [];

// Same DB stub as templates.contextkey.test.ts: one ready host answers every
// execute(), and no name collides.
mock.module('../db/client', () => {
  const row = { count: 0, id: 'host_test', region: 'fr-par', state: 'ready' };
  const selectChain: any = {
    from() { return this; },
    where() { return this; },
    limit() { return Promise.resolve([]); },
  };
  const db = {
    execute: async () => [row],
    select: () => selectChain,
    insert: () => ({ values: async () => undefined, onConflictDoUpdate: () => ({}) }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (args: any) => { enqueued.push(args); return 'cmd_test'; },
  policyFor: () => ({}),
}));

const { templatesRoute } = await import('./templates');
const { apiOnError } = await import('../apiOnError');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: c.req.header('x-org') ?? 'org_a', apiKeyId: 'key_test' });
  await next();
});
app.route('/', templatesRoute);
app.onError(apiOnError);

// One org per build, so the build-start pace never answers instead.
let n = 0;
async function post(path: string, body: Record<string, unknown>) {
  enqueued.length = 0;
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-org': `org_untagged_${++n}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) as any, payload: enqueued[0]?.payload };
}
const fromImage = (image: string) => post('/from-image', { name: `img-${n + 1}`, image });
const fromSpec = (base_image: string) => post('/from-spec', { name: `spec-${n + 1}`, base_image });

test('from-image: an untagged image is refused as :latest, and nothing reaches a host', async () => {
  const r = await fromImage('alpine');
  expect(r.status).toBe(400);
  expect(r.json).toEqual({
    error: 'image tag must be pinned: "docker.io/library/alpine" has no tag, so it builds :latest, which moves. Pin a tag like alpine:3.20, or a @sha256 digest',
    code: 'floating_tag_rejected',
    rejected: 'docker.io/library/alpine',
  });
  expect(r.payload).toBeUndefined();
});

test('from-image and from-spec: a registry port is not a tag', async () => {
  for (const [via, image] of [['image', 'localhost:5000/img'], ['spec', 'registry.io:443/x/y'], ['spec', 'oven/bun']] as const) {
    const r = await (via === 'image' ? fromImage(image) : fromSpec(image));
    expect({ via, image, status: r.status, code: r.json.code }).toEqual({ via, image, status: 400, code: 'floating_tag_rejected' });
    expect(r.payload).toBeUndefined();
  }
});

test('floating tags are still refused, after a registry port too', async () => {
  for (const image of ['alpine:latest', 'node:LTS', 'registry.io:443/x/y:edge']) {
    const r = await fromImage(image);
    expect({ image, status: r.status, code: r.json.code }).toEqual({ image, status: 400, code: 'floating_tag_rejected' });
  }
});

test('pinned refs build under their qualified name: a tag, a tag after a port, a digest', async () => {
  const digest = 'ghcr.io/org/app@sha256:' + 'a'.repeat(64);
  for (const [image, built] of [
    ['alpine:3.20', 'docker.io/library/alpine:3.20'],
    ['oven/bun:1.2', 'docker.io/oven/bun:1.2'],
    ['localhost:5000/img:v1', 'localhost:5000/img:v1'],
    ['registry.io:443/x/y:1.2', 'registry.io:443/x/y:1.2'],
    [digest, digest],
  ]) {
    const r = await fromImage(image!);
    expect({ image, status: r.status }).toEqual({ image, status: 202 });
    expect(r.payload?.image).toBe(built);
  }
  const s = await fromSpec('python:3.12-slim');
  expect(s.status).toBe(202);
  expect(s.payload?.baseImage).toBe('docker.io/library/python:3.12-slim');
});
