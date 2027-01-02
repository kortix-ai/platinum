// computer_screenshot / computer_action through the real MCP protocol against a
// route-table mock of the API: the tool input reaches POST /computer/* as the
// action, and the screenshot comes back as an image block.
import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });
const shot = (action: string) => ({
  json: { action, cursor: { x: 5, y: 6 }, display: { width: 1280, height: 800 }, screenshot: { type: 'image/png', data: PNG, bytes: 4 }, duration_ms: 3 },
});

describe('computer tools', () => {
  it('computer_screenshot returns the PNG as an image block', async () => {
    const m = routeMock([{ method: 'POST', path: '/v1/sandboxes/sbx_d/computer/screenshot', respond: () => shot('screenshot') }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'computer_screenshot', { sandbox_id: 'sbx_d' });
    const img = (res.content as any[]).find((b) => b.type === 'image');
    expect(img).toEqual({ type: 'image', data: PNG, mimeType: 'image/png' });
    expect(res.text).toContain('screen 1280x800');
    await close();
  });

  it('computer_action sends the action as given and returns the screenshot after it', async () => {
    const m = routeMock([{ method: 'POST', path: '/v1/sandboxes/sbx_d/computer/action', respond: (c) => shot(c.body.action) }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'computer_action', { sandbox_id: 'sbx_d', action: 'left_click', coordinate: [10, 20], text: 'shift' });
    expect(m.calls.at(-1)!.body).toEqual({ action: 'left_click', coordinate: [10, 20], text: 'shift' });
    expect((res.content as any[]).some((b) => b.type === 'image')).toBe(true);
    expect(res.isError).toBeFalsy();
    await close();
  });

  it('a done action with a failed screenshot tells the agent not to repeat it', async () => {
    const m = routeMock([{ method: 'POST', path: '/v1/sandboxes/sbx_d/computer/action', respond: () => ({
      json: { action: 'left_click', cursor: { x: 5, y: 6 }, screenshot_error: 'scrot: no memory', duration_ms: 3 } }) }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'computer_action', { sandbox_id: 'sbx_d', action: 'left_click' });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('do not repeat the action');
    expect(m.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    await close();
  });

  it('computer_screenshot is a read: it does not start a stopped sandbox', async () => {
    const m = routeMock([
      { method: 'POST', path: '/v1/sandboxes/sbx_s/computer/screenshot', respond: () => ({ status: 409, json: { error: 'not running', code: 'sandbox_not_running' } }) },
      { method: 'GET', path: '/v1/sandboxes/sbx_s', respond: () => ({ json: { id: 'sbx_s', state: 'stopped' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'computer_screenshot', { sandbox_id: 'sbx_s' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Read tools do not start sandboxes');
    expect(m.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    await close();
  });

  it('a sandbox with no desktop is a tool error naming the template', async () => {
    const m = routeMock([{ method: 'POST', path: '/v1/sandboxes/sbx_b/computer/action', respond: () => ({
      status: 409, json: { error: 'this sandbox has no desktop to drive (no X display :1). Create it from the pt-desktop template', code: 'desktop_unavailable' } }) }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'computer_action', { sandbox_id: 'sbx_b', action: 'key', text: 'Return' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('pt-desktop');
    await close();
  });

  it('read-only servers do not register them', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: new Set(['read']) as any });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('computer_action');
    expect(names).not.toContain('computer_screenshot');
    await close();
  });
});
