// sbx.computer: each call is one POST to /computer/*, the body exactly the action.
import { test, expect } from 'bun:test';
import { Platinum, Sandbox, ConflictError } from '../src/index.js';

type Call = { method: string; url: URL; body?: unknown };
function sandbox(answer: (c: Call) => Response) {
  const calls: Call[] = [];
  const fetch = (async (url: any, init?: any) => {
    const c = { method: init?.method ?? 'GET', url: new URL(String(url)), body: init?.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    return answer(c);
  }) as typeof globalThis.fetch;
  return { sbx: new Sandbox(new Platinum({ token: 't', apiUrl: 'http://t', fetch, retries: 0 }), 'sbx_1'), calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
const ok = (action: string) => json(200, { action, cursor: { x: 1, y: 2 }, display: { width: 1280, height: 800 }, screenshot: { type: 'image/png', data: PNG, bytes: 4 }, duration_ms: 5 });

test('action() passes a model tool call through unchanged', async () => {
  const { sbx, calls } = sandbox(() => ok('left_click'));
  const input = { action: 'left_click' as const, coordinate: [10, 20] as [number, number], text: 'shift' };
  const r = await sbx.computer.action(input);
  expect(calls[0].method).toBe('POST');
  expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/computer/action');
  expect(calls[0].body).toEqual(input);
  expect(r.screenshot?.data).toBe(PNG);
});

test('the helpers build the matching actions', async () => {
  const { sbx, calls } = sandbox((c) => ok((c.body as any)?.action ?? 'screenshot'));
  await sbx.computer.click(1, 2, { button: 'right' });
  await sbx.computer.click(1, 2, { double: true });
  await sbx.computer.type('hi', { screenshot: false });
  await sbx.computer.key('ctrl+l');
  await sbx.computer.scroll('down', 5, { at: [3, 4] });
  await sbx.computer.drag([0, 0], [9, 9]);
  expect(await sbx.computer.cursorPosition()).toEqual({ x: 1, y: 2 });
  expect(Array.from(await sbx.computer.screenshotPng())).toEqual([0x89, 0x50, 0x4e, 0x47]);
  expect(calls.map((c) => c.body)).toEqual([
    { action: 'right_click', coordinate: [1, 2] },
    { action: 'double_click', coordinate: [1, 2] },
    { action: 'type', text: 'hi', screenshot: false },
    { action: 'key', text: 'ctrl+l' },
    { action: 'scroll', scroll_direction: 'down', scroll_amount: 5, coordinate: [3, 4] },
    { action: 'left_click_drag', start_coordinate: [0, 0], coordinate: [9, 9] },
    { action: 'cursor_position' },
    {},
  ]);
  expect(calls.at(-1)!.url.pathname).toBe('/v1/sandboxes/sbx_1/computer/screenshot');
});

test('a sandbox without a desktop surfaces the API error', async () => {
  const { sbx } = sandbox(() => json(409, { error: 'this sandbox has no desktop to drive', code: 'desktop_unavailable' }));
  const e = await sbx.computer.screenshot().catch((x) => x);
  expect(e).toBeInstanceOf(ConflictError);
  expect(e.code).toBe('desktop_unavailable');
});
