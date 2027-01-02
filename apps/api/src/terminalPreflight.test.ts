// /terminal refuses with an HTTP status before the upgrade — the unit half.
// terminalGate.int.test.ts drives the same answers through a real server.
import { describe, expect, test } from 'bun:test';
import { terminalPreflight, terminalSize, type TerminalRow } from './terminalPreflight';

const ORG = { role: 'org', orgId: 'org_a' };
const row = (over: Partial<TerminalRow> = {}): TerminalRow =>
  ({ orgId: 'org_a', state: 'running', runtime: 'microvm', deletedAt: null, ...over });
const read = async (r: Response | null) => (r ? { status: r.status, body: (await r.json()) as any } : null);

describe('terminalPreflight', () => {
  test('a running sandbox of your own with an Upgrade header goes through', () => {
    expect(terminalPreflight('sbx_a', row(), ORG, 'websocket')).toBeNull();
    expect(terminalPreflight('sbx_a', row(), ORG, 'WebSocket')).toBeNull();
  });

  test('a plain GET is 426, not the 500 "upgrade failed"', async () => {
    // giga pty.terminal_refusals_are_http
    const r = await read(terminalPreflight('sbx_a', row(), ORG, null));
    expect(r).toEqual({ status: 426, body: { error: 'use websocket upgrade', code: 'upgrade_required' } });
  });

  test('a missing sandbox and another org\'s are the same 404 — no existence oracle', async () => {
    const missing = await read(terminalPreflight('sbx_x', undefined, ORG, 'websocket'));
    const foreign = await read(terminalPreflight('sbx_b', row({ orgId: 'org_b' }), ORG, 'websocket'));
    const deleted = await read(terminalPreflight('sbx_c', row({ deletedAt: new Date() }), ORG, 'websocket'));
    expect(missing).toEqual({ status: 404, body: { error: 'sandbox not found', code: 'sandbox_not_found' } });
    expect(foreign).toEqual(missing);
    expect(deleted).toEqual(missing);
  });

  test('an admin may reach any org\'s sandbox', () => {
    expect(terminalPreflight('sbx_b', row({ orgId: 'org_b' }), { role: 'admin', orgId: null }, 'websocket')).toBeNull();
  });

  test('a stopped sandbox is 409 sandbox_not_running, with its state', async () => {
    const r = await read(terminalPreflight('sbx_a', row({ state: 'stopped' }), ORG, 'websocket'));
    expect(r).toEqual({ status: 409, body: { error: 'sandbox not running', code: 'sandbox_not_running', state: 'stopped' } });
  });

  test('a runtime without a pty is 501 runtime_capability_unsupported', async () => {
    const r = await read(terminalPreflight('sbx_a', row({ runtime: 'cell' }), ORG, 'websocket'));
    expect(r?.status).toBe(501);
    expect(r?.body.code).toBe('runtime_capability_unsupported');
    expect(r?.body.error).toContain('cell');
    expect(r?.body.error).toContain('terminal');
  });

  test('an unknown runtime fails open, like every other gated route', () => {
    expect(terminalPreflight('sbx_a', row({ runtime: 'from-the-future' }), ORG, 'websocket')).toBeNull();
  });
});

test('a terminal is asked for in a size that a window has, and a side that is not named is not passed on', () => {
  const size = (q: string) => terminalSize(new URLSearchParams(q));
  expect([size('rows=50&cols=180&token=x'), size('cols=0120'), size('token=x')]).toEqual(['?rows=50&cols=180', '?cols=120', '']);
  for (const bad of ['rows=0', 'cols=1001', 'rows=50&cols=wide', 'rows=', 'cols=-1', 'rows=1e2']) expect((size(bad) as Response).status, bad).toBe(400);
});
