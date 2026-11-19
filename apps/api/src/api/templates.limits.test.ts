// Input bounds on the template routes:
//   - GET /?limit=abc used parseInt → NaN, and drizzle drops a NaN LIMIT/OFFSET,
//     so the list returned the whole catalogue;
//   - ready_cmd / entrypoint had no max on from-image, from-spec, from-build and
//     PATCH (prod max: 41 and 914 characters);
//   - POST /from-patch was the one build path that skipped the credit gate.
// The DB is a stub: these are statements about what reaches it.
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

const selects: Array<{ limit?: number; offset?: number }> = [];
mock.module('../db/client', () => {
  const chain = () => {
    const st: { limit?: number; offset?: number } = {};
    selects.push(st);
    const b: any = {
      from() { return b; }, where() { return b; }, orderBy() { return b; }, leftJoin() { return b; }, $dynamic() { return b; },
      limit(n: number) { st.limit = n; return b; },
      offset(n: number) { st.offset = n; return b; },
      then(res: any, rej: any) { return Promise.resolve([]).then(res, rej); },
    };
    return b;
  };
  const db = {
    execute: async () => [{ count: 0, id: 'host_test', region: 'fr-par', state: 'ready' }],
    select: () => chain(),
    insert: () => ({ values: async () => undefined, onConflictDoUpdate: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
  };
  return { db, sql: {}, url: '' };
});
mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async () => 'cmd_test',
  policyFor: () => ({}),
}));
let gateReason: null | 'insufficient_credits' | 'org_deleted' = null;
const gateCalls: string[] = [];
const realGate = await import('../billingGate');
mock.module('../billingGate', () => ({
  ...realGate,
  creditGateBlockReason: async (orgId: string) => { gateCalls.push(orgId); return gateReason; },
}));

const { templatesRoute, TEMPLATE_CMD_MAX } = await import('./templates');
const { apiOnError } = await import('../apiOnError');

let currentAuth: any = { role: 'org', orgId: 'org_test', apiKeyId: 'key_test' };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', templatesRoute);
app.onError(apiOnError);

const send = (method: string, path: string, body?: unknown) => app.request(path, {
  method, headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

// ── item: limit/offset parse ────────────────────────────────────────────────
test('GET / with a non-numeric limit/offset keeps the default LIMIT 50 OFFSET 0', async () => {
  for (const q of ['?limit=abc&offset=xyz', '?limit=&offset=', '?limit=NaN&offset=Infinity']) {
    selects.length = 0;
    const r = await send('GET', `/${q}`);
    expect(r.status).toBe(200);
    expect(selects[0]).toEqual({ limit: 50, offset: 0 });
  }
});

test('GET / with no limit, offset or paginated reads every visible template (no LIMIT)', async () => {
  for (const q of ['', '?name=pt-base']) {
    selects.length = 0;
    expect((await send('GET', `/${q}`)).status).toBe(200);
    expect(selects[0]).toEqual({});
  }
  selects.length = 0;
  expect((await send('GET', '/?paginated=true')).status).toBe(200);
  expect(selects[0]).toEqual({ limit: 50, offset: 0 });
});

test('GET / clamps limit to 1..200 and offset to >= 0, as before', async () => {
  const cases: Array<[string, { limit: number; offset: number }]> = [
    ['?limit=0', { limit: 1, offset: 0 }], ['?limit=-7&offset=-3', { limit: 1, offset: 0 }],
    ['?limit=5000', { limit: 200, offset: 0 }], ['?limit=1e9', { limit: 200, offset: 0 }],
    ['?limit=25&offset=40', { limit: 25, offset: 40 }], ['?limit=12.9', { limit: 12, offset: 0 }],
    ['?offset=99999999999999999999', { limit: 50, offset: 2_000_000_000 }],
  ];
  for (const [q, want] of cases) {
    selects.length = 0;
    expect((await send('GET', `/${q}`)).status).toBe(200);
    expect(selects[0]).toEqual(want);
  }
});

// ── item: ready_cmd / entrypoint max ───────────────────────────────────────
const LONG = 'x'.repeat(TEMPLATE_CMD_MAX + 1);
const MAXED = 'x'.repeat(TEMPLATE_CMD_MAX);

test('the cap sits far above prod use (914 / 41 characters)', () => {
  expect(TEMPLATE_CMD_MAX).toBe(16_384);
});

test('PATCH refuses an over-long ready_cmd or entrypoint with the route 400', async () => {
  for (const field of ['ready_cmd', 'entrypoint']) {
    const r = await send('PATCH', '/tpl_x', { [field]: LONG });
    expect(r.status).toBe(400);
    const b = await r.json() as any;
    expect(b.code).toBe('bad_request');
    expect(b.error).toContain(field);
    // At the cap it is accepted by validation (the stub then has no such template).
    const ok = await send('PATCH', '/tpl_x', { [field]: MAXED });
    expect(ok.status).toBe(404);
    // null still clears the field.
    expect((await send('PATCH', '/tpl_x', { [field]: null })).status).toBe(404);
  }
});

test('from-image / from-spec / from-build refuse an over-long ready_cmd or entrypoint', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['/from-image', { name: 'img-a', image: 'node:20', entrypoint: LONG }],
    ['/from-spec', { name: 'spec-a', base_image: 'node:20', entrypoint: LONG }],
    ['/from-spec', { name: 'spec-a', base_image: 'node:20', ready_cmd: LONG }],
    ['/from-build', { name: 'build-a', context_s3_key: 'build-contexts/x.tar.gz', entrypoint: LONG }],
  ];
  for (const [path, body] of cases) {
    const r = await send('POST', path, body);
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).code).toBe('bad_request');
  }
  // At the cap, validation passes and the build is queued.
  expect((await send('POST', '/from-spec', { name: 'spec-b', base_image: 'node:20', entrypoint: MAXED, ready_cmd: MAXED })).status).toBe(202);
});

// ── item: from-patch credit gate ───────────────────────────────────────────
const PATCH_BODY = { name: 'patched', source_template_name: 'src', files: [{ s3_key: 'build-contexts/x', guest_path: '/opt/x' }] };

test('from-patch refuses a broke org exactly like from-build (402 insufficient_credits)', async () => {
  gateReason = 'insufficient_credits';
  try {
    const r = await send('POST', '/from-patch', PATCH_BODY);
    expect(r.status).toBe(402);
    expect(await r.json()).toEqual({ error: 'insufficient credits — add credits to build templates', code: 'insufficient_credits' });
    const b = await send('POST', '/from-build', { name: 'build-a', context_s3_key: 'build-contexts/x.tar.gz' });
    expect(b.status).toBe(402);
    gateReason = 'org_deleted';
    expect((await send('POST', '/from-patch', PATCH_BODY)).status).toBe(410);
  } finally { gateReason = null; }
});

test('from-patch: the gate runs before the body is parsed or the source is looked up; admins skip it', async () => {
  gateCalls.length = 0;
  const r = await send('POST', '/from-patch', PATCH_BODY);
  expect(r.status).toBe(404);   // the stub has no source template
  expect(((await r.json()) as any).code).toBe('source_not_found');
  expect(gateCalls).toEqual(['org_test']);

  gateCalls.length = 0;
  currentAuth = { role: 'admin', orgId: 'org_test', apiKeyId: null };
  try {
    gateReason = 'insufficient_credits';
    expect((await send('POST', '/from-patch', PATCH_BODY)).status).toBe(404);
    expect(gateCalls).toEqual([]);
  } finally { gateReason = null; currentAuth = { role: 'org', orgId: 'org_test', apiKeyId: 'key_test' }; }

  const src = await Bun.file(new URL('./templates.ts', import.meta.url)).text();
  const route = src.slice(src.indexOf(".post('/from-patch'"), src.indexOf(".post('/:id/prepare'"));
  expect(route.indexOf('buildCreditGate(c, auth)')).toBeGreaterThan(0);
  expect(route.indexOf('buildCreditGate(c, auth)')).toBeLessThan(route.indexOf('.parse(await c.req.json())'));
});

// ── item: version, capture_condition, capture_env and step-list bounds ──────
// Only the 8 MiB /v1 body cap bounded these. Prod maxima: version 19
// characters, capture_condition 152 bytes, capture_env 197 bytes, build_spec
// 661,388 bytes.
const asAdmin = async <T>(fn: () => Promise<T>): Promise<T> => {
  const prev = currentAuth;
  currentAuth = { role: 'admin', orgId: 'org_test', apiKeyId: null };
  try { return await fn(); } finally { currentAuth = prev; }
};
const expect400 = async (r: Response, field: string) => {
  expect(r.status).toBe(400);
  const b = await r.json() as any;
  expect(b.code).toBe('bad_request');
  expect(b.error).toContain(field);
};

test('from-image and from-spec refuse a version over 64 characters, as PATCH does', async () => {
  await expect400(await send('POST', '/from-image', { name: 'img-v', image: 'node:20', version: 'v'.repeat(65) }), 'version');
  await expect400(await send('POST', '/from-spec', { name: 'spec-v', base_image: 'node:20', version: 'v'.repeat(65) }), 'version');
  expect((await send('POST', '/from-spec', { name: 'spec-v', base_image: 'node:20', version: '1.'.repeat(32) })).status).toBe(202);
});

test('every route that takes capture_condition holds cmd to 16 KiB and the probe path to 2 KiB', async () => {
  const longCmd = { cmd: 'x'.repeat(TEMPLATE_CMD_MAX + 1) };
  const longPath = { http: { port: 8080, path: '/' + 'p'.repeat(2048) } };
  for (const cond of [longCmd, longPath]) {
    await expect400(await send('POST', '/from-image', { name: 'img-c', image: 'node:20', captureCondition: cond }), 'captureCondition');
    await expect400(await send('POST', '/from-build', { name: 'build-c', context_s3_key: 'build-contexts/x.tar.gz', capture_condition: cond }), 'capture_condition');
    await expect400(await send('POST', '/tpl_parent/derive', { name: 'seed-c', capture_condition: cond }), 'capture_condition');
    await asAdmin(async () => expect400(await send('POST', '/', {
      name: 'reg-c', kernelPath: '/k', rootfsPath: '/r', captureCondition: cond,
    }), 'captureCondition'));
  }
  // At the bounds the body validates (the stub then has no parent to derive from).
  const atCap = { cmd: 'x'.repeat(TEMPLATE_CMD_MAX), http: { port: 8080, path: '/' + 'p'.repeat(2047) } };
  expect((await send('POST', '/tpl_parent/derive', { name: 'seed-c', capture_condition: atCap })).status).toBe(404);
});

test('every route that takes capture_env holds it to 256 names, 256-char names, 16 KiB values, 64 KiB in all', async () => {
  const many = Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`K${i}`, 'v']));
  const longKey = { ['k'.repeat(257)]: 'v' };
  const longValue = { A: 'v'.repeat(16_385) };
  const bigTotal = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`K${i}`, 'v'.repeat(16_000)]));
  for (const env of [many, longKey, longValue, bigTotal]) {
    await expect400(await send('POST', '/from-image', { name: 'img-e', image: 'node:20', capture_env: env }), 'capture_env');
    await expect400(await send('POST', '/from-build', { name: 'build-e', context_s3_key: 'build-contexts/x.tar.gz', capture_env: env }), 'capture_env');
    await expect400(await send('POST', '/tpl_parent/derive', { name: 'seed-e', capture_env: env }), 'capture_env');
    await asAdmin(async () => expect400(await send('POST', '/', {
      name: 'reg-e', kernelPath: '/k', rootfsPath: '/r', captureEnv: env,
    }), 'captureEnv'));
  }
  // 256 names, a 256-char name and a 16 KiB value, under 64 KiB in all: accepted.
  const fine = { ...Object.fromEntries(Array.from({ length: 254 }, (_, i) => [`K${i}`, 'v'])), ['k'.repeat(256)]: 'v', BIG: 'v'.repeat(16_384) };
  expect((await send('POST', '/tpl_parent/derive', { name: 'seed-e', capture_env: fine })).status).toBe(404);
});

test('from-spec refuses a step list over 2 MiB in all; a large one under it builds', async () => {
  const chunk = 'x'.repeat(700_000);
  const over = [{ op: 'run', cmd: chunk }, { op: 'run', cmd: chunk }, { op: 'run', cmd: chunk }, { op: 'run', cmd: chunk }];
  const r = await send('POST', '/from-spec', { name: 'spec-s', base_image: 'node:20', steps: over });
  await expect400(r, 'steps');
  expect((await send('POST', '/from-spec', { name: 'spec-s', base_image: 'node:20', steps: over.slice(0, 2) })).status).toBe(202);
});
