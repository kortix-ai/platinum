// sandbox.agents against an injected fetch: what it sends, and that a dropped
// stream continues at the cursor with no event lost or repeated.
import { expect, test } from 'bun:test';
import { NotFoundError, Platinum, Sandbox, type AgentRunEvent } from '../src/index.js';

const ev = (seq: number, e: object) => ({ seq, at: 't', cursor: seq * 100, ...e });
const LOG = [
  ev(1, { type: 'status', status: 'running' }), ev(2, { type: 'message', role: 'user', text: 'go' }),
  ev(3, { type: 'message', role: 'assistant', text: 'a\u2028b' }), ev(4, { type: 'status', status: 'completed' }),
];
const frame = (e: any) => `event: ${e.type}\nid: ${e.cursor}\ndata: ${JSON.stringify(e)}\n\n`;

function sandbox(perConnection: number) {
  const calls: { method: string; path: string; body: any }[] = [];
  const fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    calls.push({ method: init?.method ?? 'GET', path: u.pathname + u.search, body: init?.body ? JSON.parse(init.body) : undefined });
    if (u.pathname.includes('run_gone')) return Response.json({ error: 'no such agent run', code: 'agent_run_not_found' }, { status: 404 });
    if (u.pathname.endsWith('/events')) {
      const rest = LOG.filter((e) => e.cursor > Number(u.searchParams.get('after')));
      return new Response(`: keepalive\n\n${rest.slice(0, perConnection).map(frame).join('')}`, { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({ id: 'run_1', status: 'completed' }, { status: 200 });
  }) as typeof globalThis.fetch;
  return { sbx: new Sandbox(new Platinum({ token: 't', apiUrl: 'http://t', fetch }), 'sbx_1'), calls };
}

test('start, send and cancel send what the API takes', async () => {
  const { sbx, calls } = sandbox(9);
  const run = await sbx.agents.start({ agent: 'codex', prompt: 'go', idleTimeoutS: 60 });
  await run.send('more');
  await run.cancel();
  expect(calls).toEqual([
    { method: 'POST', path: '/v1/sandboxes/sbx_1/agent-runs', body: { agent: 'codex', prompt: 'go', idle_timeout_s: 60 } },
    { method: 'POST', path: '/v1/sandboxes/sbx_1/agent-runs/run_1/messages', body: { text: 'more' } },
    { method: 'POST', path: '/v1/sandboxes/sbx_1/agent-runs/run_1/cancel', body: {} },
  ]);
});

test('events() continues behind the last event over dropped connections, and ends with the run', async () => {
  const { sbx, calls } = sandbox(1);
  const seen: AgentRunEvent[] = [];
  for await (const e of (await sbx.agents.get('run_1')).events()) seen.push(e);
  expect(seen).toEqual(LOG as any);
  expect(calls.slice(1).map((c) => c.path.split('?')[1])).toEqual(['after=0', 'after=100', 'after=200', 'after=300']);
});

test('a run that does not exist is an error, not a retry', async () => {
  const { sbx, calls } = sandbox(1);
  await expect(sbx.agents.get('run_gone')).rejects.toBeInstanceOf(NotFoundError);
  expect(calls.length).toBe(1);
});
