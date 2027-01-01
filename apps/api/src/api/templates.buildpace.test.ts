// Build starts per org are paced (BUILD_START_PACE): the build quota counts
// only ready and building rows and a cancel flips a build to failed, so a
// build→cancel loop wrote a template row and a host command per round with
// nothing to stop it. The DB is a stub: these are statements about what the
// routes admit.
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

let inserts = 0;
let collisionFor: string | null = null;
mock.module('../db/client', () => {
  const chain = () => {
    const b: any = {
      from() { return b; }, where() { return b; }, orderBy() { return b; }, leftJoin() { return b; },
      limit() { return b; }, offset() { return b; },
      then(res: any, rej: any) {
        const rows = collisionFor ? [{ id: 'tpl_existing', name: collisionFor, state: 'ready', orgId: 'org_a' }] : [];
        return Promise.resolve(rows).then(res, rej);
      },
    };
    return b;
  };
  const db = {
    execute: async () => [{ count: 0, id: 'host_test', region: 'fr-par', state: 'ready' }],
    select: () => chain(),
    insert: () => ({ values: async () => { inserts++; } }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
  };
  return { db, sql: {}, url: '' };
});
const commands: string[] = [];
mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (c: { op: string }) => { commands.push(c.op); return 'cmd_test'; },
  policyFor: () => ({}),
}));
const realGate = await import('../billingGate');
mock.module('../billingGate', () => ({ ...realGate, creditGateBlockReason: async () => null }));

const { templatesRoute, BUILD_START_PACE } = await import('./templates');
const { apiOnError } = await import('../apiOnError');

let currentAuth: any = { role: 'org', orgId: 'org_a', apiKeyId: 'key_a' };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', templatesRoute);
app.onError(apiOnError);
const post = (path: string, body: unknown) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const as = async <T>(auth: any, fn: () => Promise<T>): Promise<T> => {
  const prev = currentAuth; currentAuth = auth;
  try { return await fn(); } finally { currentAuth = prev; }
};

test('the pace is above the busiest org on prod (21 templates in an hour) and still a bound', () => {
  expect(BUILD_START_PACE.burst).toBe(30);
  expect(BUILD_START_PACE.ratePerS).toBe(1 / 20);
  expect(BUILD_START_PACE.burst + BUILD_START_PACE.ratePerS * 3600).toBeGreaterThan(21 * 5);
});

test('30 builds start at once; the 31st, on any build path, is a 429 with Retry-After and writes nothing', async () => {
  // Refusals before the insert spend nothing: a bad body, and a dedup onto an
  // existing template of the same name.
  for (let i = 0; i < 40; i++) expect((await post('/from-spec', { name: 'BAD NAME', base_image: 'node:20' })).status).toBe(400);
  collisionFor = 'dup';
  for (let i = 0; i < 40; i++) {
    const r = await post('/from-spec', { name: 'dup', base_image: 'node:20' });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).existing).toBe(true);
  }
  collisionFor = null;
  expect(inserts).toBe(0);

  for (let i = 0; i < 30; i++) {
    expect((await post('/from-spec', { name: `s-${i}`, base_image: 'node:20' })).status).toBe(202);
  }
  expect(inserts).toBe(30);
  expect(commands.length).toBe(30);

  const refused: Array<[string, unknown]> = [
    ['/from-spec', { name: 's-x', base_image: 'node:20' }],
    ['/from-image', { name: 'i-x', image: 'node:20' }],
    ['/from-build', { name: 'b-x', context_s3_key: 'build-contexts/x.tar.gz' }],
    ['/from-git', { name: 'g-x', repo: 'https://example.com/r.git' }],
    ['/from-patch', { name: 'p-x', source_template_name: 'src', files: [{ s3_key: 'build-contexts/x', guest_path: '/opt/x' }] }],
    ['/tpl_parent/derive', { name: 'seed-x' }],
  ];
  for (const [path, body] of refused) {
    const r = await post(path, body);
    expect(r.status).toBe(429);
    const retry = Number(r.headers.get('retry-after'));
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(20);
    const b = await r.json() as any;
    expect(b.code).toBe('rate_limited');
    expect(b.retry_after_s).toBe(retry);
  }
  expect(inserts).toBe(30);
  expect(commands.length).toBe(30);
});

test('another org and an admin are not held by org_a\'s pace', async () => {
  await as({ role: 'org', orgId: 'org_b', apiKeyId: 'key_b' }, async () => {
    expect((await post('/from-spec', { name: 'other', base_image: 'node:20' })).status).toBe(202);
  });
  await as({ role: 'admin', orgId: 'org_a', apiKeyId: null }, async () => {
    for (let i = 0; i < 5; i++) expect((await post('/from-spec', { name: `adm-${i}`, base_image: 'node:20' })).status).toBe(202);
  });
});
