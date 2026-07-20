// T7 — sandbox_unexpose + sandbox_revoke_exposure (C2).
// unexpose is idempotent on an exposure-level 404 and never starts a stopped box;
// revoke passes token(+reason), omits reason when absent, and does NOT retry a
// 403/404. Pure-TS via routeMock/connectServer/callTool.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });
const S = 'sbx1';
const UNEXPOSE = /^\/v1\/sandboxes\/[^/]+\/expose\/\d+$/;
const REVOKE = /^\/v1\/sandboxes\/[^/]+\/expose\/revoke$/;
const GET_S = `/v1/sandboxes/${S}`;
const opts = { permissions: ALL_PERMISSIONS };

describe('T7 sandbox_unexpose', () => {
  it('T7.1 unexpose 200 → unexposed:true, one DELETE', async () => {
    const m = routeMock([{ method: 'DELETE', path: UNEXPOSE, respond: () => ({ status: 200 }) }]);
    const { client, close } = await connectServer(pt(m.fetch), opts);
    const res = await callTool(client, 'sandbox_unexpose', { sandbox_id: S, port: 8080 });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.unexposed).toBe(true);
    expect(m.countPath('DELETE', '/expose/8080')).toBe(1);
    await close();
  });

  it('T7.2 unexpose 404 exposure-level → unexposed:true "was not exposed", exactly 1 DELETE', async () => {
    const m = routeMock([{ method: 'DELETE', path: UNEXPOSE, respond: () => ({ status: 404, json: { error: 'port not exposed' } }) }]);
    const { client, close } = await connectServer(pt(m.fetch), opts);
    const res = await callTool(client, 'sandbox_unexpose', { sandbox_id: S, port: 8080 });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.unexposed).toBe(true);
    expect(res.text).toContain('was not exposed');
    expect(m.countPath('DELETE', '/expose/8080')).toBe(1); // no retry
    await close();
  });

  it('T7.3 unexpose a stopped box (409) → isError, never starts it', async () => {
    const m = routeMock([
      { method: 'DELETE', path: UNEXPOSE, respond: () => ({ status: 409, json: { error: 'not running', code: 'sandbox_not_running' } }) },
      { method: 'GET', path: GET_S, respond: () => ({ json: { state: 'stopped' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), opts);
    const res = await callTool(client, 'sandbox_unexpose', { sandbox_id: S, port: 8080 });
    expect(res.isError).toBe(true);
    expect(m.countPath('POST', '/start')).toBe(0);
    await close();
  });
});

describe('T7 sandbox_revoke_exposure', () => {
  it('T7.4 revoke with reason → body {token,reason}; omitting reason → no reason key', async () => {
    const withReason = routeMock([{ method: 'POST', path: REVOKE, respond: () => ({ json: { ok: true } }) }]);
    const c1 = await connectServer(pt(withReason.fetch), opts);
    await callTool(c1.client, 'sandbox_revoke_exposure', { sandbox_id: S, token: 'tok123', reason: 'leaked in a screenshot' });
    const b1 = withReason.calls.find((c) => c.path.endsWith('/expose/revoke'))!.body as Record<string, unknown>;
    expect(b1).toEqual({ token: 'tok123', reason: 'leaked in a screenshot' });
    await c1.close();

    const noReason = routeMock([{ method: 'POST', path: REVOKE, respond: () => ({ json: { ok: true } }) }]);
    const c2 = await connectServer(pt(noReason.fetch), opts);
    const res = await callTool(c2.client, 'sandbox_revoke_exposure', { sandbox_id: S, token: 'tok123' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.revoked).toBe(true);
    const b2 = noReason.calls.find((c) => c.path.endsWith('/expose/revoke'))!.body as Record<string, unknown>;
    expect(b2).toEqual({ token: 'tok123' });
    expect('reason' in b2).toBe(false);
    await c2.close();
  });

  for (const status of [403, 404]) {
    it(`T7.5 revoke ${status} → isError passthrough, exactly 1 POST, no retry`, async () => {
      const m = routeMock([{ method: 'POST', path: REVOKE, respond: () => ({ status, json: { error: 'nope' } }) }]);
      const { client, close } = await connectServer(pt(m.fetch), opts);
      const res = await callTool(client, 'sandbox_revoke_exposure', { sandbox_id: S, token: 'tok123' });
      expect(res.isError).toBe(true);
      expect(m.countPath('POST', '/expose/revoke')).toBe(1);
      await close();
    });
  }
});
