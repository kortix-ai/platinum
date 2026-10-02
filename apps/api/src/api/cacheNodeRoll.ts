import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type { AuthCtx } from '../auth';

const repo = 'kortix-ai/platinum';
const workflow = 'deploy-cache-nodes.yml';
const runsUrl = `https://github.com/${repo}/actions/workflows/${workflow}`;
const api = `https://api.github.com/repos/${repo}/actions/workflows/${workflow}`;
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const correlationPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function cacheRollLane(marker: string | undefined) {
  switch (marker) {
    case 'dev': return { ref: 'main', environment: 'Development' };
    case 'staging': return { ref: 'staging', environment: 'Staging' };
    case 'production': return { ref: 'prod', environment: 'Production' };
    default: return null; // Never guess a production target from a browser header.
  }
}

type Dependencies = {
  findNode: (id: string) => Promise<{ state: string } | undefined>;
  audit: (c: any, id: string, metadata: Record<string, unknown>) => Promise<unknown>;
  env?: () => { PT_SENTRY_ENV?: string; PT_GH_TOKEN?: string };
  request?: typeof fetch;
};

export function cacheNodeRollRoutes(deps: Dependencies) {
  const env = deps.env ?? (() => process.env);
  const request = deps.request ?? fetch;
  const route = new Hono<{ Variables: { auth: AuthCtx } }>();
  const headers = (token: string) => ({
    authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json',
    'x-github-api-version': '2022-11-28', 'user-agent': 'platinum-control-plane',
  });
  route.post('/cache-nodes/:id/roll', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'super-admin only' }, 403);
    const id = c.req.param('id');
    if (!idPattern.test(id)) return c.json({ error: 'invalid cache node ID' }, 400);
    const node = await deps.findNode(id);
    if (!node) return c.json({ error: 'cache node not found' }, 404);
    // A draining/disabled node will not pass /readyz. Do not silently re-enable it.
    if (node.state !== 'ready') return c.json({ error: 'Only ready cache nodes can be updated. Resolve the node state first.' }, 409);
    const settings = env(), lane = cacheRollLane(settings.PT_SENTRY_ENV);
    if (!lane || !settings.PT_GH_TOKEN) return c.json({
      error: 'Cache updates require PT_GH_TOKEN and a recognized PT_SENTRY_ENV on the control plane.', runs_url: runsUrl,
    }, 503);
    const correlation = randomUUID();
    // Record intent before external work; a failed audit must prevent dispatch.
    await deps.audit(c, id, { ...lane, correlation, phase: 'requested' });
    let response: Response;
    try {
      response = await request(`${api}/dispatches`, {
        method: 'POST', headers: headers(settings.PT_GH_TOKEN), signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ ref: lane.ref, inputs: { environment: lane.environment, node_id: id, roll_token: correlation } }),
      });
    } catch {
      return c.json({ error: 'Dispatch outcome is unknown. Check GitHub Actions before retrying.', correlation, runs_url: runsUrl }, 502);
    }
    if (response.status !== 204) return c.json({ error: 'GitHub rejected the cache update dispatch.', github_status: response.status, runs_url: runsUrl }, 502);
    return c.json({ state: 'dispatched', correlation, ...lane, runs_url: runsUrl }, 202);
  });
  route.get('/cache-nodes/:id/rolls/:correlation', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'super-admin only' }, 403);
    const id = c.req.param('id'), correlation = c.req.param('correlation');
    if (!idPattern.test(id) || !correlationPattern.test(correlation)) return c.json({ error: 'invalid cache update receipt' }, 400);
    const settings = env(), lane = cacheRollLane(settings.PT_SENTRY_ENV);
    if (!lane || !settings.PT_GH_TOKEN) return c.json({ error: 'Cache update tracking is not configured.' }, 503);
    try {
      const response = await request(`${api}/runs?event=workflow_dispatch&branch=${lane.ref}&per_page=100`, {
        headers: headers(settings.PT_GH_TOKEN), signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error('lookup failed');
      const payload = await response.json() as { workflow_runs?: any[] };
      const run = payload.workflow_runs?.find((r) => r.display_title === `cache-roll:${correlation}:${id}` && r.head_branch === lane.ref && r.event === 'workflow_dispatch');
      if (!run) return c.json({ state: 'dispatching', runs_url: runsUrl }, 202);
      return c.json({ state: run.status, conclusion: run.conclusion, sha: run.head_sha,
        run_id: run.id, runs_url: `https://github.com/${repo}/actions/runs/${run.id}` });
    } catch {
      return c.json({ error: 'Could not read cache update progress. Check GitHub Actions.', runs_url: runsUrl }, 502);
    }
  });
  return route;
}
