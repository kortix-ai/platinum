// client.agents and client.sessions against a scripted session: what run()
// answers by itself, what it hands back, and that nothing runs twice.
import { expect, test } from 'bun:test';
import { Platinum, PlatinumError, type AgentSessionEvent } from '../src/index.js';

type Step = (say: (e: object) => AgentSessionEvent, sent: any) => void;

/** A session whose log grows by `on(event sent)`. `perConnection`: a stream drops after that many events. */
function world(on: Step, opts: { info?: () => object; stream?: () => Response | null; perConnection?: number; post?: (n: number, commit: () => Response) => Response | Promise<Response> } = {}) {
  const log: any[] = [];
  const wake = new Set<() => void>();
  const posts: any[] = [];
  const paths: string[] = [];
  const say = (e: object) => { const x = { id: `evt_${log.length + 1}`, seq: log.length + 1, processed_at: 't', ...e }; log.push(x); for (const w of wake) w(); return x as any; };
  const commit = (body: any) => {
    const data = body.events.map((e: any) => {
      const had = e.client_id && log.find((x) => x.client_id === e.client_id);
      if (had) return had;
      const x = say(e);
      on(say, e);
      return x;
    });
    return Response.json({ data });
  };
  const fetch = (async (url: any, init: any = {}) => {
    const u = new URL(String(url));
    paths.push(`${init.method ?? 'GET'} ${u.pathname}${u.search}`);
    if (u.pathname.endsWith('/events') && init.method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push(...body.events);
      return opts.post ? opts.post(posts.length, () => commit(body)) : commit(body);
    }
    if (u.pathname.endsWith('/events')) return Response.json({ data: log.filter((e) => e.seq < Number(u.searchParams.get('before') ?? Infinity) && e.seq > Number(u.searchParams.get('after') ?? 0)), has_more: false, last_seq: log.length });
    if (u.pathname.endsWith('/events/stream')) {
      const refused = opts.stream?.();
      if (refused) return refused;
      let next = Number(u.searchParams.get('after')) + 1;
      let left = opts.perConnection ?? Infinity;
      let flush = () => {};
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('retry: 2000\n\n'));
          flush = () => {
            while (left > 0 && log[next - 1]) { const e = log[next++ - 1]; left--; c.enqueue(new TextEncoder().encode(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)); }
            if (left <= 0) { wake.delete(flush); c.close(); }
          };
          wake.add(flush);
          flush();
        },
        cancel() { wake.delete(flush); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({ id: 'ses_1', ...opts.info?.() });
  }) as typeof globalThis.fetch;
  const client = new Platinum({ token: 't', apiUrl: 'http://t', fetch });
  return { client, session: () => client.sessions.get('ses_1'), posts, paths, log, say };
}

const message = (text: string) => ({ type: 'agent.message', content: [{ type: 'text', text }] });
const usage = (n: number) => ({ type: 'span.model_request_end', model: 'm', usage: { input_tokens: n, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
const idle = (type = 'end_turn', more = {}) => ({ type: 'session.status_idle', stop_reason: { type, ...more } });

test('run() answers with the last message and the usage of the run, over connections that drop', async () => {
  const w = world((say, e) => { if (e.type === 'user.message') { say({ type: 'session.status_running' }); say(message('looking')); say(usage(5)); say(message('done')); say(usage(7)); say(idle()); } }, { perConnection: 2 });
  const seen: number[] = [];
  const r = await (await w.session()).run('go', { onEvent: (e) => seen.push(e.seq) });
  expect(r).toMatchObject({ text: 'done', stop_reason: { type: 'end_turn' }, pending: [], usage: { input_tokens: 12, output_tokens: 2 }, last_event_seq: 7 });
  expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

test('a custom tool that asks first is approved, then run, once each; its return value is the result', async () => {
  let use: any;
  const w = world((say, e) => {
    if (e.type === 'user.message') { use = say({ type: 'agent.custom_tool_use', custom_tool_use_id: 'call_1', name: 'price', input: { sku: 'a' }, evaluated_permission: 'ask' }); say(idle('requires_action', { event_ids: [use.id] })); say(idle('requires_action', { event_ids: [use.id] })); }
    if (e.type === 'user.tool_confirmation') say(idle('requires_action', { event_ids: [use.id] }));
    if (e.type === 'user.custom_tool_result') { say(message('it is 3')); say(idle()); }
  });
  let ran = 0;
  const r = await (await w.session()).run('price of a?', { approve: () => true, tools: { price: (i) => { ran++; return { eur: i.sku === 'a' ? 3 : 0 }; } } });
  expect(r.text).toBe('it is 3');
  expect(ran).toBe(1);
  expect(w.posts.slice(1)).toEqual([
    { type: 'user.tool_confirmation', tool_use_id: 'call_1', result: 'allow' },
    { type: 'user.custom_tool_result', custom_tool_use_id: 'call_1', content: [{ type: 'text', text: '{"eur":3}' }] },
  ]);
});

test('a denial carries its reason; a tool that throws is an error the agent reads', async () => {
  const w = world((say, e) => {
    if (e.type === 'user.message') {
      const a = say({ type: 'agent.tool_use', tool_use_id: 'c1', name: 'bash', input: {}, evaluated_permission: 'ask' });
      const b = say({ type: 'agent.custom_tool_use', custom_tool_use_id: 'c2', name: 'boom', input: {}, evaluated_permission: 'allow' });
      say(idle('requires_action', { event_ids: [a.id, b.id] }));
    }
    if (w.posts.length === 3) say(idle());
  });
  await (await w.session()).run('x', { approve: () => 'not on a Friday', tools: { boom: () => { throw new Error('no stock'); } } });
  expect(w.posts.slice(1).sort((a, b) => a.type.localeCompare(b.type))).toEqual([
    { type: 'user.custom_tool_result', custom_tool_use_id: 'c2', content: [{ type: 'text', text: 'no stock' }], is_error: true },
    { type: 'user.tool_confirmation', tool_use_id: 'c1', result: 'deny', deny_message: 'not on a Friday' },
  ]);
});

test('a call nothing answers ends the run with it pending, also one asked before this message', async () => {
  let first: any;
  const w = world((say) => { say(idle('requires_action', { event_ids: [first.id] })); });
  first = w.say({ type: 'agent.tool_use', tool_use_id: 'c1', name: 'bash', input: { command: 'ls' }, evaluated_permission: 'ask' });
  const r = await (await w.session()).run('and now?');
  expect(r.stop_reason.type).toBe('requires_action');
  expect(r.pending.map((c) => c.name)).toEqual(['bash']);
  expect(w.posts.length).toBe(1);
});

test('a message whose answer was lost is sent again under one id, and a starting session is waited for', async () => {
  const w = world((say, e) => { if (e.type === 'user.message') { say(message('once')); say(idle()); } }, {
    post: (n, commit) => {
      if (n === 1) return Response.json({ error: 'starting', code: 'session_provisioning' }, { status: 409 });
      const r = commit();
      return n === 2 ? Response.json({ error: 'gateway' }, { status: 502 }) : r;
    },
  });
  expect((await (await w.session()).run('hi')).text).toBe('once');
  expect(new Set(w.posts.map((p) => p.client_id)).size).toBe(1);
  expect(w.log.filter((e) => e.type === 'user.message').length).toBe(1);
});

test('aborting interrupts the agent and ends the run as interrupted', async () => {
  const w = world((say, e) => { if (e.type === 'user.message') say({ type: 'session.status_running' }); if (e.type === 'user.interrupt') say(idle('interrupted')); });
  const stop = new AbortController();
  const r = await (await w.session()).run('long', { signal: stop.signal, onEvent: (e) => { if (e.type === 'session.status_running') stop.abort(); } });
  expect(r.stop_reason.type).toBe('interrupted');
});

test('an answer the session refuses fails the run instead of waiting forever', async () => {
  const w = world((say, e) => { if (e.type === 'user.message') { const c = say({ type: 'agent.tool_use', tool_use_id: 'c1', name: 'bash', input: {}, evaluated_permission: 'ask' }); say(idle('requires_action', { event_ids: [c.id] })); } },
    { post: (n, commit) => (n === 1 ? commit() : Response.json({ error: 'no', code: 'forbidden' }, { status: 403 })) });
  await expect((await w.session()).run('x', { approve: () => true })).rejects.toBeInstanceOf(PlatinumError);
  const v = world((say, e) => { if (e.type === 'user.message') { const c = say({ type: 'agent.tool_use', tool_use_id: 'c1', name: 'bash', input: {}, evaluated_permission: 'ask' }); say(idle('requires_action', { event_ids: [c.id] })); } });
  await expect((await v.session()).run('x', { approve: () => { throw new Error('approver broke'); } })).rejects.toThrow('approver broke');
});

test('agents and sessions send what the API takes', async () => {
  const w = world(() => {});
  await w.client.agents.create({ name: 'a', model: { provider: 'anthropic', id: 'm' } });
  await w.client.agents.update('agt_1', { version: 2, mcp_servers: [{ name: 'linear', url: 'https://x', secret: 'linear' }] });
  await w.client.agents.list({ limit: 5, includeArchived: true });
  await w.client.agents.archive('agt_1');
  const s = await w.client.sessions.create({ agent: 'agt_1' });
  await w.client.sessions.list({ agent: 'agt_1' });
  await s.files.write('a b.txt', 'hi');
  await s.fork({ title: 'copy' });
  await s.delete();
  expect(w.paths).toEqual([
    'POST /v1/agents', 'POST /v1/agents/agt_1', 'GET /v1/agents?limit=5&include_archived=true', 'POST /v1/agents/agt_1/archive',
    'POST /v1/sessions', 'GET /v1/sessions?agent_id=agt_1', 'PUT /v1/sessions/ses_1/files?path=a%20b.txt',
    'POST /v1/sessions/ses_1/fork', 'DELETE /v1/sessions/ses_1',
  ]);
});

const pay = { type: 'agent.custom_tool_use', custom_tool_use_id: 'p1', name: 'pay', input: {}, evaluated_permission: 'ask' };
const waits = (id: string) => idle('requires_action', { event_ids: [id] });
/** Asks for `pay`; once allowed waits for its result; ends after that, or after a denial. */
const paying: Step = (say, e) => {
  if (e.type === 'user.message') say(waits(say(pay).id));
  if (e.type === 'user.tool_confirmation') say(e.result === 'allow' ? waits('evt_2') : idle());
  if (e.type === 'user.custom_tool_result') { say(message('paid')); say(idle()); }
};

test('a custom tool never runs before its approval, however often the wait is said again', async () => {
  for (const verdict of [false, true]) {
    const w = world(paying);
    let ran = 0;
    const r = await (await w.session()).run('pay', {
      approve: async () => { w.say(waits('evt_2')); await Bun.sleep(30); expect(ran).toBe(0); return verdict; },
      tools: { pay: () => { ran++; return 'ok'; } },
    });
    expect({ ran, end: r.stop_reason.type }).toEqual({ ran: verdict ? 1 : 0, end: 'end_turn' });
  }
});

test('a run joined by its clientId answers nothing that was answered, with or without the tools', async () => {
  const w = world(paying);
  let ran = 0; let asked = 0;
  const opts = { clientId: 'm1', approve: () => { asked++; return true; }, tools: { pay: () => { ran++; return 'ok'; } } };
  const s = await w.session();
  await s.run('pay', opts);
  expect((await s.run('pay', opts)).text).toBe('paid');
  expect(await s.run('pay', { clientId: 'm1' })).toMatchObject({ text: 'paid', pending: [], stop_reason: { type: 'end_turn' } });
  expect({ ran, asked }).toEqual({ ran: 1, asked: 1 });
});

test('aborting while the message is on its way stops the agent; before one is taken, run() rejects and nothing runs', async () => {
  const stop = new AbortController();
  const w = world((say, e) => { if (e.type === 'user.message') say({ type: 'session.status_running' }); if (e.type === 'user.interrupt') say(idle('interrupted')); },
    { post: async (n, commit) => { if (n === 1) { stop.abort(); await Bun.sleep(20); } return commit(); } });
  expect((await (await w.session()).run('go', { signal: stop.signal })).stop_reason.type).toBe('interrupted');
  const early = new AbortController();
  const v = world(() => {}, { post: () => { early.abort(new Error('never mind')); return Response.json({ error: 'starting', code: 'session_provisioning' }, { status: 409 }); } });
  await expect((await v.session()).run('go', { signal: early.signal })).rejects.toThrow('never mind');
  expect(v.log).toEqual([]);
});

test('a stream refused for a moment is opened again', async () => {
  let n = 0;
  const w = world((say, e) => { if (e.type === 'user.message') { say(message('ok')); say(idle()); } }, { stream: () => (n++ ? null : Response.json({ error: 'slow down' }, { status: 429 })) });
  expect((await (await w.session()).run('go')).text).toBe('ok');
});

test('a quiet run asks the session: a stopped one fails it, a call an older worker did not repeat is found', async () => {
  const w = world(() => {}, { info: () => ({ worker_status: 'stopped' }) });
  const stopped = (await w.session()).run('go');
  let first: any;
  const v = world(() => {}, { info: () => ({ worker_status: 'ready', pending_event_ids: first ? [first.id] : [], last_event_seq: v.log.length }) });
  first = v.say({ type: 'agent.tool_use', tool_use_id: 'c1', name: 'bash', input: {}, evaluated_permission: 'ask' });
  const waiting = (await v.session()).run('and?');
  await expect(stopped).rejects.toThrow('is stopped');
  expect(await waiting).toMatchObject({ pending: [{ name: 'bash' }], stop_reason: { type: 'requires_action' } });
}, 20_000);

test('two runs of one client on a session run a waiting tool once', async () => {
  let n = 0;
  const w = world((say, e) => { if (e.type === 'user.message' && n++) say(waits('evt_2')); else paying(say, e); });
  let ran = 0;
  const s = await w.session();
  const opts = { approve: () => true, tools: { pay: async () => { ran++; if (ran === 1) void second(); await Bun.sleep(60); return 'ok'; } } };
  let other: Promise<any> | undefined;
  const second = () => (other = s.run('hello?', opts));
  await s.run('pay', opts);
  expect((await other).text).toBe('paid');
  expect(ran).toBe(1);
});

test('aborted while the answer to a message is lost: it is settled, then the agent is stopped', async () => {
  const stop = new AbortController();
  const w = world((say, e) => { if (e.type === 'user.message') say({ type: 'session.status_running' }); if (e.type === 'user.interrupt') say(idle('interrupted')); },
    { post: (n, commit) => { const r = commit(); if (n > 1) return r; stop.abort(); return Response.json({ error: 'timeout' }, { status: 524 }); } });
  expect((await (await w.session()).run('go', { signal: stop.signal })).stop_reason.type).toBe('interrupted');
  expect(w.log.filter((e) => e.type === 'user.message').length).toBe(1);
});

test('a result refused for a moment is sent again, and the tool is not run again', async () => {
  let refused = 0;
  const w = world(paying, { post: (n, commit) => (n === 3 && !refused++ ? Response.json({ error: 'slow down' }, { status: 429 }) : commit()) });
  let ran = 0;
  expect((await (await w.session()).run('pay', { approve: () => true, tools: { pay: () => { ran++; return 'ok'; } } })).text).toBe('paid');
  expect({ ran, refused }).toEqual({ ran: 1, refused: 1 });
});

test('a message that was taken stays so, whatever the next answer says', async () => {
  const stop = new AbortController();
  const w = world((say, e) => { if (e.type === 'user.message') say({ type: 'session.status_running' }); if (e.type === 'user.interrupt') say(idle('interrupted')); },
    { post: (n, commit) => { if (n === 2) return Response.json({ error: 'slow down' }, { status: 429 }); const r = commit(); if (n > 1) return r; stop.abort(); return Response.json({ error: 'timeout' }, { status: 524 }); } });
  expect((await (await w.session()).run('go', { signal: stop.signal })).stop_reason.type).toBe('interrupted');
});
