// The browser template is built through the real /from-image route, and what
// that route stores is what the warm-snapshot baker reads: a stateful template
// whose capture condition is the CDP probe and whose builder runs with the
// browser's environment. A field the route drops or renames would leave every
// browser create booting cold, with nothing failing.
// Run: `bun test src/browsers/template.test.ts`
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

const inserted: any[] = [];

// One ready host answers every execute(), and no name collides (as in templates.untagged-image.test.ts).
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
    insert: () => ({ values: async (v: any) => { inserted.push(v); }, onConflictDoUpdate: () => ({}) }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async () => 'cmd_test',
  policyFor: () => ({}),
}));

const { templatesRoute } = await import('../api/templates');
const { apiOnError } = await import('../apiOnError');
const { STEEL_TEMPLATE, STEEL_TEMPLATE_BUILD, STEEL_ENV, cdpProbeCmd } = await import('./steel');

test('the browser template is stored stateful, captured once Chromium answers, with the browser environment', async () => {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_admin', apiKeyId: null }); await next(); });
  app.route('/', templatesRoute);
  app.onError(apiOnError);
  const res = await app.request('/from-image', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(STEEL_TEMPLATE_BUILD),
  });
  expect(res.status).toBeLessThan(300);
  const row = inserted.find((v) => v.name === STEEL_TEMPLATE);
  expect(row).toBeDefined();
  expect(row.orgId).toBeNull();
  expect(row.capture).toBe('stateful');
  expect(row.captureCondition).toEqual({ cmd: cdpProbeCmd(2)[2], timeoutSec: 300 });
  expect(row.captureEnv).toEqual(STEEL_ENV);
  // The baker runs the condition as `sh -c <cmd>` with a 5 s exec timeout: one probe must answer inside it.
  expect(row.captureCondition.cmd).toContain('const end=Date.now()+2000;');
});
