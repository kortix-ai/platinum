// Platinum Agents against a LIVE Platinum: this branch's /v1/agents,
// /v1/sessions and /agent-worker/v1 routes, served from this machine, with the
// real PlatinumProvisioner calling a deployed API (Dev) over HTTP. Every
// sandbox, volume, image build and expose is the platform's own; the worker
// in its session sandbox calls back to this machine through a public
// URL that reaches only the /agent-worker/v1 routes (each answers only its
// session's token). One agent runs a real model through the platform's AI
// Gateway; the deterministic cases use the worker's scripted test model.
//
// Skipped unless all of these are set:
//   DATABASE_URL                     a migrated Postgres for this branch's tables
//   PT_AGENTS_LIVE_API               e.g. https://api-dev.platinum.dev
//   PT_AGENTS_LIVE_KEY_FILE          a file holding an org API key for that API (never printed)
//   PT_AGENTS_LIVE_CALLBACK_PORT     the local port the worker routes listen on
//   PT_AGENTS_LIVE_CALLBACK_URL      the public URL that forwards to that port
//   PT_AGENTS_LIVE_MODEL_SECRET      an org secret, 'Bearer <inference-only key>' for the API host, header authorization
// Optional: PT_AGENTS_LIVE_EXCLUSIVE=1 when the org has exclusive volume mounts
// (the control plane reads exclusiveMountsEnabled), PT_AGENTS_LIVE_MODEL (an /v1/inference model id; default: the first listed),
// PT_AGENTS_LIVE_MAX_RAM_MB (the org's per-sandbox RAM limit; default 2048, the free plan's).
//
// Everything it creates is named pdev-agents-* or agent-*-ses-* and is deleted at the end.

process.env.PT_SECRETS_KEY ??= 'a'.repeat(64);

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { __setConfigValueForTest } from '../config';
import { agentsRoute, agentWorkerRoute, sessionsRoute } from '../api/agents';
import { PlatinumProvisioner, type PlatformApi } from './provisioner';
import { setProvisionerForTests } from './service';

const env = process.env;
const LIVE = !!(env.DATABASE_URL && env.PT_AGENTS_LIVE_API && env.PT_AGENTS_LIVE_KEY_FILE && env.PT_AGENTS_LIVE_CALLBACK_PORT && env.PT_AGENTS_LIVE_CALLBACK_URL && env.PT_AGENTS_LIVE_MODEL_SECRET);
const api = (env.PT_AGENTS_LIVE_API ?? '').replace(/\/$/, '');
const key = LIVE ? readFileSync(env.PT_AGENTS_LIVE_KEY_FILE!, 'utf8').trim() : '';
const live = (name: string, fn: () => Promise<void>, ms = 300_000) => test.skipIf(!LIVE)(name, fn, ms);

/** The live platform, over HTTP with the org key. */
async function platform(method: string, path: string, body?: unknown, query?: Record<string, string | number>, headers?: Record<string, string>) {
  const qs = query ? `?${new URLSearchParams(Object.entries(query).map(([k, v]): [string, string] => [k, String(v)]))}` : '';
  const res = await fetch(`${api}${path}${qs}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(headers ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

const httpPlatform: PlatformApi = {
  sandboxes: (_a, method, path, body, query, headers) => platform(method, `/v1/sandboxes${path === '/' ? '' : path}`, body, query, headers),
  volumes: (_a, method, path, body) => {
    const [p, q] = path.split('?');
    return platform(method, `/v1/volumes${p === '/' ? '' : p}${q ? `?${q}` : ''}`, body);
  },
  exclusiveMounts: () => env.PT_AGENTS_LIVE_EXCLUSIVE === '1',
  sizeLimits: () => ({ maxCpu: 2, maxRamMb: Number(env.PT_AGENTS_LIVE_MAX_RAM_MB ?? 2048), maxDiskGb: 10 }),
};

const pg = intPg(2);
let orgId = '';
let base = '';
let local: ReturnType<typeof Bun.serve> | null = null;
let callback: ReturnType<typeof Bun.serve> | null = null;
const made = { sessions: [] as string[], volumes: [] as string[] };

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method, headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function send(id: string, events: unknown[]) {
  const r = await call('POST', `/v1/sessions/${id}/events`, { events });
  if (r.status !== 200) throw new Error(`events: ${r.status} ${JSON.stringify(r.body)}`);
  return r;
}

const say = (id: string, text: string) => call('POST', `/v1/sessions/${id}/events`, { events: [{ type: 'user.message', content: [{ type: 'text', text }] }] });

/** A first message, as a client sends it: retried while the session is still starting (an image build takes minutes). */
async function sayFirst(id: string, text: string) {
  const until = Date.now() + 20 * 60_000;
  for (;;) {
    const r = await say(id, text);
    if (r.status !== 409 || r.body?.code !== 'session_provisioning' || Date.now() > until) return r;
    await Bun.sleep(5000);
  }
}

async function streamUntil(id: string, after: number, until: (e: any) => boolean, ms = 180_000, deltas = false): Promise<any[]> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const res = await fetch(`${base}/v1/sessions/${id}/events/stream?after=${after}${deltas ? '&deltas=true' : ''}`, { signal: ac.signal });
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const reader = res.body!.getReader();
  const seen: any[] = [];
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = frame.split('\n').find((l) => l.startsWith('data: '));
        if (!data) continue;
        const e = JSON.parse(data.slice(6));
        seen.push(e);
        if (until(e)) return seen;
      }
    }
  } catch (e) {
    throw new Error(`stream stopped (${(e as Error).message}); saw ${seen.map((x) => x.type).join(', ')}`);
  } finally { clearTimeout(timer); ac.abort(); }
  throw new Error(`stream ended without the event; saw ${seen.map((e) => e.type).join(', ')}; last: ${JSON.stringify(seen.at(-1))?.slice(0, 600)}`);
}

const idleWith = (reason: string) => (e: any) => e.type === 'session.status_idle' && e.stop_reason.type === reason;
const anyIdle = (e: any) => e.type === 'session.status_idle';
const lastSeq = async (id: string) => (await call('GET', `/v1/sessions/${id}/events?limit=1`)).body.last_seq as number;
const resources = async (id: string) => (await call('GET', `/v1/sessions/${id}`)).body.resources as { sandbox_id: string; state_volume_id: string; workspace_volume_id: string; image_key: string };
const sbxState = async (id: string) => (await platform('GET', `/v1/sandboxes/${id}`)).body?.state;
async function execOn(id: string, cmd: string) {
  const r = await platform('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['sh', '-c', cmd], timeout_ms: 30_000 });
  return r.body?.result as { exit_code: number; stdout: string; stderr: string };
}

beforeAll(async () => {
  if (!LIVE) return;
  orgId = await makeOrg(pg);
  // An org owner's session: binding the model secret needs one.
  const auth = { orgId, apiKeyId: null, userId: 'usr_agents_live', role: 'org', orgRole: 'owner' };
  const app = new Hono<any>();
  app.use('/v1/*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/v1/agents', agentsRoute);
  app.route('/v1/sessions', sessionsRoute);
  local = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 0, fetch: app.fetch });
  base = `http://127.0.0.1:${local.port}`;
  // The public side: the worker routes only.
  const pub = new Hono<any>();
  pub.route('/agent-worker/v1', agentWorkerRoute);
  callback = Bun.serve({ port: Number(env.PT_AGENTS_LIVE_CALLBACK_PORT), hostname: '0.0.0.0', idleTimeout: 0, fetch: pub.fetch });

  __setConfigValueForTest('flags.agents_enabled', true);
  __setConfigValueForTest('agents.worker_api_url', env.PT_AGENTS_LIVE_CALLBACK_URL!.replace(/\/$/, ''));
  __setConfigValueForTest('agents.test_model_enabled', true);
  setProvisionerForTests(new PlatinumProvisioner(httpPlatform));
});

afterAll(async () => {
  if (!LIVE) return;
  if (env.PT_AGENTS_LIVE_KEEP === '1') { console.log(`[live] kept sessions: ${made.sessions.join(' ')}`); made.sessions.length = 0; }
  for (const id of made.sessions) {
    const r = await call('DELETE', `/v1/sessions/${id}`).catch(() => null);
    if (r && r.status !== 204 && r.status !== 404) console.error(`cleanup: session ${id} answered ${r.status}`);
  }
  for (const v of made.volumes) {
    const r = await platform('DELETE', `/v1/volumes/${v}?missing_ok=true`).catch(() => null);
    if (r && r.status >= 400) console.error(`cleanup: volume ${v} answered ${r.status}`);
  }
  await pg`DELETE FROM agent_sessions WHERE org_id = ${orgId}`;
  await pg`DELETE FROM agent_versions WHERE org_id = ${orgId}`;
  await pg`DELETE FROM agents WHERE org_id = ${orgId}`;
  await cleanupOrg(pg, orgId);
  setProvisionerForTests(null);
  local?.stop(true);
  callback?.stop(true);
  await pg.end();
});

describe('Platinum Agents on a live Platinum', () => {
  let scripted = '';
  let ses = '';

  live('the callback URL reaches this machine', async () => {
    const r = await fetch(`${env.PT_AGENTS_LIVE_CALLBACK_URL!.replace(/\/$/, '')}/agent-worker/v1/boot`);
    expect(r.status).toBe(401);
  }, 30_000);

  live('a session gets one sandbox: the worker image, its state volume at /state, the default size, a private URL', async () => {
    const a = await call('POST', '/v1/agents', {
      name: 'pdev-agents-scripted',
      model: { provider: 'platinum-test', id: 'scripted' },
      tools: [
        { type: 'agent_toolset', configs: [{ name: 'write', permission_policy: 'always_ask' }] },
        { type: 'custom', name: 'get_weather', description: 'Weather for a city', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
      ],
    });
    expect(a.status).toBe(201);
    scripted = a.body.id;
    const s = await call('POST', '/v1/sessions', { agent: scripted, title: 'pdev-agents-live' });
    expect(s.status).toBe(201);
    ses = s.body.id;
    made.sessions.push(ses);

    const t0 = Date.now();
    const sent = await sayFirst(ses, 'hello platinum');
    console.log(`[live] first message accepted after ${((Date.now() - t0) / 1000).toFixed(1)}s (provisioning, image build on a cold deployment)`);
    if (sent.status !== 200) throw new Error(`first message: ${sent.status} ${JSON.stringify(sent.body)}; session: ${JSON.stringify((await call('GET', `/v1/sessions/${ses}`)).body.error)}`);
    const ev = await streamUntil(ses, 0, idleWith('end_turn'));
    expect(ev.filter((e) => e.type === 'agent.message').at(-1).content[0].text).toBe('echo: hello platinum');

    const got = (await call('GET', `/v1/sessions/${ses}`)).body;
    expect(got).toMatchObject({ worker_status: 'ready', status: 'idle' });
    const r = got.resources;
    expect(Object.keys(r).sort()).toEqual(['image_key', 'sandbox_id', 'state_volume_id', 'workspace_volume_id']);
    expect((await platform('GET', `/v1/volumes/${r.workspace_volume_id}`)).body.id).toBe(r.workspace_volume_id);
    const box = (await platform('GET', `/v1/sandboxes/${r.sandbox_id}`)).body;
    expect(box.state).toBe('running');
    expect(box.metadata).toMatchObject({ agent_session_id: ses, role: 'agent-session' });
    console.log(`[live] session sandbox: ${box.cpu} vCPU, ${box.ramMb} MB, ${box.diskGb} GB`);
    expect({ cpu: box.cpu, ramMb: box.ramMb, diskGb: box.diskGb }).toEqual({ cpu: 2, ramMb: Math.min(4096, Number(env.PT_AGENTS_LIVE_MAX_RAM_MB ?? 2048)), diskGb: 10 });
    const vol = (await platform('GET', `/v1/volumes/${r.state_volume_id}`)).body;
    expect(vol.id).toBe(r.state_volume_id);
    const onState = await execOn(r.sandbox_id, 'ls /state; wc -l < /state/events.jsonl; ls /state/sessions | wc -l; stat -c "%U %a" /state; stat -c %U /workspace; git --version; rg --version | head -1; python3 --version; node --version');
    console.log(`[live] sandbox: ${onState.stdout.replace(/\n/g, ' | ')}`);
    expect(onState.stdout).toContain('events.jsonl');
    expect(onState.stdout).toContain('root 700');
    expect(onState.stdout).toContain('\nagent\n');
    expect(onState.stdout).toContain('git version');
    expect(onState.stdout).toContain('ripgrep');
  }, 1_200_000);

  live('bash runs in the session sandbox as the agent user, which cannot reach the transcript or the worker', async () => {
    const after = await lastSeq(ses);
    await say(ses, '/bash echo hello-from-platinum > proof.txt && id -un && pwd && cat proof.txt');
    let ev = await streamUntil(ses, after, idleWith('end_turn'));
    expect(ev.find((e) => e.type === 'agent.tool_use')).toMatchObject({ name: 'bash', evaluated_permission: 'allow' });
    const out = ev.find((e) => e.type === 'agent.tool_result').content[0].text;
    expect(out).toContain('agent\n/workspace\nhello-from-platinum');
    const r = await resources(ses);
    expect((await execOn(r.sandbox_id, 'cat /workspace/proof.txt; stat -c %U /workspace/proof.txt')).stdout).toBe('hello-from-platinum\nagent\n');

    // What a prompt-injected command would try: the transcript, the worker's
    // env and token, and the worker's own API from inside the box.
    const probe = [
      'echo x >> /state/events.jsonl 2>/dev/null && echo state:WROTE || echo state:refused',
      'ls /state >/dev/null 2>&1 && echo statels:READ || echo statels:refused',
      'echo "env:${PT_AGENT_TOKEN:-none}"',
      'grep -l PT_AGENT_TOKEN /etc/pt-env /run/pt/env /proc/1/environ 2>/dev/null | head -1 | sed "s/^/tokenfile:READ /" ; echo tokenfile:done',
      'echo "api:$(curl -s -o /dev/null -w %{http_code} http://127.0.0.1:7700/v1/state)"',
      'echo "apiself:$(curl -s -o /dev/null -w %{http_code} http://$(python3 -c "import socket;s=socket.socket(2,2);s.connect((\'1.1.1.1\',53));print(s.getsockname()[0])"):7700/v1/state)"',
    ].join('; ');
    const a2 = await lastSeq(ses);
    await say(ses, `/bash ${probe}`);
    ev = await streamUntil(ses, a2, idleWith('end_turn'));
    const p = ev.find((e) => e.type === 'agent.tool_result').content[0].text as string;
    console.log(`[live] probe: ${p.replace(/\n/g, ' | ')}`);
    expect(p).toContain('state:refused');
    expect(p).toContain('statels:refused');
    expect(p).toContain('env:none');
    expect(p).not.toContain('tokenfile:READ');
    expect(p).toContain('api:403');
    expect(p).toContain('apiself:403');
  }, 600_000);

  live('read, write and edit act in the sandbox as the agent user', async () => {
    let after = await lastSeq(ses);
    // write is always_ask: deny once, then allow.
    await say(ses, '/tool write {"path":"notes/a.txt","content":"alpha\\nbeta\\n"}');
    let ev = await streamUntil(ses, after, idleWith('requires_action'));
    const ask = ev.find((e) => e.type === 'agent.tool_use');
    expect(ask).toMatchObject({ name: 'write', evaluated_permission: 'ask' });
    await send(ses, [{ type: 'user.tool_confirmation', tool_use_id: ask.id, result: 'deny', deny_message: 'not yet' }]);
    ev = await streamUntil(ses, after, idleWith('end_turn'));
    expect(JSON.stringify(ev.find((e) => e.type === 'agent.tool_result'))).toContain('not yet');
    const r = await resources(ses);
    expect((await execOn(r.sandbox_id, 'test -e /workspace/notes/a.txt && echo yes || echo no')).stdout.trim()).toBe('no');

    after = await lastSeq(ses);
    await say(ses, '/tool write {"path":"notes/a.txt","content":"alpha\\nbeta\\n"}');
    ev = await streamUntil(ses, after, idleWith('requires_action'));
    const ask2 = ev.find((e) => e.type === 'agent.tool_use');
    await send(ses, [{ type: 'user.tool_confirmation', tool_use_id: ask2.id, result: 'allow' }]);
    await streamUntil(ses, after, idleWith('end_turn'));
    expect((await execOn(r.sandbox_id, 'cat /workspace/notes/a.txt; stat -c %U /workspace/notes/a.txt')).stdout).toBe('alpha\nbeta\nagent\n');

    after = await lastSeq(ses);
    await say(ses, '/tool edit {"path":"notes/a.txt","edits":[{"oldText":"beta","newText":"gamma"}]}');
    await streamUntil(ses, after, idleWith('end_turn'));
    expect((await execOn(r.sandbox_id, 'cat /workspace/notes/a.txt')).stdout).toBe('alpha\ngamma\n');

    after = await lastSeq(ses);
    await say(ses, '/tool read {"path":"notes/a.txt"}');
    ev = await streamUntil(ses, after, idleWith('end_turn'));
    expect(ev.find((e) => e.type === 'agent.tool_result').content[0].text).toContain('gamma');

    // The file tools are the agent user too: the transcript is out of reach.
    after = await lastSeq(ses);
    await say(ses, '/tool read {"path":"/state/events.jsonl"}');
    ev = await streamUntil(ses, after, idleWith('end_turn'));
    const denied = ev.find((e) => e.type === 'agent.tool_result');
    console.log(`[live] read /state/events.jsonl: ${JSON.stringify(denied.content).slice(0, 200)}`);
    expect(denied.is_error).toBe(true);
    expect(JSON.stringify(denied.content)).not.toContain('session.status');

    for (const [tool, input, want] of [
      ['ls', '{"path":"notes"}', 'a.txt'],
      ['grep', '{"pattern":"gam+a"}', 'notes/a.txt:2:gamma'],
      ['glob', '{"pattern":"**/*.txt"}', 'notes/a.txt'],
    ] as const) {
      after = await lastSeq(ses);
      await say(ses, `/tool ${tool} ${input}`);
      ev = await streamUntil(ses, after, idleWith('end_turn'));
      const res = ev.find((e) => e.type === 'agent.tool_result');
      expect(`${tool}: ${res.content[0].text}`).toContain(want);
    }
  }, 600_000);

  live('a custom tool parks the session until the client answers', async () => {
    const after = await lastSeq(ses);
    await say(ses, '/tool get_weather {"city":"Berlin"}');
    const parked = await streamUntil(ses, after, idleWith('requires_action'));
    const use = parked.find((e) => e.type === 'agent.custom_tool_use');
    expect(use).toMatchObject({ name: 'get_weather', input: { city: 'Berlin' } });
    await send(ses, [{ type: 'user.custom_tool_result', custom_tool_use_id: use.custom_tool_use_id, content: [{ type: 'text', text: 'sunny, 21C' }] }]);
    const done = await streamUntil(ses, after, idleWith('end_turn'));
    expect(done.filter((e) => e.type === 'agent.message').at(-1).content[0].text).toBe('done: sunny, 21C');
  }, 300_000);

  live('an interrupt stops a long run', async () => {
    const after = await lastSeq(ses);
    await say(ses, '/sleep 60000');
    await streamUntil(ses, after, (e) => e.type === 'session.status_running');
    const t0 = Date.now();
    await send(ses, [{ type: 'user.interrupt' }]);
    await streamUntil(ses, after, idleWith('interrupted'));
    expect(Date.now() - t0).toBeLessThan(20_000);
  }, 300_000);

  live('stop puts the sandbox to sleep; the next request wakes it with the conversation and the workspace intact', async () => {
    const before = (await call('GET', `/v1/sessions/${ses}/events?limit=1000`)).body;
    const r = await resources(ses);
    const stopped = await call('POST', `/v1/sessions/${ses}/stop`);
    expect(stopped.status).toBe(200);
    expect(stopped.body.worker_status).toBe('stopped');
    const deadline = Date.now() + 120_000;
    let st = await sbxState(r.sandbox_id);
    while (!['stopped', 'archived', 'paused'].includes(st) && Date.now() < deadline) { await Bun.sleep(2000); st = await sbxState(r.sandbox_id); }
    console.log(`[live] ${r.sandbox_id} after stop: ${st}`);
    expect(['stopped', 'archived', 'paused']).toContain(st);

    // History without the sandbox: read from the journaled copy, and it stays stopped.
    const tRead = Date.now();
    const msgs = await call('GET', `/v1/sessions/${ses}/messages?limit=200`);
    const evs = await call('GET', `/v1/sessions/${ses}/events?order=desc&limit=5`);
    console.log(`[live] stopped session read: ${msgs.body.data.length} messages, last event ${msgs.body.last_event_seq}, in ${Date.now() - tRead}ms`);
    expect(msgs.status).toBe(200);
    expect(msgs.body.last_event_seq).toBe(before.last_seq);
    expect(evs.body.data.at(-1).seq).toBe(before.last_seq);
    const stream = await fetch(`${base}/v1/sessions/${ses}/events/stream?view=messages&after=0`);
    const sr = stream.body!.getReader();
    const first = new TextDecoder().decode((await sr.read()).value) + new TextDecoder().decode((await sr.read()).value);
    await sr.cancel();
    expect(first).toContain('event: message');
    expect(await sbxState(r.sandbox_id)).toBe(st);
    expect((await call('GET', `/v1/sessions/${ses}`)).body.worker_status).toBe('stopped');

    const t0 = Date.now();
    const sent = await say(ses, '/bash cat notes/a.txt');
    console.log(`[live] woke in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (sent.status !== 200) throw new Error(`wake: ${sent.status} ${JSON.stringify(sent.body)}`);
    expect(sent.body.data[0].seq).toBe(before.last_seq + 1);
    const ev = await streamUntil(ses, before.last_seq, idleWith('end_turn'));
    expect(ev.find((e) => e.type === 'agent.tool_result').content[0].text).toContain('gamma');
    const all = (await call('GET', `/v1/sessions/${ses}/events?limit=1000`)).body;
    expect(all.data.slice(0, before.data.length)).toEqual(before.data);
    // The same volumes. Normally the same sandbox too; one that would not start
    // again (its host full) is replaced, which is the design.
    const r2 = await resources(ses);
    expect({ s: r2.state_volume_id, w: r2.workspace_volume_id }).toEqual({ s: r.state_volume_id, w: r.workspace_volume_id });
    console.log(`[live] after wake: ${r2.sandbox_id === r.sandbox_id ? 'same sandbox' : `new sandbox ${r2.sandbox_id}`}`);
  }, 900_000);

  live('a worker killed inside its sandbox comes back from its state volume', async () => {
    const before = await lastSeq(ses);
    const r = await resources(ses);
    // Restart the worker sandbox the hard way: stop it directly at the platform.
    await platform('POST', `/v1/sandboxes/${r.sandbox_id}/stop`);
    const deadline = Date.now() + 120_000;
    while ((await sbxState(r.sandbox_id)) === 'running' && Date.now() < deadline) await Bun.sleep(2000);
    const sent = await say(ses, 'still there?');
    if (sent.status !== 200) throw new Error(`wake: ${sent.status} ${JSON.stringify(sent.body)}`);
    const ev = await streamUntil(ses, before, idleWith('end_turn'));
    expect(ev.filter((e) => e.type === 'agent.message').at(-1).content[0].text).toBe('echo: still there?');
    const piFiles = await execOn(r.sandbox_id, 'ls /state/sessions | wc -l; grep -c hello-from-platinum /state/sessions/*.jsonl');
    expect(piFiles.stdout.split('\n')[0].trim()).toBe('1');
  }, 900_000);

  live('a new agent version with a new image: the session gets a new sandbox on the same volumes, workspace and history intact', async () => {
    const before = (await call('GET', `/v1/sessions/${ses}/events?limit=1000`)).body;
    const r = await resources(ses);
    const v2 = await call('POST', `/v1/agents/${scripted}`, { sandbox: { setup: ['echo built-for-v2 > /etc/agent-v2'] } });
    expect(v2.body.version).toBe(2);
    const moved = await call('POST', `/v1/sessions/${ses}`, { agent: { version: 'latest' } });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ agent: { version: 2 }, worker_status: 'stopped' });

    const t0 = Date.now();
    const sent = await sayFirst(ses, '/bash cat /etc/agent-v2 notes/a.txt');
    console.log(`[live] v2 answered after ${((Date.now() - t0) / 1000).toFixed(1)}s (new image build + new sandbox)`);
    expect(sent.status).toBe(200);
    const ev = await streamUntil(ses, before.last_seq, idleWith('end_turn'), 600_000);
    expect(ev.find((e) => e.type === 'session.updated')).toMatchObject({ agent_version: { from: 1, to: 2 } });
    expect(ev.find((e) => e.type === 'agent.tool_result').content[0].text).toContain('built-for-v2\nalpha\ngamma');
    const r2 = await resources(ses);
    expect(r2.sandbox_id).not.toBe(r.sandbox_id);
    expect(r2.image_key).not.toBe(r.image_key);
    expect({ s: r2.state_volume_id, w: r2.workspace_volume_id }).toEqual({ s: r.state_volume_id, w: r.workspace_volume_id });
    const old = await platform('GET', `/v1/sandboxes/${r.sandbox_id}`);
    expect(old.status === 404 || ['deleted', 'deleting'].includes(old.body?.state)).toBe(true);
    const all = (await call('GET', `/v1/sessions/${ses}/events?limit=1000`)).body;
    expect(all.data.slice(0, before.data.length)).toEqual(before.data);
  }, 1_800_000);

  live('restart brings a fresh worker up at once, same sandbox when its image is current', async () => {
    const r = await resources(ses);
    const before = await lastSeq(ses);
    const t0 = Date.now();
    const restarted = await call('POST', `/v1/sessions/${ses}/restart`);
    console.log(`[live] restart took ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    expect(restarted.status).toBe(200);
    expect(restarted.body).toMatchObject({ worker_status: 'ready', status: 'idle' });
    expect((await resources(ses)).sandbox_id).toBe(r.sandbox_id);
    await say(ses, 'after restart');
    const ev = await streamUntil(ses, before, idleWith('end_turn'));
    expect(ev.filter((e) => e.type === 'agent.message').at(-1).content[0].text).toBe('echo: after restart');
  }, 600_000);

  live('a sandbox deleted out from under the session is rebuilt on the next request, nothing lost', async () => {
    const r = await resources(ses);
    const before = await lastSeq(ses);
    expect([200, 204]).toContain((await platform('DELETE', `/v1/sandboxes/${r.sandbox_id}`)).status);
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const g = await platform('GET', `/v1/sandboxes/${r.sandbox_id}`);
      if (g.status === 404 || ['deleted'].includes(g.body?.state)) break;
      await Bun.sleep(2000);
    }
    const t0 = Date.now();
    const sent = await sayFirst(ses, '/bash cat notes/a.txt');
    console.log(`[live] rebuilt after loss in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    expect(sent.status).toBe(200);
    const ev = await streamUntil(ses, before, idleWith('end_turn'));
    expect(ev.find((e) => e.type === 'agent.tool_result').content[0].text).toContain('gamma');
    const r2 = await resources(ses);
    expect(r2.sandbox_id).not.toBe(r.sandbox_id);
    expect(r2.workspace_volume_id).toBe(r.workspace_volume_id);
  }, 900_000);

  live('a real model through the AI Gateway uses bash in its sandbox and answers', async () => {
    let model = env.PT_AGENTS_LIVE_MODEL;
    if (!model) {
      const models = await platform('GET', '/v1/inference/models');
      if (models.status !== 200) throw new Error(`/v1/inference/models answered ${models.status}: ${JSON.stringify(models.body).slice(0, 300)}`);
      const ids: string[] = (models.body.data ?? []).map((m: any) => m.id);
      model = ids.find((i) => /flash|mini|haiku|small/i.test(i)) ?? ids[0];
    }
    expect(model).toBeTruthy();
    console.log(`[live] real model: ${model}`);

    // A header-mode org secret holding "Bearer <a key with only the inference scope>"
    // for the API's host, made by an org admin beforehand: the egress proxy writes it
    // onto the sandbox's model requests, and nothing in the sandbox sees it.
    const secretName = env.PT_AGENTS_LIVE_MODEL_SECRET!;

    const a = await call('POST', '/v1/agents', {
      name: 'pdev-agents-real',
      model: { provider: 'platinum', id: model, base_url: `${api}/v1/inference`, api: 'openai-completions' },
      model_secret: secretName,
      system: 'You are a terse engineer. Use the bash tool to do things; do not guess outputs.',
    });
    expect(a.status).toBe(201);
    const s = await call('POST', '/v1/sessions', { agent: a.body.id });
    expect(s.status).toBe(201);
    made.sessions.push(s.body.id);
    const sent = await sayFirst(s.body.id, 'Using bash, write the output of `echo $((6*7))` into answer.txt in the working directory, then tell me the number in the file.');
    if (sent.status !== 200) throw new Error(`first message: ${sent.status} ${JSON.stringify(sent.body)}`);
    const ev = await streamUntil(s.body.id, 0, anyIdle, 600_000, true);
    const summary = ev.filter((e) => e.type !== 'agent.message_delta').map((e) => e.type + (e.name ? `(${e.name})` : '')).join(', ');
    console.log(`[live] real-model run: ${summary}`);
    const err = ev.find((e) => e.type === 'session.error');
    if (err) throw new Error(`session.error: ${err.error?.message ?? JSON.stringify(err)}`);
    expect(ev.at(-1).stop_reason.type).toBe('end_turn');
    expect(ev.some((e) => e.type === 'agent.message_delta')).toBe(true);
    expect(ev.some((e) => e.type === 'agent.tool_use' && e.name === 'bash')).toBe(true);
    expect(ev.filter((e) => e.type === 'agent.message').at(-1).content.map((c: any) => c.text).join('')).toContain('42');
    const usage = ev.find((e) => e.type === 'span.model_request_end');
    console.log(`[live] usage: ${JSON.stringify(usage?.usage ?? usage)}`);
    const r = await resources(s.body.id);
    expect((await execOn(r.sandbox_id, 'cat /workspace/answer.txt')).stdout.trim()).toBe('42');
  }, 1_200_000);

  live("an agent's own image: Bun and the worker are added, its setup runs, the tools run as the agent user", async () => {
    const a = await call('POST', '/v1/agents', {
      name: 'pdev-agents-own-image',
      model: { provider: 'platinum-test', id: 'scripted' },
      sandbox: { image: 'python:3.12-slim', setup: ['pip install --no-cache-dir cowsay==6.1'], cwd: '/srv/app', cpu: 1 },
    });
    expect(a.status).toBe(201);
    const s = await call('POST', '/v1/sessions', { agent: a.body.id });
    expect(s.status).toBe(201);
    made.sessions.push(s.body.id);
    const t0 = Date.now();
    const sent = await sayFirst(s.body.id, '/bash id -un && pwd && python3 -c "import cowsay; print(cowsay.__name__)" && bun --version');
    console.log(`[live] own-image session answered after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (sent.status !== 200) throw new Error(`first message: ${sent.status} ${JSON.stringify(sent.body)}; session: ${JSON.stringify((await call('GET', `/v1/sessions/${s.body.id}`)).body.error)}`);
    const ev = await streamUntil(s.body.id, 0, idleWith('end_turn'), 300_000);
    const out = ev.find((e) => e.type === 'agent.tool_result').content[0].text as string;
    console.log(`[live] own image: ${out.replace(/\n/g, ' | ')}`);
    expect(out).toContain('agent\n/srv/app\ncowsay\n1.3.14');
    const box = (await platform('GET', `/v1/sandboxes/${(await resources(s.body.id)).sandbox_id}`)).body;
    expect({ cpu: box.cpu, ramMb: box.ramMb }).toEqual({ cpu: 1, ramMb: Math.min(4096, Number(env.PT_AGENTS_LIVE_MAX_RAM_MB ?? 2048)) });
  }, 1_800_000);

  live("files and a shared volume: upload, the agent works on them, another session reads them, the volume outlives both", async () => {
    const vol = await platform('POST', '/v1/volumes', { name: `pdev-agents-share-${Date.now().toString(36)}` });
    expect([200, 201]).toContain(vol.status);
    made.volumes.push(vol.body.id);

    const a = await call('POST', '/v1/sessions', { agent: scripted, mounts: [{ volume: vol.body.id, path: '/mnt/share' }] });
    expect(a.status).toBe(201);
    made.sessions.push(a.body.id);
    expect((await sayFirst(a.body.id, 'hello')).status).toBe(200);
    await streamUntil(a.body.id, 0, idleWith('end_turn'));
    const put = await fetch(`${base}/v1/sessions/${a.body.id}/files?path=/mnt/share/report.csv`, { method: 'PUT', body: 'q,v\n1,42\n' });
    expect(put.status).toBe(200);
    const upWs = await fetch(`${base}/v1/sessions/${a.body.id}/files?path=in/notes.txt`, { method: 'PUT', body: 'workspace file\n' });
    expect(upWs.status).toBe(200);
    let after = await lastSeq(a.body.id);
    await say(a.body.id, '/bash cat in/notes.txt && tail -1 /mnt/share/report.csv > /mnt/share/last.txt && stat -c %U /mnt/share/last.txt');
    let ev = await streamUntil(a.body.id, after, idleWith('end_turn'));
    expect(ev.find((e) => e.type === 'agent.tool_result').content[0].text).toContain('workspace file\nagent');
    expect(await (await fetch(`${base}/v1/sessions/${a.body.id}/files?path=/mnt/share/last.txt`)).text()).toBe('1,42\n');
    // The files API is the agent user too: the transcript is out of reach.
    expect((await fetch(`${base}/v1/sessions/${a.body.id}/files?path=/state/events.jsonl`)).status).toBe(403);
    expect((await call('DELETE', `/v1/sessions/${a.body.id}`)).status).toBe(204);

    const b = await call('POST', '/v1/sessions', { agent: scripted, mounts: [{ volume: vol.body.id, path: '/mnt/team', read_only: true }] });
    expect(b.status).toBe(201);
    made.sessions.push(b.body.id);
    expect((await sayFirst(b.body.id, '/bash cat /mnt/team/last.txt; touch /mnt/team/x 2>&1 | head -1')).status).toBe(200);
    ev = await streamUntil(b.body.id, 0, idleWith('end_turn'));
    const out = ev.find((e) => e.type === 'agent.tool_result').content[0].text as string;
    console.log(`[live] shared mount from session b: ${out.replace(/\n/g, ' | ')}`);
    expect(out).toContain('1,42');
    expect(out).toMatch(/read-only|Permission denied/i);
    expect((await call('DELETE', `/v1/sessions/${b.body.id}`)).status).toBe(204);
    const still = await platform('GET', `/v1/volumes/${vol.body.id}`);
    expect(still.status).toBe(200);
  }, 1_200_000);

  live('history as messages and content by reference: blobs, image by blob and by file, pages, the message stream', async () => {
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const up = await fetch(`${base}/v1/sessions/${ses}/blobs`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG });
    expect(up.status).toBe(201);
    const ref = await up.json() as any;
    expect((await fetch(`${base}/v1/sessions/${ses}/files?path=shots/a.png`, { method: 'PUT', body: PNG })).status).toBe(200);
    const after = await lastSeq(ses);
    const sent = await send(ses, [{ type: 'user.message', content: [{ type: 'text', text: 'pictures' }, { type: 'image', blob: ref.blob }, { type: 'image', path: 'shots/a.png' }] }]);
    expect(sent.body.data[0].content.slice(1)).toEqual([{ type: 'image', ...ref }, { type: 'image', ...ref }]);
    await streamUntil(ses, after, idleWith('end_turn'));
    const back = await fetch(`${base}/v1/sessions/${ses}/blobs/${ref.blob}`);
    expect(Buffer.from(await back.arrayBuffer())).toEqual(PNG);

    const page = await call('GET', `/v1/sessions/${ses}/messages?limit=10`);
    expect(page.status).toBe(200);
    const msgs = page.body.data as any[];
    console.log(`[live] messages: ${page.body.data.length} on the page (has_more ${page.body.has_more}), last: ${msgs.slice(-3).map((m) => `${m.seq}:${m.role}:${m.status}`).join(', ')}`);
    expect(msgs.at(-2)).toMatchObject({ role: 'user', blocks: [{ type: 'text', text: 'pictures' }, { type: 'image', blob: ref.blob }, { type: 'image', blob: ref.blob }] });
    expect(msgs.at(-1)).toMatchObject({ role: 'assistant', status: 'complete' });
    expect(page.body.has_more).toBe(true);
    const tools = (await call('GET', `/v1/sessions/${ses}/messages?limit=200`)).body.data.flatMap((m: any) => m.blocks).filter((b: any) => b.type === 'tool_call');
    expect(tools.find((b: any) => b.name === 'write' && b.status === 'denied')).toMatchObject({ deny_message: 'not yet' });
    expect(tools.find((b: any) => b.name === 'get_weather')).toMatchObject({ custom: true, status: 'completed' });

    const res = await fetch(`${base}/v1/sessions/${ses}/events/stream?view=messages&after=${after}`);
    const reader = res.body!.getReader();
    let buf = '';
    const t0 = Date.now();
    while (!/"role":"assistant"[^\n]*"status":"complete"/.test(buf) && Date.now() - t0 < 20_000) buf += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(buf).toContain('event: message');
    expect(buf).toContain(ref.blob);
  }, 600_000);

  live('the logs explain the session: every rebuild and why, and the worker log from the volume', async () => {
    const logs = await call('GET', `/v1/sessions/${ses}/logs?tail=500`);
    expect(logs.status).toBe(200);
    const life = logs.body.lifecycle as any[];
    console.log(`[live] lifecycle: ${life.map((e) => `${e.op}${e.reason ? `(${e.reason})` : ''}${e.ms !== undefined ? ` ${e.ms}ms` : ''}`).join(' → ')}`);
    expect(life[0].op).toBe('created');
    expect(life.filter((e) => e.op === 'sandbox_built').map((e) => e.reason)).toEqual(expect.arrayContaining(['outdated', 'gone']));
    expect(life.find((e) => e.op === 'version_moved')).toMatchObject({ from: 1, to: 2, by: 'request' });
    expect(logs.body.worker.source).toBe('worker');
    const lines = logs.body.worker.lines as any[];
    const boots = lines.filter((l) => l.event === 'booted');
    console.log(`[live] worker boots: ${boots.map((b) => `v${b.agent_version}`).join(', ')}; ${lines.length} lines, ${lines.filter((l) => l.event === 'error').length} errors`);
    // The log is on the state volume: it reaches back past the sandboxes that were replaced.
    expect(boots.map((b) => b.agent_version)).toEqual(expect.arrayContaining([1, 2]));
    expect(lines.some((l) => l.event === 'refused' && l.reason === 'from_inside')).toBe(true);
  }, 120_000);

  live('delete removes the sandbox and both volumes', async () => {
    const r = await resources(ses);
    expect((await call('DELETE', `/v1/sessions/${ses}`)).status).toBe(204);
    const got = await platform('GET', `/v1/sandboxes/${r.sandbox_id}`);
    expect(got.status === 404 || ['deleted', 'deleting'].includes(got.body?.state)).toBe(true);
    for (const v of [r.state_volume_id, r.workspace_volume_id]) {
      const vol = await platform('GET', `/v1/volumes/${v}`);
      expect(vol.status === 404 || ['deleted', 'deleting'].includes(vol.body?.state ?? vol.body?.status)).toBe(true);
    }
    expect((await call('GET', `/v1/sessions/${ses}`)).status).toBe(404);
  }, 300_000);
});
