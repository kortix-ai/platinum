// POST /v1/admin/hosts/roll-region — which hosts a region-wide roll picks, and
// that it never dispatches for the wrong lane or without the typed confirm.
// Integration because the selection is a database fact (state, heartbeat age,
// agent version, running sandboxes) and the cost of getting it wrong is rolling
// a host that should have been left alone.
//
// Run: DATABASE_URL=postgres://... bun test src/api/cluster.rollRegion.int.test.ts

import { afterAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeHost } from '../test/factories';
import { clusterRoute, hostRollLane } from './cluster';
import type { AuthCtx } from '../auth';

const pg = intPg(4);
const made: string[] = [];
const dc = `rr-dc-${process.pid}-${Date.now().toString(36)}`;

async function host(opts: { state: string; version?: string; hbAgoS?: number; region?: string }): Promise<string> {
  const id = await makeHost(pg, { state: opts.state, region: opts.region ?? dc,
    lastHeartbeat: new Date(Date.now() - (opts.hbAgoS ?? 5) * 1000) });
  if (opts.version) await pg`UPDATE hosts SET agent_version = ${opts.version} WHERE id = ${id}`;
  made.push(id);
  return id;
}

function app(): Hono<{ Variables: { auth: AuthCtx } }> {
  const a = new Hono<{ Variables: { auth: AuthCtx } }>();
  a.use('*', async (c, next) => {
    c.set('auth', { orgId: 'org_rollregion', apiKeyId: null, userId: 'roll-region-int-test', role: 'admin' });
    await next();
  });
  a.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
  a.route('/v1/admin', clusterRoute);
  return a;
}
const post = (body: unknown) => app().request('/v1/admin/hosts/roll-region', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

beforeEach(() => {
  process.env.PT_HOST_SOURCE_VERSIONS = 'cur000000000';
  delete process.env.PT_SOURCE_VERSION;
  // No dispatch target is configured, so nothing here can reach a real roll.
  delete process.env.PLATINUM_CI_URL; delete process.env.PLATINUM_CI_TOKEN; delete process.env.PT_GH_TOKEN;
  delete process.env.PT_HOST_ROLL_LANE; delete process.env.PT_SENTRY_ENV;
});

afterAll(async () => {
  if (made.length) await pg`DELETE FROM hosts WHERE id = ANY(${made})`;
  await pg.end();
});

describe.skipIf(!DB_READY)('region roll', () => {
  dbTest('picks only ready, fresh, behind hosts of that region and names every skip', async () => {
    const behind = await host({ state: 'ready', version: 'git:old000000000' });
    const current = await host({ state: 'ready', version: 'git:cur000000000' });
    const draining = await host({ state: 'draining', version: 'git:old000000000' });
    const silent = await host({ state: 'ready', version: 'git:old000000000', hbAgoS: 600 });
    const elsewhere = await host({ state: 'ready', version: 'git:old000000000', region: `${dc}-other` });

    const r = await post({ region: dc, dry_run: true });
    expect(r.status).toBe(200);
    const j: any = await r.json();
    expect(j.hosts.map((h: any) => h.host_id)).toEqual([behind]);
    const reasons = Object.fromEntries(j.skipped.map((s: any) => [s.host_id, s.reason]));
    expect(reasons).toEqual({ [current]: 'already current', [draining]: 'draining', [silent]: 'no recent heartbeat' });
    expect(JSON.stringify(j)).not.toContain(elsewhere);

    const all: any = await (await post({ region: dc, dry_run: true, include_current: true })).json();
    expect(all.hosts.map((h: any) => h.host_id).sort()).toEqual([behind, current].sort());
  });

  dbTest('needs the typed confirm, and refuses to guess the lane', async () => {
    const behind = await host({ state: 'ready', version: 'git:old000000000' });
    expect((await post({ region: dc })).status).toBe(400);            // no confirm
    expect((await post({ region: dc, confirm: 'nope' })).status).toBe(400);

    const r = await post({ region: dc, confirm: dc });                // no PT_SENTRY_ENV
    expect(r.status).toBe(503);
    expect(((await r.json()) as any).error).toContain('lane unknown');
    const [row] = await pg`SELECT metadata FROM hosts WHERE id = ${behind}`;
    expect(row.metadata?.lastRoll).toBeUndefined();                   // nothing stamped
  });

  dbTest('maps each profile to its own branch and environment', async () => {
    expect(hostRollLane({ PT_SENTRY_ENV: 'dev' })).toEqual({ ref: 'main', environment: 'Development' });
    expect(hostRollLane({ PT_SENTRY_ENV: 'staging' })).toEqual({ ref: 'staging', environment: 'Staging' });
    expect(hostRollLane({ PT_SENTRY_ENV: 'production' })).toEqual({ ref: 'prod', environment: 'Production' });
    expect(hostRollLane({ PT_SENTRY_ENV: 'test-suite' })).toBeNull();
    expect(hostRollLane({ PT_SENTRY_ENV: 'production', PT_HOST_ROLL_LANE: 'main' })).toEqual({ ref: 'main', environment: 'Development' });
  });
});
