// T6 — sandbox_set_egress (C3).
// The tool speaks a task vocabulary (block_all / allow_only / block / allow_all).
// The host firewall's raw policy uses an INVERTED list-role flag, translated in
// ONE place (toSdkPolicy). T6.1 (exact POST bodies) is a MERGE GATE: getting the
// inversion wrong is a silent exfil path (risk R3). The flag name never reaches
// the agent (T6.4). All pure-TS via routeMock/connectServer/callTool.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });
const S = 'sbx1';
const EGRESS = /^\/v1\/sandboxes\/[^/]+\/egress-policy$/;
const okEgress: Route = { method: 'POST', path: EGRESS, respond: () => ({ json: { ok: true } }) };
const A = 'sbx_A';

describe('T6 egress', () => {
  // ── T6.1 MERGE GATE: exact translation, all four actions ──────────────────
  const table: Array<{ policy: Record<string, unknown>; mode: string; cidrs: string[] }> = [
    { policy: { action: 'block_all' }, mode: 'deny', cidrs: [] },
    { policy: { action: 'allow_only', cidrs: ['10.0.0.0/8'] }, mode: 'deny', cidrs: ['10.0.0.0/8'] },
    { policy: { action: 'block', cidrs: ['192.168.0.0/16'] }, mode: 'allow', cidrs: ['192.168.0.0/16'] },
    { policy: { action: 'allow_all' }, mode: 'allow', cidrs: [] },
  ];
  for (const c of table) {
    it(`T6.1 ${c.policy.action} → POST body { mode:'${c.mode}', cidrs:${JSON.stringify(c.cidrs)} }`, async () => {
      const m = routeMock([okEgress]);
      const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
      const res = await callTool(client, 'sandbox_set_egress', { sandbox_id: S, policy: c.policy });
      expect(res.isError).toBeFalsy();
      const post = m.calls.find((x) => x.method === 'POST' && x.path.endsWith('/egress-policy'));
      expect(post, `${c.policy.action} must POST`).toBeDefined();
      expect(post!.body).toEqual({ mode: c.mode, cidrs: c.cidrs }); // EXACT — the inversion
      expect(res.structuredContent!.action).toBe(c.policy.action);
      expect(res.structuredContent!.cidrs).toEqual(c.cidrs);
      await close();
    });
  }

  it('T6.2 schema has no `mode` key; bad cardinality rejected', async () => {
    const m = routeMock([okEgress]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    // The published input schema must never expose the firewall's `mode`.
    const tools = (await client.listTools()).tools;
    const egress = tools.find((t) => t.name === 'sandbox_set_egress')!;
    expect(JSON.stringify(egress.inputSchema)).not.toContain('mode');

    // allow_only with zero CIDRs → rejected (min 1); 65 CIDRs → rejected (max 64);
    // an unknown action → rejected (discriminator). None reach the SDK.
    const zero = await callTool(client, 'sandbox_set_egress', { sandbox_id: S, policy: { action: 'allow_only', cidrs: [] } });
    expect(zero.isError).toBe(true);
    const many = await callTool(client, 'sandbox_set_egress', {
      sandbox_id: S, policy: { action: 'block', cidrs: Array.from({ length: 65 }, (_, i) => `10.0.${i}.0/24`) },
    });
    expect(many.isError).toBe(true);
    const bogus = await callTool(client, 'sandbox_set_egress', { sandbox_id: S, policy: { action: 'nuke' } });
    expect(bogus.isError).toBe(true);
    expect(m.calls.length).toBe(0);
    await close();
  });

  it('T6.3 CIDR injection / malformed values are rejected pre-SDK', async () => {
    const bad = ['1.2.3.4/24; drop', '0.0.0.0/33', '256.1.1.1/8', '::/0', '10.0.0.0'];
    for (const value of bad) {
      const m = routeMock([okEgress]);
      const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
      const res = await callTool(client, 'sandbox_set_egress', { sandbox_id: S, policy: { action: 'block', cidrs: [value] } });
      expect(res.isError, `${value} must be rejected`).toBe(true);
      expect(m.calls.length, `${value} makes zero SDK calls`).toBe(0);
      await close();
    }
  });

  it('T6.4 the human output never echoes the firewall flag (no mode/allow/deny)', async () => {
    const policies: Record<string, unknown>[] = [
      { action: 'block_all' },
      { action: 'allow_only', cidrs: ['10.0.0.0/8'] },
      { action: 'block', cidrs: ['192.168.0.0/16'] },
      { action: 'allow_all' },
    ];
    for (const policy of policies) {
      const m = routeMock([okEgress]);
      const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
      const res = await callTool(client, 'sandbox_set_egress', { sandbox_id: S, policy });
      const t = res.text.toLowerCase();
      expect(t, `${(policy as { action: string }).action} text`).not.toContain('mode');
      expect(t, `${(policy as { action: string }).action} text`).not.toContain('allow');
      expect(t, `${(policy as { action: string }).action} text`).not.toContain('deny');
      expect(Object.keys(res.structuredContent!)).not.toContain('mode');
      await close();
    }
  });

  it('T6.5 confined + foreign id → pre-SDK reject, names the confined box', async () => {
    const m = routeMock([okEgress]);
    const { client, close } = await connectServer(pt(m.fetch), { confinedSandboxId: A, permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_set_egress', { sandbox_id: 'sbx_other', policy: { action: 'block_all' } });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(A);
    expect(m.calls.length).toBe(0);
    await close();
  });
});
