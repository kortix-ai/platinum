// `pt managed` against a fake API: what reaches each body, a chat's output and exit code, and what a chat without a
// person does with a call that asks. The worker behind it is covered by apps/api/src/agents/agents.int.test.ts.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { findAgent, parseModel } from '../src/commands/managed';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const at = '2026-12-28T00:00:00Z';
const AGENT = { id: 'agt_1', name: 'shop', version: 3, model: { provider: 'p', id: 'm' }, mcp_servers: [{ name: 'old', url: 'https://old.example/mcp', headers: {} }] };
const SESSION = { id: 'ses_1', agent: { id: 'agt_1', version: 3 }, worker_status: 'ready', status: 'idle', title: null, created_at: at };
const USE = { type: 'agent.tool_use', tool_use_id: 'tu_1', name: 'mcp__orders__find', input: { n: 7 }, evaluated_permission: 'ask', processed_at: at };

let seen: { method: string; path: string; body: any }[] = [];
let asks = false; let off = false;
let events: any[] = [];
let server: ReturnType<typeof Bun.serve>;
const add = (...es: any[]) => { for (const e of es) events.push({ id: `sevt_${events.length + 1}`, processed_at: at, ...e, seq: events.length + 1 }); };
const answer = (text: string) => add({ type: 'agent.message', content: [{ type: 'text', text }] }, { type: 'session.status_idle', stop_reason: { type: 'end_turn' } });

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const body = ['POST', 'PATCH'].includes(req.method) ? await req.json().catch(() => undefined) : undefined;
      if (req.method !== 'GET') seen.push({ method: req.method, path: u.pathname, body });
      if (off) return Response.json({ error: `no such route: ${req.method} ${u.pathname}` }, { status: 404 });
      if (u.pathname === '/v1/agents' && req.method === 'GET') return Response.json({ data: [AGENT, { ...AGENT, id: 'agt_2', name: 'twin' }, { ...AGENT, id: 'agt_3', name: 'twin' }], has_more: false });
      if (u.pathname.startsWith('/v1/agents')) return Response.json({ ...AGENT, ...body, version: AGENT.version + 1 });
      if (u.pathname.endsWith('/events/stream')) {
        const after = Number(u.searchParams.get('after') ?? req.headers.get('last-event-id') ?? 0);
        return new Response(events.filter((e) => e.seq > after).map((e) => `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
      }
      if (u.pathname.endsWith('/events') && req.method === 'POST') {
        const from = events.length;
        add(...body.events);
        const mine = events.slice(from);
        if (body.events[0].type === 'user.message' && asks) add(USE, { type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: [`sevt_${from + 2}`] } });
        else answer('order 7: a kettle');
        return Response.json({ data: mine }, { status: 202 });
      }
      if (u.pathname.endsWith('/events')) {
        const after = Number(u.searchParams.get('after') ?? 0);
        const page = events.filter((e) => e.seq > after);
        return Response.json({ data: u.searchParams.get('order') === 'desc' ? page.reverse() : page, has_more: false });
      }
      if (u.pathname.startsWith('/v1/sessions')) return Response.json(SESSION);
      return Response.json({ error: 'unexpected' }, { status: 500 });
    },
  });
});
afterAll(() => { server.stop(true); });
beforeEach(() => { seen = []; events = []; asks = false; off = false; });

async function pt(...args: string[]) {
  const p = Bun.spawn(['bun', MAIN, 'managed', ...args], {
    env: { ...process.env, PT_API_URL: `http://127.0.0.1:${server.port}`, PT_TOKEN: 'pt_live_test', NO_COLOR: '1', XDG_CONFIG_HOME: '/nonexistent' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

test('a model is <provider>/<model>, and its id may hold slashes', () => {
  expect(parseModel('openrouter/z-ai/glm')).toEqual({ provider: 'openrouter', id: 'z-ai/glm' });
  expect(parseModel('own/m', 'https://m.example/v1')).toEqual({ provider: 'own', id: 'm', base_url: 'https://m.example/v1', api: 'openai-completions' });
  expect(() => parseModel('opus')).toThrow('<provider>/<model>');
});

test('a name two agents share is refused with their ids, never guessed', async () => {
  const list = async () => ({ data: [{ id: 'agt_2', name: 'twin' }, { id: 'agt_3', name: 'twin' }], has_more: false });
  await expect(findAgent({ agents: { list } } as any, 'twin')).rejects.toThrow('2 agents are named twin');
  await expect(findAgent({ agents: { list } } as any, 'none')).rejects.toThrow('no agent named none');
});

test('connect adds one connector, keeps the others and names the version it read; it asks unless --allow', async () => {
  expect((await pt('connect', 'shop', 'orders', 'https://mcp.example/mcp', '--secret', 'orders-key')).code).toBe(0);
  expect(seen).toEqual([{ method: 'POST', path: '/v1/agents/agt_1', body: { version: 3, mcp_servers: [AGENT.mcp_servers[0], { name: 'orders', url: 'https://mcp.example/mcp', secret: 'orders-key' }] } }]);
  seen = [];
  await pt('connect', 'shop', 'old', 'https://new.example/mcp', '--allow');
  expect(seen[0]!.body.mcp_servers).toEqual([{ name: 'old', url: 'https://new.example/mcp', permission_policy: 'always_allow' }]);
  seen = [];
  await pt('disconnect', 'shop', 'old');
  expect(seen[0]!.body).toEqual({ version: 3, mcp_servers: [] });
});

test('chat -m starts a session on the latest version, prints the answer on stdout and ends', async () => {
  const r = await pt('chat', 'shop', '-m', 'order 7?');
  expect(r.out).toContain('order 7: a kettle');
  expect(r.err).toContain('pt managed chat ses_1');
  expect(r.code).toBe(0);
  expect(seen[0]).toEqual({ method: 'POST', path: '/v1/sessions', body: { agent: 'agt_1', version_policy: 'latest' } });
});

test('a call that asks is not run without a person: the chat ends with 1 and says how to answer; --yes allows it', async () => {
  asks = true;
  const r = await pt('chat', 'ses_1', '-m', 'order 7?');
  expect(r.code).toBe(1);
  expect(r.err).toContain('waits for an approval: mcp__orders__find');
  expect(seen.flatMap((s) => s.body?.events ?? []).map((e: any) => e.type)).toEqual(['user.message']);
  const y = await pt('chat', 'ses_1', '--yes', '-m', 'order 7?');
  expect(y.code).toBe(0);
  expect(y.out).toContain('a kettle');
  expect(seen.flatMap((s) => s.body?.events ?? []).at(-1)).toMatchObject({ type: 'user.tool_confirmation', result: 'allow' });
});

test('rm needs a yes, and an organization without the beta is told so', async () => {
  const r = await pt('rm', 'ses_1');
  expect(r.code).not.toBe(0);
  expect(seen).toEqual([]);
  off = true;
  expect((await pt('ls')).err).toContain('managed agents are not on for this organization');
});
