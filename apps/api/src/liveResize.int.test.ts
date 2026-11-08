// The live-resize claim and settlement against a REAL Postgres: the guards are
// pure SQL (jsonb token, inFlight, staleness), so only a real DB can prove
// that two settlers cannot both win and that a claim cannot be taken twice.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { liveResizeDbDeps as d } from './liveResize';
import { sandboxesRoute } from './api/sandboxes';

let pg: ReturnType<typeof intPg>;
let orgId: string;
let templateId: string;
let hostId: string;
let sbx: string;

const row = async () => (await pg`SELECT cpu, ram_mb, state, metadata FROM sandboxes WHERE id = ${sbx}`)[0] as any;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  sbx = await makeSandbox(pg, { orgId, templateId, hostId });
  await pg`UPDATE hosts SET metadata = ${pg.json({ volChunkV: 3, liveResizeV: 1, netPolicyV: 3 })} WHERE id = ${hostId}`;
  await pg`UPDATE sandboxes SET cpu = 2, ram_mb = 2048 WHERE id = ${sbx}`;
});

afterAll(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbx}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sbx}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${orgId}`;
  await pg.end();
});

describe('live resize claim and settle (real SQL)', () => {
  dbTest('the host capability is read from register metadata', async () => {
    expect(await d.hostMetadata(hostId)).toMatchObject({ liveResizeV: 1 });
  });

  dbTest('one claim per box, held size on the row, settled exactly once', async () => {
    const from = { cpu: 2, ramMb: 2048 }, held = { cpu: 4, ramMb: 4096 };
    expect(await d.claimRow(sbx, hostId, from, held, { token: 't1', inFlight: true, from, held })).toBe(true);
    expect(await row()).toMatchObject({ cpu: 4, ram_mb: 4096 });
    // A second claim, from the size it read before, loses.
    expect(await d.claimRow(sbx, hostId, from, held, { token: 't2', inFlight: true })).toBe(false);
    // Nor can one from the held size take a claim that is still open and fresh.
    expect(await d.claimRow(sbx, hostId, held, { cpu: 8, ramMb: 8192 }, { token: 't3', inFlight: true })).toBe(false);
    expect(await d.openClaim(sbx, 'nope')).toBeNull();
    expect(await d.openClaim(sbx, 't1')).toMatchObject({ orgId, diskGb: 2 });
    const s1 = await d.settleRow(sbx, 't1', { cpu: 3, ramMb: 4096 }, { inFlight: false, partial: true });
    expect(s1).toEqual({ state: 'running', hostId });
    expect(await d.settleRow(sbx, 't1', { cpu: 2, ramMb: 2048 }, { inFlight: false })).toBeNull();
    const r = await row();
    expect(r).toMatchObject({ cpu: 3, ram_mb: 4096 });
    expect(r.metadata.liveResize).toMatchObject({ token: 't1', inFlight: false, partial: true });
    expect(typeof r.metadata.liveResize.settledAt).toBe('string');
    expect(await d.openClaim(sbx, 't1')).toBeNull();
  });

  dbTest('a stale open claim can be taken over; a stopped box cannot be claimed', async () => {
    await pg`UPDATE sandboxes SET cpu = 2, ram_mb = 2048,
               metadata = jsonb_build_object('liveResize', jsonb_build_object('token', 'old', 'inFlight', true,
                                             'at', (now() - interval '10 minutes')::text))
             WHERE id = ${sbx}`;
    expect(await d.claimRow(sbx, hostId, { cpu: 2, ramMb: 2048 }, { cpu: 2, ramMb: 4096 }, { token: 't4', inFlight: true })).toBe(true);
    await d.settleRow(sbx, 't4', { cpu: 2, ramMb: 4096 }, { inFlight: false });
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sbx}`;
    expect(await d.claimRow(sbx, hostId, { cpu: 2, ramMb: 4096 }, { cpu: 4, ramMb: 4096 }, { token: 't5', inFlight: true })).toBe(false);
    await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${sbx}`;
  });
});

// With PT_LIVE_RESIZE at its default (off) the host still advertises the op
// (liveResizeV) but boots no VM with headroom. /resize must answer a running
// box exactly as it did before live resize: the same 409, and nothing billed,
// held, claimed or sent to the host.
describe('/resize of a running box with PT_LIVE_RESIZE off', () => {
  dbTest('answers the historical 409 and touches nothing', async () => {
    await pg`UPDATE hosts SET metadata = ${pg.json({ volChunkV: 3, liveResizeV: 1, liveResizeBoot: 'off' })} WHERE id = ${hostId}`;
    await pg`UPDATE sandboxes SET state = 'running', cpu = 2, ram_mb = 2048, metadata = '{}'::jsonb WHERE id = ${sbx}`;
    const app = new Hono<{ Variables: { auth: any } }>();
    app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId, apiKeyId: null, userId: 'usr_live_resize_off' }); await next(); });
    app.route('/v1/sandboxes', sandboxesRoute);
    const before = await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sbx}`;
    const res = await app.request(`/v1/sandboxes/${sbx}/resize`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cpu: 4, ram_mb: 4096 }),
    });
    const body = await res.json() as any;
    expect(res.status, JSON.stringify(body)).toBe(409);
    expect(body.code ?? body.error).toBe('sandbox_not_resizable');
    expect(JSON.stringify(body)).toContain('a running sandbox can only grow disk_gb; stop it to change cpu or ram_mb');
    expect(body.hint).toBeUndefined();
    const r = await row();
    expect(r).toMatchObject({ cpu: 2, ram_mb: 2048, state: 'running' });
    expect(r.metadata?.liveResize).toBeUndefined();
    const after = await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sbx}`;
    expect(after[0].n).toBe(before[0].n);
    await pg`UPDATE hosts SET metadata = ${pg.json({ volChunkV: 3, liveResizeV: 1, netPolicyV: 3 })} WHERE id = ${hostId}`;
  });
});
