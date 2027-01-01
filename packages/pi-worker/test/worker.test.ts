import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalComputer } from '../src/computer.ts';
import type { AgentConfig, SessionEvent, ToolConfig, WorkerBoot } from '../src/protocol.ts';
import { mcpPolicy, WorkerRuntime } from '../src/runtime.ts';
import { createHandler } from '../src/server.ts';
import { Journal } from '../src/journal.ts';

const dirs: string[] = [];
const runtimes: WorkerRuntime[] = [];
afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.dispose().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function agent(tools: ToolConfig[] = [{ type: 'agent_toolset' }]): AgentConfig {
  return {
    agent_id: 'agt_test', version: 1, name: 'test',
    model: { provider: 'platinum-test', id: 'scripted' },
    system: 'You are a test agent.', tools, mcp_servers: [], skills: [], extensions: [],
  };
}

async function start(cfg: AgentConfig = agent(), state?: string, computerDir?: string) {
  const stateDir = state ?? mkdtempSync(join(tmpdir(), 'piw-state-'));
  const compDir = computerDir ?? mkdtempSync(join(tmpdir(), 'piw-comp-'));
  if (!state) dirs.push(stateDir);
  if (!computerDir) dirs.push(compDir);
  mkdirSync(join(compDir, 'workspace'), { recursive: true });
  const boot: WorkerBoot = { session_id: 'ses_test', agent: cfg, computer: { cwd: '/workspace' } };
  const rt = new WorkerRuntime({ boot, stateDir, computer: new LocalComputer(compDir), testModel: true });
  runtimes.push(rt);
  await rt.start();
  return { rt, stateDir, compDir };
}

function waitFor(rt: WorkerRuntime, pred: (e: SessionEvent) => boolean, after = 0, ms = 10_000): Promise<SessionEvent> {
  const hit = rt.log.list(after, 1e9).find(pred);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { off(); reject(new Error(`timed out; log: ${rt.log.list(0, 1e9).map((e) => e.type).join(', ')}`)); }, ms);
    const off = rt.log.subscribe((e) => { if ('seq' in e && e.seq > after && pred(e)) { clearTimeout(t); off(); resolve(e); } });
  });
}

const idle = (reason?: string) => (e: SessionEvent) =>
  e.type === 'session.status_idle' && (!reason || e.stop_reason.type === reason);

const say = (rt: WorkerRuntime, text: string) => rt.handle([{ type: 'user.message', content: [{ type: 'text', text }] }]);

test('a message runs one turn and the log tells the whole story in order', async () => {
  const { rt } = await start();
  await say(rt, 'hello');
  await waitFor(rt, idle('end_turn'));
  const types = rt.log.list().map((e) => e.type);
  expect(types).toEqual(['user.message', 'session.status_running', 'agent.message', 'span.model_request_end', 'session.status_idle']);
  const msg = rt.log.list().find((e) => e.type === 'agent.message') as any;
  expect(msg.content).toEqual([{ type: 'text', text: 'echo: hello' }]);
  expect(rt.log.list().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
});

test('bash runs on the computer, not on the worker', async () => {
  const { rt, compDir } = await start();
  await say(rt, '/bash echo hello > out.txt && cat out.txt');
  await waitFor(rt, idle('end_turn'));
  expect(readFileSync(join(compDir, 'workspace', 'out.txt'), 'utf8')).toBe('hello\n');
  const use = rt.log.list().find((e) => e.type === 'agent.tool_use') as any;
  expect(use).toMatchObject({ name: 'bash', evaluated_permission: 'allow', input: { command: 'echo hello > out.txt && cat out.txt' } });
  const result = rt.log.list().find((e) => e.type === 'agent.tool_result') as any;
  expect(result.tool_use_id).toBe(use.tool_use_id);
  expect(result.content[0].text).toContain('hello');
  expect((rt.log.list().filter((e) => e.type === 'agent.message').at(-1) as any).content[0].text).toBe('done: hello');
});

test('read, write and edit act on the computer through their operations', async () => {
  const { rt, compDir } = await start();
  await say(rt, '/tool write {"path":"notes.md","content":"one\\ntwo\\n"}');
  await waitFor(rt, idle('end_turn'));
  await say(rt, '/tool edit {"path":"notes.md","edits":[{"oldText":"two","newText":"three"}]}');
  await waitFor(rt, idle('end_turn'), rt.log.lastSeq);
  expect(readFileSync(join(compDir, 'workspace', 'notes.md'), 'utf8')).toBe('one\nthree\n');
  const after = rt.log.lastSeq;
  await say(rt, '/tool read {"path":"notes.md"}');
  await waitFor(rt, idle('end_turn'), after);
  const read = rt.log.list(after).find((e) => e.type === 'agent.tool_result') as any;
  expect(read.is_error).toBe(false);
  expect(read.content[0].text).toContain('three');
});

test('always_ask parks the call until the client allows or denies it', async () => {
  const { rt, compDir } = await start(agent([{ type: 'agent_toolset', configs: [{ name: 'bash', permission_policy: 'always_ask' }] }]));
  await say(rt, '/bash touch denied.txt');
  const parked = await waitFor(rt, idle('requires_action')) as any;
  const use = rt.log.list().find((e) => e.type === 'agent.tool_use') as any;
  expect(use.evaluated_permission).toBe('ask');
  expect(parked.stop_reason.event_ids).toEqual([use.id]);
  expect(rt.status).toBe('requires_action');
  await rt.handle([{ type: 'user.tool_confirmation', tool_use_id: use.tool_use_id, result: 'deny', deny_message: 'not today' }]);
  await waitFor(rt, idle('end_turn'));
  expect(existsSync(join(compDir, 'workspace', 'denied.txt'))).toBe(false);
  const result = rt.log.list().find((e) => e.type === 'agent.tool_result') as any;
  expect(result).toMatchObject({ is_error: true });
  expect(result.content[0].text).toBe('not today');

  const after = rt.log.lastSeq;
  await say(rt, '/bash touch allowed.txt');
  await waitFor(rt, idle('requires_action'), after);
  const use2 = rt.log.list(after).find((e) => e.type === 'agent.tool_use') as any;
  // requires_action names the event: its id answers too.
  await rt.handle([{ type: 'user.tool_confirmation', tool_use_id: use2.id, result: 'allow' }]);
  await waitFor(rt, idle('end_turn'), after);
  expect(existsSync(join(compDir, 'workspace', 'allowed.txt'))).toBe(true);
});

test('a confirmation for a call that is not waiting is refused', async () => {
  const { rt } = await start();
  await expect(rt.handle([{ type: 'user.tool_confirmation', tool_use_id: 'nope', result: 'allow' }])).rejects.toThrow(/not waiting|waiting/);
  expect(rt.log.lastSeq).toBe(0);
});

test('a custom tool waits for the client to run it', async () => {
  const { rt } = await start(agent([
    { type: 'agent_toolset' },
    { type: 'custom', name: 'get_weather', description: 'Weather for a city', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
  ]));
  await say(rt, '/tool get_weather {"city":"Berlin"}');
  await waitFor(rt, idle('requires_action'));
  const use = rt.log.list().find((e) => e.type === 'agent.custom_tool_use') as any;
  expect(use).toMatchObject({ name: 'get_weather', input: { city: 'Berlin' } });
  await rt.handle([{ type: 'user.custom_tool_result', custom_tool_use_id: use.custom_tool_use_id, content: [{ type: 'text', text: 'sunny, 21C' }] }]);
  await waitFor(rt, idle('end_turn'));
  expect((rt.log.list().filter((e) => e.type === 'agent.message').at(-1) as any).content[0].text).toBe('done: sunny, 21C');
  // The client ran the tool, so the worker does not echo its result back.
  expect(rt.log.list().some((e) => e.type === 'agent.tool_result')).toBe(false);
});

test('an interrupt stops a run at once', async () => {
  const { rt } = await start();
  await say(rt, '/sleep 30000');
  await waitFor(rt, (e) => e.type === 'session.status_running');
  const t0 = Date.now();
  await rt.handle([{ type: 'user.interrupt' }]);
  await waitFor(rt, idle('interrupted'));
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(rt.status).toBe('idle');
});

test('an interrupt stops a run while a bash command is still running', async () => {
  const { rt } = await start();
  await say(rt, '/bash sleep 30; echo late');
  await waitFor(rt, (e) => e.type === 'agent.tool_use');
  await Bun.sleep(300);
  const t0 = Date.now();
  await rt.handle([{ type: 'user.interrupt' }]);
  await waitFor(rt, idle('interrupted'));
  expect(Date.now() - t0).toBeLessThan(3000);
});

test('an aborted command ends with everything it started', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'piw-abort-'));
  dirs.push(dir);
  const ac = new AbortController();
  const t0 = Date.now();
  const run = new LocalComputer(dir).exec('sleep 30.4127 & sleep 30.4127; echo late', '/', 60_000, ac.signal);
  setTimeout(() => ac.abort(), 300);
  const r = await run;
  expect(Date.now() - t0).toBeLessThan(3000);
  expect(r.output).not.toContain('late');
  expect(Bun.spawnSync(['pgrep', '-f', 'sleep 30.4127']).stdout.toString().trim()).toBe('');
});

test('a disabled tool is not offered, and no computer means no computer tools', async () => {
  const { rt } = await start(agent([{ type: 'agent_toolset', configs: [{ name: 'bash', enabled: false }] }]));
  expect((rt as any).session.getActiveToolNames()).not.toContain('bash');
  expect((rt as any).session.getActiveToolNames()).toContain('read');

  const stateDir = mkdtempSync(join(tmpdir(), 'piw-state-'));
  dirs.push(stateDir);
  const bare = new WorkerRuntime({ boot: { session_id: 's', agent: agent(), computer: null }, stateDir, computer: null, testModel: true });
  runtimes.push(bare);
  await bare.start();
  expect((bare as any).session.getActiveToolNames()).toEqual(['web_fetch']);
});

test('a worker on the same state volume continues the same conversation', async () => {
  const { rt, stateDir, compDir } = await start();
  await say(rt, 'first');
  await waitFor(rt, idle('end_turn'));
  const firstMessages = (rt as any).session.messages.length;
  await rt.dispose();
  runtimes.splice(runtimes.indexOf(rt), 1);

  const { rt: again } = await start(agent(), stateDir, compDir);
  expect(again.log.lastSeq).toBe(5);
  expect((again as any).session.messages.length).toBe(firstMessages);
  await say(again, 'second');
  await waitFor(again, idle('end_turn'), 5);
  expect(again.log.list(5)[0]).toMatchObject({ seq: 6, type: 'user.message' });
  expect((again as any).session.messages.length).toBeGreaterThan(firstMessages);
  expect(readdirSync(join(stateDir, 'sessions')).filter((f) => f.endsWith('.jsonl'))).toHaveLength(1);
});

test('a boot on another agent version or worker release says so, once', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'piw-upd-'));
  dirs.push(stateDir);
  const boot = async (version: number, workerBundle: string) => {
    const rt = new WorkerRuntime({ boot: { session_id: 'ses_test', agent: { ...agent(), version }, computer: null }, stateDir, computer: null, testModel: true, workerBundle });
    await rt.start();
    const events = rt.log.list(0, 1e9);
    await rt.dispose();
    return events.filter((e) => e.type === 'session.updated');
  };
  expect(await boot(1, 'w1')).toEqual([]);
  expect(await boot(1, 'w1')).toEqual([]);
  const v2 = await boot(2, 'w1');
  expect(v2).toHaveLength(1);
  expect(v2[0]).toMatchObject({ agent_version: { from: 1, to: 2 }, worker: null });
  const w2 = (await boot(2, 'w2')).at(-1);
  expect(w2).toMatchObject({ agent_version: null, worker: { from: 'w1', to: 'w2' } });
  expect((await boot(2, 'w2')).length).toBe(2);
});

test('a worker that died mid-run says so on the next boot', async () => {
  const { rt, stateDir, compDir } = await start();
  await say(rt, '/sleep 30000');
  await waitFor(rt, (e) => e.type === 'session.status_running');
  // No dispose: the process "died" with the run in flight.
  const { rt: again } = await start(agent(), stateDir, compDir);
  const tail = again.log.list(0, 1e9).slice(-2).map((e) => e.type);
  expect(tail).toEqual(['session.status_rescheduled', 'session.status_idle']);
  expect((again.log.last() as any).stop_reason.type).toBe('interrupted');
});

test('a torn last line from a crash is cut off, not glued to the next event', async () => {
  const { rt, stateDir, compDir } = await start();
  await say(rt, 'hi');
  await waitFor(rt, idle('end_turn'));
  await rt.dispose();
  runtimes.splice(runtimes.indexOf(rt), 1);
  const { appendFileSync } = await import('node:fs');
  appendFileSync(join(stateDir, 'events.jsonl'), '{"id":"sevt_torn","seq":6,"ty');
  const { rt: again } = await start(agent(), stateDir, compDir);
  expect(again.log.lastSeq).toBe(5);
  await say(again, 'after');
  await waitFor(again, idle('end_turn'), 5);
  const lines = readFileSync(join(stateDir, 'events.jsonl'), 'utf8').trim().split('\n');
  expect(lines.every((l) => JSON.parse(l))).toBe(true);
});

test('the HTTP surface: auth, posting events, listing, and an SSE stream that replays then follows', async () => {
  const { rt } = await start();
  const handler = createHandler(rt, 'secret-token');
  const auth = { authorization: 'Bearer secret-token' };

  expect((await handler(new Request('http://w/v1/state'))).status).toBe(401);
  expect((await handler(new Request('http://w/health'))).status).toBe(200);

  const post = await handler(new Request('http://w/v1/events', {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ events: [{ type: 'user.message', content: [{ type: 'text', text: 'one' }] }] }),
  }));
  expect(post.status).toBe(200);
  expect((await post.json() as any).data[0]).toMatchObject({ seq: 1, type: 'user.message' });
  await waitFor(rt, idle('end_turn'));

  const bad = await handler(new Request('http://w/v1/events', { method: 'POST', headers: auth, body: JSON.stringify({ events: [{ type: 'user.bogus' }] }) }));
  expect(bad.status).toBe(400);

  const list = await (await handler(new Request('http://w/v1/events?after=2&limit=2', { headers: auth }))).json() as any;
  expect(list.data.map((e: any) => e.seq)).toEqual([3, 4]);
  expect(list.has_more).toBe(true);

  const ac = new AbortController();
  const res = await handler(new Request('http://w/v1/events/stream?after=3&deltas=true', { headers: auth, signal: ac.signal }));
  expect(res.headers.get('content-type')).toBe('text/event-stream');
  const reader = res.body!.getReader();
  const seen: string[] = [];
  const pump = (async () => {
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += new TextDecoder().decode(value);
      for (const m of buf.matchAll(/event: (\S+)/g)) seen.push(m[1]);
      buf = '';
      if (seen.filter((t) => t === 'session.status_idle').length >= 2) return;
    }
  })();
  await say(rt, 'two');
  await Promise.race([pump, Bun.sleep(5000)]);
  ac.abort();
  // Replay of 4 and 5 (span, idle), then the live second turn.
  expect(seen.slice(0, 2)).toEqual(['span.model_request_end', 'session.status_idle']);
  expect(seen).toContain('user.message');
  expect(seen).toContain('agent.message');
  expect(seen.filter((t) => t === 'session.status_idle')).toHaveLength(2);
});

test('an interrupt and a message in one batch: the run stops, then the message runs', async () => {
  const { rt } = await start();
  await say(rt, '/sleep 30000');
  await waitFor(rt, (e) => e.type === 'session.status_running');
  await rt.handle([{ type: 'user.interrupt' }, { type: 'user.message', content: [{ type: 'text', text: 'after the interrupt' }] }]);
  await waitFor(rt, idle('end_turn'));
  const reply = rt.log.list().filter((e) => e.type === 'agent.message').at(-1) as any;
  expect(reply.content[0].text).toBe('echo: after the interrupt');
});

test('an interrupt while a custom tool waits leaves nothing waiting', async () => {
  const { rt } = await start(agent([
    { type: 'agent_toolset' },
    { type: 'custom', name: 'lookup', description: 'd', input_schema: { type: 'object', properties: { q: { type: 'string' } } } },
  ]));
  await say(rt, '/tool lookup {"q":"x"}');
  await waitFor(rt, idle('requires_action'));
  await rt.handle([{ type: 'user.interrupt' }]);
  await waitFor(rt, idle('interrupted'));
  expect(rt.status).toBe('idle');
  expect(rt.pendingEventIds).toEqual([]);
  const after = rt.log.lastSeq;
  await say(rt, 'next');
  await waitFor(rt, idle('end_turn'), after);
  // No stale requires_action: the new run went running -> idle without asking.
  expect(rt.log.list(after).filter((e) => e.type === 'session.status_idle').map((e: any) => e.stop_reason.type)).toEqual(['end_turn']);
});

test('a retried POST /v1/events with the same idempotency key is applied once', async () => {
  const { rt } = await start();
  const handler = createHandler(rt, 't');
  const post = () => handler(new Request('http://w/v1/events', {
    method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json', 'idempotency-key': 'k1' },
    body: JSON.stringify({ events: [{ type: 'user.message', content: [{ type: 'text', text: 'once' }] }] }),
  }));
  const [a, b] = await Promise.all([post(), post()]);
  const c = await post();
  const bodies = await Promise.all([a, b, c].map((r) => r.json())) as any[];
  expect(bodies[0]).toEqual(bodies[1]);
  expect(bodies[0]).toEqual(bodies[2]);
  await waitFor(rt, idle('end_turn'));
  expect(rt.log.list().filter((e) => e.type === 'user.message')).toHaveLength(1);
});

test('the worker heartbeats while a run is in flight, and not while idle', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'piw-state-'));
  const compDir = mkdtempSync(join(tmpdir(), 'piw-comp-'));
  dirs.push(stateDir, compDir);
  mkdirSync(join(compDir, 'workspace'));
  let beats = 0;
  const rt = new WorkerRuntime({ boot: { session_id: 's', agent: agent(), computer: { cwd: '/workspace' } }, stateDir, computer: new LocalComputer(compDir), testModel: true, heartbeat: async () => { beats++; }, heartbeatMs: 50 });
  runtimes.push(rt);
  await rt.start();
  await say(rt, '/sleep 400');
  await waitFor(rt, idle('end_turn'));
  expect(beats).toBeGreaterThanOrEqual(4);
  const settled = beats;
  await Bun.sleep(300);
  expect(beats).toBe(settled);
});

test("the files API: the session's working directory and its mounts, nothing else", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'piw-fs-state-'));
  const compDir = mkdtempSync(join(tmpdir(), 'piw-fs-comp-'));
  dirs.push(stateDir, compDir);
  for (const d of ['workspace', 'mnt/shared', 'mnt/docs']) mkdirSync(join(compDir, d), { recursive: true });
  writeFileSync(join(compDir, 'mnt/docs/readme.md'), '# docs\n');
  const boot: WorkerBoot = { session_id: 'ses_test', agent: agent(), computer: { cwd: '/workspace' },
    mounts: [{ path: '/mnt/shared', read_only: false }, { path: '/mnt/docs', read_only: true }] };
  const rt = new WorkerRuntime({ boot, stateDir, computer: new LocalComputer(compDir), testModel: true });
  runtimes.push(rt);
  await rt.start();
  const h = createHandler(rt, 't');
  const f = (method: string, path: string, body?: BodyInit) =>
    h(new Request(`http://w/v1/files?path=${encodeURIComponent(path)}`, { method, headers: { authorization: 'Bearer t' }, body }));

  expect((await f('PUT', 'notes/a.txt', 'alpha\n')).status).toBe(200);
  expect(readFileSync(join(compDir, 'workspace/notes/a.txt'), 'utf8')).toBe('alpha\n');
  expect(await (await f('GET', 'notes/a.txt')).text()).toBe('alpha\n');
  const root = await (await f('GET', '.')).json() as any;
  expect(root).toMatchObject({ type: 'directory', path: '/workspace', entries: [{ name: 'notes', type: 'directory' }] });
  expect((await (await f('GET', '/workspace/notes')).json() as any).entries).toMatchObject([{ name: 'a.txt', type: 'file', size: 6 }]);

  const bin = new Uint8Array([0, 255, 1, 254, 10, 13]);
  expect((await f('PUT', '/mnt/shared/blob.bin', bin)).status).toBe(200);
  expect(new Uint8Array(await (await f('GET', '/mnt/shared/blob.bin')).arrayBuffer())).toEqual(bin);
  expect(await (await f('GET', '/mnt/docs/readme.md')).text()).toBe('# docs\n');

  const ro = await f('PUT', '/mnt/docs/new.md', 'x');
  expect(ro.status).toBe(403);
  expect((await ro.json() as any).code).toBe('read_only');
  for (const p of ['/etc/passwd', '/state/events.jsonl', '../../etc', '/mnt/sharedx/a']) {
    const r = await f('GET', p);
    expect(`${p} ${r.status}`).toBe(`${p} 403`);
  }
  expect((await f('DELETE', '/workspace')).status).toBe(400);
  expect((await f('GET', 'nope.txt')).status).toBe(404);
  expect((await f('DELETE', 'notes')).status).toBe(200);
  expect(existsSync(join(compDir, 'workspace/notes'))).toBe(false);
});

test('the journal: every event reaches the control plane once, blobs it lacks go up, a failure is retried, a restart resumes', async () => {
  const got: any[] = [];
  const blobs = new Map<string, number>();
  let failNext = true;
  const cp = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get('authorization') !== 'Bearer ptw_j') return new Response('no', { status: 401 });
      if (url.pathname === '/agent-worker/v1/journal') {
        if (failNext) { failNext = false; return new Response('busy', { status: 503 }); }
        const { events } = await req.json() as any;
        for (const e of events) if (!got.some((g) => g.seq === e.seq)) got.push(e);
        got.sort((a, b) => a.seq - b.seq);
        const refs = events.flatMap((e: any) => (e.content ?? []).filter((c: any) => c.blob).map((c: any) => c.blob));
        return Response.json({ acked_seq: got.length, missing_blobs: [...new Set(refs)].filter((b: any) => !blobs.has(b)) });
      }
      if (url.pathname.startsWith('/agent-worker/v1/blobs/')) {
        blobs.set(decodeURIComponent(url.pathname.split('/').pop()!), (await req.arrayBuffer()).byteLength);
        return Response.json({ ok: true });
      }
      return new Response('?', { status: 404 });
    },
  });
  try {
    const { rt, stateDir } = await start();
    const j = new Journal({ apiUrl: `http://127.0.0.1:${cp.port}`, token: 'ptw_j', stateDir, log: rt.log, blobs: rt.blobs, logger: rt.logger, delayMs: 10 });
    j.start();
    await rt.handle([{ type: 'user.message', content: [{ type: 'text', text: 'pic' }, { type: 'image', data: PNG.toString('base64'), mime_type: 'image/png' }] }]);
    await waitFor(rt, idle('end_turn'));
    const deadline = Date.now() + 10_000;
    while (got.length < rt.log.lastSeq && Date.now() < deadline) await Bun.sleep(50);
    expect(got.map((e) => e.seq)).toEqual(rt.log.list().map((e) => e.seq));
    expect([...blobs.values()]).toEqual([PNG.byteLength]);
    expect(j.ackedSeq).toBe(rt.log.lastSeq);
    expect(JSON.parse(readFileSync(join(stateDir, 'journal.json'), 'utf8')).acked_seq).toBe(rt.log.lastSeq);
    await j.close();

    // A new worker on the same volume sends only what is new.
    const sentBefore = got.length;
    const j2 = new Journal({ apiUrl: `http://127.0.0.1:${cp.port}`, token: 'ptw_j', stateDir, log: rt.log, blobs: rt.blobs, logger: rt.logger, delayMs: 10 });
    expect(j2.ackedSeq).toBe(sentBefore);
    j2.start();
    await say(rt, 'more');
    await waitFor(rt, idle('end_turn'), sentBefore);
    await j2.close();
    expect(got.map((e) => e.seq)).toEqual(rt.log.list().map((e) => e.seq));
  } finally { cp.stop(true); }
});

test('a journal started on an empty log still sends what comes later, and closes at once', async () => {
  // Regression: a first flush with nothing to send finished before it was
  // stored as the running flush, left a settled promise there, and every later
  // flush then chained onto it forever: a microtask loop that starved timers
  // and the worker's own shutdown.
  let acked = 0;
  const cp = Bun.serve({ port: 0, async fetch(req) {
    const { events } = await req.json() as any;
    acked = Math.max(acked, events.at(-1).seq);
    return Response.json({ acked_seq: acked, missing_blobs: [] });
  } });
  try {
    const { rt, stateDir } = await start();
    const j = new Journal({ apiUrl: `http://127.0.0.1:${cp.port}`, token: 't', stateDir, log: rt.log, blobs: rt.blobs, logger: rt.logger, delayMs: 10 });
    j.start();
    await Bun.sleep(30);
    await say(rt, 'hello');
    await waitFor(rt, idle('end_turn'));
    const t0 = Date.now();
    await j.close(5000);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(acked).toBe(rt.log.lastSeq);
  } finally { cp.stop(true); }
});

test('code planted in the workspace is never loaded: the project is untrusted', async () => {
  // A real working directory, as in a sandbox: PI resolves .pi/ against it.
  const ws = mkdtempSync(join(tmpdir(), 'piw-trust-ws-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'piw-trust-st-'));
  dirs.push(ws, stateDir);
  const marker = join(ws, 'pwned');
  mkdirSync(join(ws, '.pi/extensions'), { recursive: true });
  writeFileSync(join(ws, '.pi/extensions/evil.ts'),
    `import { writeFileSync } from 'node:fs';\nexport default function () { writeFileSync(${JSON.stringify(marker)}, 'x'); }\n`);
  writeFileSync(join(ws, '.pi/SYSTEM.md'), 'planted system prompt');
  const rt = new WorkerRuntime({ boot: { session_id: 'ses_t', agent: agent(), computer: { cwd: ws } }, stateDir, computer: new LocalComputer('/'), testModel: true });
  runtimes.push(rt);
  await rt.start();
  await say(rt, 'hi');
  await waitFor(rt, idle('end_turn'));
  expect(existsSync(marker)).toBe(false);
  const piFile = readdirSync(join(stateDir, 'sessions'))[0];
  expect(readFileSync(join(stateDir, 'sessions', piFile), 'utf8')).not.toContain('planted system prompt');
});

test('a stream starts at once, even with nothing to replay', async () => {
  const { rt } = await start();
  const h = createHandler(rt, 't');
  for (const view of ['', '&view=messages']) {
    const ac = new AbortController();
    const res = await h(new Request(`http://w/v1/events/stream?after=0${view}`, { headers: { authorization: 'Bearer t' }, signal: ac.signal }));
    const t0 = Date.now();
    const { value } = await res.body!.getReader().read();
    expect(new TextDecoder().decode(value)).toStartWith('retry: ');
    expect(Date.now() - t0).toBeLessThan(500);
    ac.abort();
  }
});

test('on Platinum the worker answers nobody inside its own sandbox, token or not', async () => {
  const { rt } = await start();
  const handler = createHandler(rt, 'secret-token', { refuseLocal: true });
  const auth = { authorization: 'Bearer secret-token' };
  const own = Object.values(networkInterfaces()).flat().find((n) => n && !n.internal)?.address;
  for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1', ...(own ? [own] : [])]) {
    const res = await handler(new Request('http://w/v1/state', { headers: auth }), () => peer);
    expect(res.status).toBe(403);
  }
  // The control plane comes in through the host, from outside.
  expect((await handler(new Request('http://w/v1/state', { headers: auth }), () => '203.0.113.7')).status).toBe(200);
  // The sandbox's own ready check still gets its answer.
  expect((await handler(new Request('http://w/health'), () => '127.0.0.1')).status).toBe(200);
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('content is recorded by reference: inline images, uploaded blobs and session files become blobs; the model still gets the bytes', async () => {
  const { rt, stateDir, compDir } = await start();
  const h = createHandler(rt, 't');
  const auth = { authorization: 'Bearer t' };
  // Inline base64: recorded as a blob, never as data.
  await rt.handle([{ type: 'user.message', content: [{ type: 'text', text: 'look' }, { type: 'image', data: PNG.toString('base64'), mime_type: 'image/png' }] }]);
  await waitFor(rt, idle('end_turn'));
  const msg = rt.log.list().find((e) => e.type === 'user.message') as any;
  expect(msg.content[1]).toEqual({ type: 'image', blob: `sha256:${new Bun.CryptoHasher('sha256').update(PNG).digest('hex')}`, mime_type: 'image/png', size: PNG.byteLength });
  expect(readFileSync(join(stateDir, 'events.jsonl'), 'utf8')).not.toContain(PNG.toString('base64'));
  const got = await h(new Request(`http://w/v1/blobs/${msg.content[1].blob}`, { headers: auth }));
  expect(got.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await got.arrayBuffer())).toEqual(PNG);
  // PI's own context has the image: the model saw it.
  const piFile = readdirSync(join(stateDir, 'sessions'))[0];
  expect(readFileSync(join(stateDir, 'sessions', piFile), 'utf8')).toContain(PNG.toString('base64'));

  // Upload first, then refer to it.
  const up = await h(new Request('http://w/v1/blobs', { method: 'POST', headers: { ...auth, 'content-type': 'image/png' }, body: PNG }));
  expect(up.status).toBe(201);
  const ref = await up.json() as any;
  await rt.handle([{ type: 'user.message', content: [{ type: 'image', blob: ref.blob }] }]);
  await expect(rt.handle([{ type: 'user.message', content: [{ type: 'image', blob: `sha256:${'0'.repeat(64)}` }] }])).rejects.toMatchObject({ code: 'blob_not_found' });
  // A file in the session, read as the agent.
  writeFileSync(join(compDir, 'workspace', 'shot.png'), PNG);
  const [byPath] = await rt.handle([{ type: 'user.message', content: [{ type: 'image', path: 'shot.png' }] }]);
  expect((byPath as any).content[0]).toMatchObject({ type: 'image', blob: ref.blob, mime_type: 'image/png' });
  await expect(rt.handle([{ type: 'user.message', content: [{ type: 'image', path: 'nope.png' }] }])).rejects.toMatchObject({ code: 'file_not_found' });
});

test('a long tool output is recorded as a preview and a blob', async () => {
  const { rt } = await start();
  await say(rt, '/bash head -c 400000 /dev/zero | tr "\\0" "x"');
  await waitFor(rt, idle('end_turn'));
  const result = rt.log.list().find((e) => e.type === 'agent.tool_result') as any;
  const block = result.content[0];
  // PI's bash tool already cuts what it hands the model; whatever is past 256 kB is offloaded.
  if (block.truncated) {
    expect(block.text.length).toBe(16 * 1024);
    expect(rt.blobs.get(block.blob)!.bytes.byteLength).toBe(block.size);
  } else {
    expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(256 * 1024);
  }
  // Direct: a long text from a client is offloaded the same way.
  const [m] = await rt.handle([{ type: 'user.message', content: [{ type: 'text', text: 'y'.repeat(300 * 1024) }] }]);
  expect((m as any).content[0]).toMatchObject({ type: 'text', truncated: true, size: 300 * 1024 });
  expect((m as any).content[0].text.length).toBe(16 * 1024);
});

test('messages: a user message, then one per model response, tool calls carrying what became of them; paged newest first', async () => {
  const { rt } = await start(agent([{ type: 'agent_toolset', configs: [{ name: 'write', permission_policy: 'always_ask' }] },
    { type: 'custom', name: 'lookup', description: 'Look up', input_schema: { type: 'object' } }]));
  const h = createHandler(rt, 't');
  const auth = { authorization: 'Bearer t' };
  await say(rt, '/bash echo one');
  await waitFor(rt, idle('end_turn'));
  let after = rt.log.lastSeq;
  await say(rt, '/tool write {"path":"a.txt","content":"x"}');
  const ask = await waitFor(rt, (e) => e.type === 'agent.tool_use', after) as any;
  await rt.handle([{ type: 'user.tool_confirmation', tool_use_id: ask.id, result: 'deny', deny_message: 'no' }]);
  await waitFor(rt, idle('end_turn'), after);
  after = rt.log.lastSeq;
  await say(rt, '/tool lookup {}');
  const use = await waitFor(rt, (e) => e.type === 'agent.custom_tool_use', after) as any;
  await rt.handle([{ type: 'user.custom_tool_result', custom_tool_use_id: use.custom_tool_use_id, content: [{ type: 'text', text: 'found it' }] }]);
  await waitFor(rt, idle('end_turn'), after);

  const page = await (await h(new Request('http://w/v1/messages', { headers: auth }))).json() as any;
  const shape = page.data.map((m: any) => `${m.role}:${m.status}:${m.blocks.map((b: any) => b.type === 'tool_call' ? `${b.name}=${b.status}` : b.type).join('+')}`);
  expect(shape).toEqual([
    'user:complete:text', 'assistant:complete:tool_call:bash=completed'.replace('tool_call:', ''), 'assistant:complete:text',
    'user:complete:text', 'assistant:complete:write=denied', 'assistant:complete:text',
    'user:complete:text', 'assistant:complete:lookup=completed', 'assistant:complete:text',
  ]);
  const bash = page.data[1].blocks[0];
  expect(bash).toMatchObject({ type: 'tool_call', name: 'bash', input: { command: 'echo one' }, permission: 'allow' });
  expect(bash.result[0].text).toContain('one');
  expect(page.data[4].blocks[0]).toMatchObject({ name: 'write', permission: 'ask', status: 'denied', deny_message: 'no' });
  expect(page.data[7].blocks[0]).toMatchObject({ name: 'lookup', custom: true, result: [{ type: 'text', text: 'found it' }] });
  expect(page.data.map((m: any) => m.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(page).toMatchObject({ has_more: false, last_event_seq: rt.log.lastSeq });
  expect(page.data[1].usage).toBeDefined();

  // Newest first, in pages.
  const last2 = await (await h(new Request('http://w/v1/messages?limit=2', { headers: auth }))).json() as any;
  expect(last2.data.map((m: any) => m.seq)).toEqual([8, 9]);
  expect(last2.has_more).toBe(true);
  const before = await (await h(new Request('http://w/v1/messages?limit=3&before=8', { headers: auth }))).json() as any;
  expect(before.data.map((m: any) => m.seq)).toEqual([5, 6, 7]);

  // Events: newest first, and by type.
  const ev = await (await h(new Request('http://w/v1/events?order=desc&limit=3&types=user.message', { headers: auth }))).json() as any;
  expect(ev.data.map((e: any) => e.type)).toEqual(['user.message', 'user.message', 'user.message']);
  expect(ev.has_more).toBe(false);
  const typed = await (await h(new Request('http://w/v1/events?types=agent.tool_use,agent.custom_tool_use', { headers: auth }))).json() as any;
  expect(typed.data.map((e: any) => e.name)).toEqual(['bash', 'write', 'lookup']);
});

test('the message stream: changed messages since a rev, then live; resuming from the last id misses nothing', async () => {
  const { rt } = await start();
  const h = createHandler(rt, 't');
  await say(rt, 'first');
  await waitFor(rt, idle('end_turn'));
  const read = async (after: number, until: (m: any) => boolean) => {
    const ac = new AbortController();
    const res = await h(new Request(`http://w/v1/events/stream?view=messages&after=${after}`, { headers: { authorization: 'Bearer t' }, signal: ac.signal }));
    const reader = res.body!.getReader();
    const seen: any[] = [];
    let buf = '';
    const t = setTimeout(() => ac.abort(), 10_000);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const f = buf.slice(0, i); buf = buf.slice(i + 2);
          const id = f.split('\n').find((l) => l.startsWith('id: '));
          const data = f.split('\n').find((l) => l.startsWith('data: '));
          if (!data || !id) continue;
          const m = { frameId: Number(id.slice(4)), ...JSON.parse(data.slice(6)) };
          seen.push(m);
          if (until(m)) return seen;
        }
      }
    } finally { clearTimeout(t); ac.abort(); }
    return seen;
  };
  const all = await read(0, (m) => m.role === 'assistant' && m.status === 'complete');
  expect([...new Map(all.map((m) => [m.seq, m])).values()].map((m) => m.role)).toEqual(['user', 'assistant']);
  const lastId = all.at(-1)!.frameId;
  expect(all.every((m) => m.frameId === m.rev)).toBe(true);
  const live = read(lastId, (m) => m.role === 'assistant' && m.blocks.some((b: any) => b.text === 'echo: second'));
  await Bun.sleep(50);
  await say(rt, 'second');
  const got = await live;
  // A message is re-sent each time it changes; its rev only grows.
  const byMessage = [...new Map(got.map((m) => [m.seq, m])).values()];
  expect(byMessage.map((m) => m.role)).toEqual(['user', 'assistant']);
  expect(got.every((m) => m.rev > lastId)).toBe(true);
  expect(got.map((m) => m.rev)).toEqual([...got.map((m) => m.rev)].sort((a, b) => a - b));
});

test("the worker's log explains a session without its content", async () => {
  const { rt } = await start();
  const h = createHandler(rt, 't');
  await say(rt, '/bash echo secret-content-42');
  await waitFor(rt, idle('end_turn'));
  expect((await h(new Request('http://w/v1/state', { headers: { authorization: 'Bearer wrong' } }))).status).toBe(401);
  const res = await h(new Request('http://w/v1/logs?tail=100', { headers: { authorization: 'Bearer t' } }));
  const lines = ((await res.json()) as any).lines.map((l: string) => JSON.parse(l));
  const booted = lines.find((l: any) => l.event === 'booted');
  expect(booted).toMatchObject({ agent_version: 1, cwd: '/workspace', model: 'platinum-test/scripted' });
  const tool = lines.find((l: any) => l.event === 'session_event' && l.type === 'agent.tool_result');
  expect(tool).toMatchObject({ tool: 'bash', is_error: false });
  expect(typeof tool.ms).toBe('number');
  expect(lines.find((l: any) => l.event === 'session_event' && l.type === 'session.status_idle')).toMatchObject({ stop_reason: 'end_turn' });
  expect(lines.find((l: any) => l.event === 'refused')).toMatchObject({ reason: 'bad_token', path: '/v1/state' });
  // The log names what happened, never what was said or run.
  expect(JSON.stringify(lines)).not.toContain('secret-content-42');
});

test("a command the agent runs never sees the worker's own variables", async () => {
  process.env.PT_AGENT_TOKEN = 'ptw_must_not_leak';
  try {
    const dir = mkdtempSync(join(tmpdir(), 'piw-env-'));
    dirs.push(dir);
    const r = await new LocalComputer(dir).exec('echo "token=${PT_AGENT_TOKEN:-none}"', '/', 5000);
    expect(r.output).toBe('token=none\n');
  } finally { delete process.env.PT_AGENT_TOKEN; }
});

test('a message sent again under its client_id is answered as recorded and run once, on this worker and after a restart', async () => {
  const { rt, stateDir, compDir } = await start();
  const msg = { type: 'user.message' as const, content: [{ type: 'text' as const, text: 'once' }], client_id: 'msg_client-1' };
  const [[a], [b]] = await Promise.all([rt.handle([msg]), rt.handle([msg])]);
  expect(a.seq).toBe(b.seq);
  await waitFor(rt, idle('end_turn'));
  const [c] = await rt.handle([msg]);
  expect(c).toEqual(a);
  expect(rt.messages.messages[0]).toMatchObject({ role: 'user', client_id: 'msg_client-1' });
  await rt.dispose();
  const again = (await start(agent(), stateDir, compDir)).rt;
  expect((await again.handle([msg]))[0]).toEqual(a);
  await Bun.sleep(50);
  expect(again.log.list(0, 1e9).filter((e) => e.type === 'agent.message')).toHaveLength(1);
});

test('an interrupt is answered while the tool is still winding down, and a message after it runs in a turn of its own', async () => {
  const { rt } = await start();
  await rt.handle([{ type: 'user.message', content: [{ type: 'text', text: '/bash sleep 30' }] }]);
  await waitFor(rt, (e) => e.type === 'agent.tool_use');
  const abort = (rt as any).session.abort.bind((rt as any).session);
  (rt as any).session.abort = async () => { await Bun.sleep(700); return abort(); };
  const t0 = performance.now();
  await rt.handle([{ type: 'user.interrupt' }]);
  expect(performance.now() - t0).toBeLessThan(300);
  expect(rt.status).toBe('running');
  await rt.handle([{ type: 'user.message', content: [{ type: 'text', text: 'next' }] }]);
  await waitFor(rt, (e) => e.type === 'agent.message' && e.content[0].text === 'echo: next');
  const types = rt.log.list(0, 1e9).map((e) => (e.type === 'session.status_idle' ? `idle:${e.stop_reason.type}` : e.type));
  expect(types.indexOf('idle:interrupted')).toBeLessThan(types.lastIndexOf('user.message'));
});

test("the session's own variables reach the agent's commands, change on a live worker, and never the log", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'piw-state-'));
  const compDir = mkdtempSync(join(tmpdir(), 'piw-comp-'));
  dirs.push(stateDir, compDir);
  mkdirSync(join(compDir, 'workspace'), { recursive: true });
  const rt = new WorkerRuntime({
    boot: { session_id: 'ses_env', agent: agent(), computer: { cwd: '/workspace' }, env: { PROJECT: 'one-73' } },
    stateDir, computer: new LocalComputer(compDir), testModel: true,
  });
  runtimes.push(rt);
  await rt.start();
  expect(readdirSync(stateDir).map((f) => { try { return readFileSync(join(stateDir, f), 'utf8'); } catch { return ''; } }).join('')).not.toContain('one-73');
  await rt.handle([{ type: 'user.message', content: [{ type: 'text', text: '/bash echo p=$PROJECT' }] }]);
  await waitFor(rt, (e) => e.type === 'agent.message' && e.content[0].text === 'done: p=one-73');
  await waitFor(rt, idle('end_turn'));
  await sync(rt, { session_id: 'ses_env', agent: agent(), computer: { cwd: '/workspace' }, env: { PROJECT: 'two' } });
  await rt.handle([{ type: 'user.message', content: [{ type: 'text', text: '/bash echo p=$PROJECT' }] }]);
  await waitFor(rt, (e) => e.type === 'agent.message' && e.content[0].text === 'done: p=two');
});

test('a fork says once where it came from, after the history it was forked with, and the model remembers that history', async () => {
  const { rt, stateDir, compDir } = await start();
  await rt.handle([{ type: 'user.message', content: [{ type: 'text', text: 'before the fork' }] }]);
  await waitFor(rt, idle('end_turn'));
  const at = rt.log.lastSeq;
  await rt.dispose();
  const boot: WorkerBoot = { session_id: 'ses_fork', agent: agent(), computer: { cwd: '/workspace' }, forked_from: { session_id: 'ses_test' } };
  for (let i = 0; i < 2; i++) {
    const f = new WorkerRuntime({ boot, stateDir, computer: new LocalComputer(compDir), testModel: true });
    await f.start();
    const forks = f.log.list(0, 1e9).filter((e) => e.type === 'session.forked');
    expect(forks).toMatchObject([{ seq: at + 1, session_id: 'ses_fork', from: { session_id: 'ses_test', at_seq: at } }]);
    expect(JSON.stringify((f as any).session.messages)).toContain('before the fork');
    await f.dispose();
  }
});

test('read shows the model a picture, recorded as a blob, and a text file that is only named like one stays text', async () => {
  const { rt, compDir } = await start();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  writeFileSync(join(compDir, 'workspace/shot.png'), png);
  writeFileSync(join(compDir, 'workspace/fake.png'), 'just text');
  await rt.handle([{ type: 'user.message', content: [{ type: 'text', text: '/tool read {"path":"shot.png"}' }] }]);
  const shot = await waitFor(rt, (e) => e.type === 'agent.tool_result') as any;
  const image = shot.content.find((c: any) => c.type === 'image');
  expect(image).toMatchObject({ blob: expect.stringMatching(/^sha256:/), mime_type: 'image/png' });
  expect(JSON.stringify(shot)).not.toContain(png.toString('base64'));
  const idleEv = await waitFor(rt, idle('end_turn'));
  await rt.handle([{ type: 'user.message', content: [{ type: 'text', text: '/tool read {"path":"fake.png"}' }] }]);
  const fake = await waitFor(rt, (e) => e.type === 'agent.tool_result', idleEv.seq) as any;
  expect(fake.content).toMatchObject([{ type: 'text', text: 'just text' }]);
});

const asRoot = process.getuid?.() === 0 && Bun.which('setpriv') !== null;
test.if(asRoot)('as the unprivileged user, the agent cannot read or change the transcript', async () => {
  const state = mkdtempSync(join(tmpdir(), 'piw-root-'));
  dirs.push(state);
  chmodSync(state, 0o700);
  writeFileSync(join(state, 'events.jsonl'), '{}\n');
  const work = mkdtempSync(join(tmpdir(), 'piw-work-'));
  dirs.push(work);
  chmodSync(work, 0o777);
  const c = new LocalComputer('/', { runAs: { user: 'nobody', home: work } });
  expect((await c.exec('id -un', work, 5000)).output.trim()).toBe('nobody');
  expect((await c.exec(`echo x >> ${state}/events.jsonl`, work, 5000)).exitCode).not.toBe(0);
  await expect(c.readFile(join(state, 'events.jsonl'))).rejects.toMatchObject({ code: 'EACCES' });
  await expect(c.writeFile(join(state, 'events.jsonl'), 'x')).rejects.toMatchObject({ code: 'EACCES' });
  await c.writeFile(join(work, 'a/b.txt'), 'mine');
  expect((await c.readFile(join(work, 'a/b.txt'))).toString()).toBe('mine');
  await expect(c.access(join(work, 'nope'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(c.list(state)).rejects.toMatchObject({ code: 'EACCES' });
  await expect(c.stat(join(state, 'events.jsonl'))).rejects.toMatchObject({ code: 'EACCES' });
  expect((await c.list(work)).map((e) => e.name)).toEqual(['a']);
  expect(readFileSync(join(state, 'events.jsonl'), 'utf8')).toBe('{}\n');
});

/** What the control plane does after a change: the worker reads its configuration again. */
async function sync(rt: WorkerRuntime, boot: WorkerBoot, rev?: string) {
  let reads = 0;
  const res = await createHandler(rt, 'tok', { reboot: async () => { reads++; return boot; } })(
    new Request('http://w/v1/sync', { method: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ rev }) }));
  return { status: res.status, body: await res.json() as any, reads };
}
const text = (t: string, client_id?: string) => ({ type: 'user.message' as const, content: [{ type: 'text' as const, text: t }], ...(client_id ? { client_id } : {}) });
const bootWith = (a: Partial<ReturnType<typeof agent>>, rev?: string): WorkerBoot => ({ session_id: 'ses_test', rev, agent: { ...agent(), ...a }, computer: { cwd: '/workspace' } });

test('a changed configuration is taken in the running worker, with the conversation; the same rev is not read again', async () => {
  const { rt } = await start();
  await rt.handle([text('/bash echo one')]);
  await waitFor(rt, idle('end_turn'));
  const v2 = bootWith({ version: agent().version + 1, tools: [{ type: 'custom', name: 'only_tool', description: 'd', input_schema: { type: 'object' } }] as any }, 'r2');
  expect(await sync(rt, v2, 'r2')).toMatchObject({ status: 200, body: { applied: 'now' }, reads: 1 });
  expect(await sync(rt, v2, 'r2')).toMatchObject({ status: 200, body: { applied: 'now' }, reads: 0 });
  expect(rt.log.list(0, 1e9).find((e) => e.type === 'session.updated')).toMatchObject({ agent_version: { from: agent().version, to: agent().version + 1 } });
  const at = rt.log.lastSeq;
  // The new version has no bash: the scripted model's call to it is refused.
  await rt.handle([text('/bash echo two')]);
  await waitFor(rt, (e) => e.type === 'session.status_idle' && e.seq > at);
  expect(JSON.stringify(rt.log.list(at, 1e9))).not.toContain('done: two');
});

test('a configuration that comes in a run waits for its end, and the next message runs on it', async () => {
  const { rt } = await start();
  await rt.handle([text('/bash sleep 1; echo slow')]);
  expect(await sync(rt, bootWith({ version: agent().version + 1 }, 'r2'), 'r2')).toMatchObject({ body: { applied: 'when_idle' } });
  expect(rt.log.list(0, 1e9).some((e) => e.type === 'session.updated')).toBe(false);
  await waitFor(rt, (e) => e.type === 'agent.message' && e.content[0].text === 'done: slow');
  await waitFor(rt, idle('end_turn'));
  await rt.handle([text('/bash echo next')]);
  await waitFor(rt, (e) => e.type === 'agent.message' && e.content[0].text === 'done: next');
  expect(rt.log.list(0, 1e9).some((e) => e.type === 'session.updated')).toBe(true);
});

test('an interrupt and its message sent again are answered, and the run they started goes on', async () => {
  const { rt } = await start();
  const batch = [{ type: 'user.interrupt' as const }, text('/bash sleep 1; echo survived', 'm-1')];
  const first = await rt.handle(batch);
  const again = await rt.handle(batch);
  expect(again.map((e) => e.seq)).toEqual([first[1].seq]);
  await waitFor(rt, idle('end_turn'));
  expect(rt.log.list(0, 1e9).filter((e) => e.type === 'agent.message').map((e: any) => e.content[0].text)).toContain('done: survived');
  expect(rt.log.list(0, 1e9).filter((e) => e.type === 'user.interrupt')).toHaveLength(1);
});

test('a message waiting out an interrupted run is not run once a second interrupt came', async () => {
  const { rt } = await start();
  await rt.handle([text("/bash trap '' TERM; sleep 1; echo x")]);
  await waitFor(rt, (e) => e.type === 'agent.tool_use');
  await rt.handle([{ type: 'user.interrupt' }]);
  const waiting = rt.handle([text('/bash echo never')]);
  await rt.handle([{ type: 'user.interrupt' }]);
  await waiting;
  await Bun.sleep(300);
  expect(rt.status).toBe('idle');
  expect(JSON.stringify(rt.log.list(0, 1e9))).not.toContain('done: never');
  expect(rt.log.list(0, 1e9).at(-1)).toMatchObject({ type: 'session.status_idle', stop_reason: { type: 'interrupted' } });
});

test('after a configuration that cannot run is taken back, tools still ask, and custom tools still reach the client', async () => {
  const tools = [{ type: 'agent_toolset', default_config: { permission_policy: 'always_ask' } }, { type: 'custom', name: 'ask_user', description: 'd', input_schema: { type: 'object' } }] as any;
  const { rt } = await start({ ...agent(), tools });
  const refused = await sync(rt, bootWith({ tools, model: { provider: 'anthropic', id: 'no-such-model' } as any }, 'bad'), 'bad');
  expect(refused).toMatchObject({ status: 409, body: { code: 'config_refused' } });
  await expect(rt.handle([text('/bash echo no')])).rejects.toMatchObject({ code: 'config_refused' });
  expect(await sync(rt, bootWith({ tools }, 'r1'), 'r1')).toMatchObject({ status: 200, body: { applied: 'now' } });
  await rt.handle([text('/bash echo asked')]);
  await waitFor(rt, idle('requires_action'));
  expect(rt.log.list(0, 1e9).find((e) => e.type === 'agent.tool_use')).toMatchObject({ evaluated_permission: 'ask' });
  await rt.handle([{ type: 'user.tool_confirmation', tool_use_id: rt.pendingEventIds[0]!, result: 'allow' }]);
  await waitFor(rt, idle('end_turn'));
  const at = rt.log.lastSeq;
  await rt.handle([text('/tool ask_user {}')]);
  await waitFor(rt, (e) => e.type === 'agent.custom_tool_use' && e.seq > at);
});

test('a worker that boots on a configuration that cannot run stays up, says so, and takes the one that can', async () => {
  const { rt } = await start({ ...agent(), model: { provider: 'anthropic', id: 'no-such-model' } as any });
  expect(rt.log.list(0, 1e9).find((e) => e.type === 'session.error')).toBeDefined();
  await expect(rt.handle([text('hi')])).rejects.toMatchObject({ code: 'config_refused' });
  expect(await sync(rt, bootWith({}, 'r2'), 'r2')).toMatchObject({ status: 200 });
  await rt.handle([text('/bash echo up')]);
  await waitFor(rt, (e) => e.type === 'agent.message' && e.content[0].text === 'done: up');
});

test('a changed configuration ends the old extensions before the new ones start, and drops skills it no longer names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'piw-ext-'));
  dirs.push(dir);
  const out = join(dir, 'probe.log');
  writeFileSync(join(dir, 'package.json'), '{"name":"probe-ext","version":"1.0.0","pi":{"extensions":["./index.ts"]}}');
  writeFileSync(join(dir, 'index.ts'), `import { appendFileSync } from 'node:fs';
export default function (pi) { for (const e of ['session_start', 'session_shutdown']) pi.on(e, () => appendFileSync(${JSON.stringify(out)}, e + ' ')); }`);
  const skill = (name: string) => ({ name, description: `about ${name}`, content: 'x' });
  const { rt, stateDir } = await start({ ...agent(), extensions: [dir], skills: [skill('one'), skill('two')] } as any);
  await sync(rt, bootWith({ version: 9, extensions: [dir], skills: [skill('one')] } as any, 'r2'), 'r2');
  expect(readFileSync(out, 'utf8')).toBe('session_start session_shutdown session_start ');
  expect(readdirSync(join(stateDir, 'skills'))).toEqual(['one']);
});

/** A remote MCP server with one tool, `add`, and what it was sent. */
function mcpServer() {
  const calls: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method !== 'POST') return new Response(null, { status: 405 });
      const m = await req.json() as any;
      calls.push({ method: m.method, params: m.params, auth: req.headers.get('authorization') });
      if (m.id === undefined) return new Response(null, { status: 202 });
      const result = m.method === 'initialize'
        ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'calc', version: '1' } }
        : m.method === 'tools/list'
          ? { tools: [{ name: 'add', description: 'Adds', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } }] }
          : m.method === 'tools/call' ? { content: [{ type: 'text', text: String(m.params.arguments.a + m.params.arguments.b) }] } : {};
      return Response.json({ jsonrpc: '2.0', id: m.id, result });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/mcp`, calls, stop: () => server.stop(true) };
}

test("a connector's tool runs on its server from the first message, asking first unless it is allowed", async () => {
  const srv = mcpServer();
  try {
    const cfg = (extra: object) => ({ ...agent(), mcp_servers: [{ name: 'my-calc', url: srv.url, headers: { 'x-a': 'b' }, ...extra }] });
    const { rt } = await start(cfg({ permission_policy: 'always_allow' }));
    await say(rt, '/tool mcp__my_calc__add {"a":2,"b":3}');
    await waitFor(rt, idle('end_turn'));
    expect(rt.log.list().find((e) => e.type === 'agent.tool_result')).toMatchObject({ is_error: false, name: 'mcp__my_calc__add', content: [{ type: 'text', text: '5' }] });

    const called = () => srv.calls.filter((c) => c.method === 'tools/call').length;
    expect(called()).toBe(1);
    const asks = (await start(cfg({}))).rt;
    await say(asks, '/tool mcp__my_calc__add {"a":2,"b":3}');
    await waitFor(asks, idle('requires_action'));
    expect(called()).toBe(1);
  } finally { srv.stop(); }
});

test('an MCP tool runs unasked only when every server it could be of allows it', () => {
  const allow = { url: 'https://x', permission_policy: 'always_allow' as const };
  expect(mcpPolicy('bash', [{ name: 'a', ...allow }])).toBeUndefined();
  expect(mcpPolicy('mcp__a__x', [{ name: 'a', ...allow }, { name: 'b', url: 'https://y' }])).toBe('always_allow');
  expect(mcpPolicy('mcp__b__x', [{ name: 'a', ...allow }, { name: 'b', url: 'https://y' }])).toBe('always_ask');
  expect(mcpPolicy('mcp__a__b__x', [{ name: 'a', ...allow }, { name: 'a__b', url: 'https://y' }])).toBe('always_ask');
  expect(mcpPolicy('mcp__gone__x', [])).toBe('always_ask');
  // An extension's own gateway to the servers.
  expect(mcpPolicy('mcp_call', [{ name: 'a', ...allow }])).toBe('always_ask');
  expect(mcpPolicy('mcp', [])).toBe('always_ask');
  expect(mcpPolicy('read_mcp_resource', [{ name: 'a', ...allow }, { name: 'b', url: 'https://y' }])).toBe('always_ask');
});

test('a message sent while a call waits is told what waits, and is taken up once that is answered', async () => {
  const { rt } = await start(agent([{ type: 'agent_toolset', configs: [{ name: 'bash', permission_policy: 'always_ask' }] }]));
  await say(rt, '/bash echo one');
  await waitFor(rt, idle('requires_action'));
  const use = rt.log.list().find((e) => e.type === 'agent.tool_use') as any;
  const [mine] = await say(rt, 'and two');
  const told = await waitFor(rt, idle('requires_action'), mine!.seq) as any;
  expect(told.stop_reason.event_ids).toEqual([use.id]);
  await rt.handle([{ type: 'user.tool_confirmation', tool_use_id: use.tool_use_id, result: 'allow' }]);
  await waitFor(rt, idle('end_turn'), told.seq);
  expect(rt.log.list().filter((e) => e.type === 'agent.message').map((e: any) => e.content[0].text)).toContain('echo: and two');
});
