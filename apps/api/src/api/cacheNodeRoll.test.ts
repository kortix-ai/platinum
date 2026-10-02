import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { cacheNodeRollRoutes, cacheRollLane } from './cacheNodeRoll';

function rig(options: { role?: string; state?: string; marker?: string; token?: string; githubStatus?: number; auditFails?: boolean; lookup?: any[] } = {}) {
  const calls: { url: string; init: any }[] = [];
  const audits: any[] = [];
  let reads = 0;
  const route = cacheNodeRollRoutes({
    findNode: async () => { reads++; return options.state === 'missing' ? undefined : { state: options.state ?? 'ready' }; },
    audit: async (_c, _id, data) => { if (options.auditFails) throw new Error('audit unavailable'); audits.push(data); },
    env: () => ({ PT_SENTRY_ENV: options.marker ?? 'production', PT_GH_TOKEN: options.token ?? 'test-token' }),
    request: (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return init.method === 'POST' ? new Response(null, { status: options.githubStatus ?? 204 }) : Response.json({ workflow_runs: options.lookup ?? [] });
    }) as typeof fetch,
  });
  const app = new Hono();
  app.onError((_e, c) => c.json({ error: 'failed' }, 500));
  app.use('*', async (c, next) => { c.set('auth' as never, { role: options.role ?? 'admin' } as never); await next(); });
  app.route('/v1/admin', route);
  return { app, calls, audits, reads: () => reads };
}
const post = (app: Hono) => app.request('/v1/admin/cache-nodes/node-1/roll', { method: 'POST' });
const correlation = '12345678-1234-1234-1234-123456789abc';
const statusPath = `/v1/admin/cache-nodes/node-1/rolls/${correlation}`;

describe('cache-node deployment admission and receipts', () => {
  test('maps every release lane and fails closed on unknown environments', () => {
    expect(cacheRollLane('dev')).toEqual({ ref: 'main', environment: 'Development' });
    expect(cacheRollLane('staging')?.ref).toBe('staging');
    expect(cacheRollLane('production')?.ref).toBe('prod');
    expect(cacheRollLane(undefined)).toBeNull();
    expect(cacheRollLane('local')).toBeNull();
  });
  test('non-admin cannot dispatch or read deployment receipts', async () => {
    const r = rig({ role: 'member' });
    expect((await post(r.app)).status).toBe(403);
    expect((await r.app.request(statusPath)).status).toBe(403);
    expect(r.reads()).toBe(0); expect(r.calls).toHaveLength(0);
  });
  test('dispatches only the registered ID into its own lane, audits intent, returns pending', async () => {
    const r = rig(); const response = await post(r.app); const data = await response.json() as any;
    expect(response.status).toBe(202); expect(data.state).toBe('dispatched');
    expect(JSON.parse(r.calls[0].init.body)).toEqual({ ref: 'prod', inputs: { environment: 'Production', node_id: 'node-1', roll_token: data.correlation } });
    expect(r.audits[0].correlation).toBe(data.correlation);
  });
  test('missing, disabled and draining nodes cannot trigger SSH work', async () => {
    for (const state of ['missing', 'disabled', 'draining']) {
      const r = rig({ state }); expect((await post(r.app)).status).toBe(state === 'missing' ? 404 : 409); expect(r.calls).toHaveLength(0);
    }
  });
  test('missing credentials, unknown lanes and audit failure prevent dispatch', async () => {
    for (const options of [{ token: '' }, { marker: 'local' }, { auditFails: true }]) {
      const r = rig(options); expect((await post(r.app)).status).toBe(options.auditFails ? 500 : 503); expect(r.calls).toHaveLength(0);
    }
  });
  test('GitHub failure is not reported as deployment success', async () => {
    const r = rig({ githubStatus: 403 }); expect((await post(r.app)).status).toBe(502);
  });
  test('receipt lookup ignores unrelated runs and returns only exact correlation and branch', async () => {
    const title = `cache-roll:${correlation}:node-1`;
    const r = rig({ lookup: [
      { id: 1, display_title: title, head_branch: 'main', event: 'workflow_dispatch', status: 'completed', conclusion: 'success' },
      { id: 2, display_title: 'unrelated', head_branch: 'prod', event: 'workflow_dispatch' },
      { id: 3, display_title: title, head_branch: 'prod', event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', head_sha: 'abc' },
    ] });
    const data = await (await r.app.request(statusPath)).json() as any;
    expect(data.run_id).toBe(3); expect(data.conclusion).toBe('failure');
    expect(r.calls[0].url).toContain('branch=prod');
  });
  test('a not-yet-visible run stays pending', async () => {
    const r = rig(); expect((await r.app.request(statusPath)).status).toBe(202);
  });
});
