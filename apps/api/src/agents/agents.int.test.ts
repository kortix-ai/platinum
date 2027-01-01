// Platinum Agents end to end, against a REAL Postgres and REAL worker
// processes: the /v1/agents, /v1/sessions and /agent-worker/v1 routes, served
// over HTTP, with the local provisioner running packages/pi-worker as a
// process per session and a directory as its sandbox. The model is the
// worker's scripted test model (pi-worker/src/testmodel.ts), so every turn is
// deterministic. What is not exercised here is the Platinum provisioner's
// sandbox and volume calls; agents.live.test.ts drives those on a real API.
//
// Run: DATABASE_URL=... bun test src/agents/agents.int.test.ts

process.env.PT_SECRETS_KEY ??= 'a'.repeat(64);

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { __setConfigValueForTest } from '../config';
import { decrypt } from '../secrets';
import { agentsRoute, agentWorkerRoute, sessionsRoute } from '../api/agents';
import { LocalProvisioner, ProvisionError } from './provisioner';
import { setProvisionerForTests } from './service';

const pg = intPg(2);
const localDir = mkdtempSync(join(tmpdir(), 'agents-int-'));
process.env.PT_AGENTS_BLOB_DIR = join(localDir, '.blobs');
const local = new LocalProvisioner(localDir);
let orgId = '';
let server: ReturnType<typeof Bun.serve> | null = null;
let base = '';
/** Refuses the workers' journal while set: a control plane that is behind. */
let journalHeld = false;

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  const app = new Hono<any>();
  const auth = { orgId, apiKeyId: null, userId: 'usr_agents_int', role: 'org' };
  app.use('/v1/*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/v1/agents', agentsRoute);
  app.route('/v1/sessions', sessionsRoute);
  // As the egress proxy does when a session's secret is bound to this host: a
  // worker's `authorization` never arrives as it was sent. The tests' own calls,
  // which name themselves by it alone as an older worker does, are left as they are.
  app.use('/agent-worker/*', async (c, next) => {
    if (c.req.header('x-agent-token')) c.req.raw.headers.set('authorization', 'Bearer a-bound-secret');
    await next();
  });
  app.use('/agent-worker/v1/journal', async (c, next) => (journalHeld ? c.json({ error: 'held' }, 503) : next()));
  app.route('/agent-worker/v1', agentWorkerRoute);
  server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
  base = `http://127.0.0.1:${server.port}`;
  __setConfigValueForTest('flags.agents_enabled', true);
  __setConfigValueForTest('agents.worker_api_url', base);
  __setConfigValueForTest('agents.test_model_enabled', true);
  setProvisionerForTests(local);
});

afterAll(async () => {
  if (!DB_READY) return;
  const sessions = await pg`SELECT id FROM agent_sessions WHERE org_id = ${orgId}`;
  for (const s of sessions) await local.stopWorker({} as any, { id: s.id } as any).catch(() => {});
  await pg`DELETE FROM agent_sessions WHERE org_id = ${orgId}`;
  await pg`DELETE FROM agent_versions WHERE org_id = ${orgId}`;
  await pg`DELETE FROM agents WHERE org_id = ${orgId}`;
  await cleanupOrg(pg, orgId);
  setProvisionerForTests(null);
  server?.stop(true);
  rmSync(localDir, { recursive: true, force: true });
  await pg.end();
});

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method, headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const say = (id: string, text: string) => call('POST', `/v1/sessions/${id}/events`, { events: [{ type: 'user.message', content: [{ type: 'text', text }] }] });

/** Reads the session's SSE stream from `after` until `until` matches an event. */
async function streamUntil(id: string, after: number, until: (e: any) => boolean, ms = 20_000): Promise<any[]> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const res = await fetch(`${base}/v1/sessions/${id}/events/stream?after=${after}`, { signal: ac.signal });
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
  } finally { clearTimeout(timer); ac.abort(); }
  throw new Error(`stream ended without the event; saw ${seen.map((e) => e.type).join(', ')}`);
}

const idleWith = (reason: string) => (e: any) => e.type === 'session.status_idle' && e.stop_reason.type === reason;
const lastSeq = async (id: string) => (await call('GET', `/v1/sessions/${id}/events?limit=1`)).body.last_seq as number;

describe('Platinum Agents, end to end', () => {
  let agentId = '';
  let sessionId = '';

  dbTest('an agent is created at version 1, and only a real change makes a new version', async () => {
    const created = await call('POST', '/v1/agents', {
      name: 'coder',
      model: { provider: 'platinum-test', id: 'scripted' },
      system: 'You write code.',
      tools: [
        { type: 'agent_toolset' },
        { type: 'custom', name: 'get_weather', description: 'Weather for a city', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
      ],
      metadata: { team: 'core' },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ type: 'agent', version: 1, name: 'coder', system: 'You write code.', metadata: { team: 'core' } });
    agentId = created.body.id;

    const same = await call('POST', `/v1/agents/${agentId}`, { system: 'You write code.' });
    expect(same.body.version).toBe(1);
    // name and metadata are not part of a version.
    const renamed = await call('POST', `/v1/agents/${agentId}`, { name: 'coder-2', metadata: { team: null, owner: 'marko' } });
    expect(renamed.body).toMatchObject({ version: 1, name: 'coder-2', metadata: { owner: 'marko' } });
    const changed = await call('POST', `/v1/agents/${agentId}`, { version: 1, system: 'You write careful code.' });
    expect(changed.body).toMatchObject({ version: 2, system: 'You write careful code.' });
    const stale = await call('POST', `/v1/agents/${agentId}`, { version: 1, system: 'lost update' });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'version_conflict', current_version: 2 });

    const versions = await call('GET', `/v1/agents/${agentId}/versions`);
    expect(versions.body.data.map((v: any) => v.version)).toEqual([2, 1]);
    expect((await call('GET', `/v1/agents/${agentId}?version=1`)).body.system).toBe('You write code.');
    expect((await call('GET', '/v1/agents')).body.data.map((a: any) => a.id)).toContain(agentId);
  });

  dbTest('a bad definition is refused with the field that is wrong', async () => {
    const r = await call('POST', '/v1/agents', { name: 'x', model: { provider: 'anthropic', id: 'm' }, tools: [{ type: 'custom', name: 'bash', description: 'd', input_schema: { type: 'object' } }] });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('built-in tool name');
    const unpinned = await call('POST', '/v1/agents', { name: 'x', model: { provider: 'anthropic', id: 'm' }, extensions: ['npm:pi-foo'] });
    expect(unpinned.status).toBe(400);
    expect(unpinned.body.error).toContain('exact version');
    __setConfigValueForTest('agents.test_model_enabled', false);
    try {
      const scripted = await call('POST', '/v1/agents', { name: 'x', model: { provider: 'platinum-test', id: 'scripted' } });
      expect(scripted.status).toBe(400);
      expect(scripted.body.error).toContain('agents.test_model_enabled');
    } finally { __setConfigValueForTest('agents.test_model_enabled', true); }
  });

  dbTest('a session starts, and its tool calls run on its computer', async () => {
    const created = await call('POST', '/v1/sessions', { agent: agentId, title: 'first' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ worker_status: 'provisioning', agent: { id: agentId, version: 2 } });
    sessionId = created.body.id;

    // The first message waits out provisioning.
    const sent = await say(sessionId, '/bash echo hello-from-the-computer > out.txt && cat out.txt');
    expect(sent.status).toBe(200);
    expect(sent.body.data[0]).toMatchObject({ seq: 1, type: 'user.message' });
    // The preview proxy may buffer an encoded stream until the session goes idle.
    // Accept only an uncompressed request here, then relay the real worker's events.
    const [worker] = await pg`SELECT worker_url FROM agent_sessions WHERE id = ${sessionId}`;
    const edge = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch(req) {
        if (req.headers.get('accept-encoding') !== 'identity') return new Response('buffered stream', { status: 406 });
        const url = new URL(req.url);
        return fetch(worker!.worker_url + url.pathname + url.search, { headers: req.headers, signal: req.signal });
      },
    });
    let events;
    try {
      await pg`UPDATE agent_sessions SET worker_url = ${edge.url.origin} WHERE id = ${sessionId}`;
      events = await streamUntil(sessionId, 0, idleWith('end_turn'));
    } finally {
      await pg`UPDATE agent_sessions SET worker_url = ${worker!.worker_url} WHERE id = ${sessionId}`;
      edge.stop(true);
    }
    const types = events.map((e) => e.type);
    expect(types).toContain('agent.tool_use');
    const result = events.find((e) => e.type === 'agent.tool_result');
    expect(result.content[0].text).toContain('hello-from-the-computer');
    expect(events.filter((e) => e.type === 'agent.message').at(-1).content[0].text).toBe('done: hello-from-the-computer');
    expect(readFileSync(join(localDir, sessionId, 'computer', 'workspace', 'out.txt'), 'utf8')).toBe('hello-from-the-computer\n');

    const got = await call('GET', `/v1/sessions/${sessionId}`);
    expect(got.body).toMatchObject({ worker_status: 'ready', status: 'idle', resources: { state_volume_id: `local-state-${sessionId}`, workspace_volume_id: `local-workspace-${sessionId}` } });
    expect(got.body.resources.sandbox_id).toStartWith(`local-${sessionId}-`);
    expect(got.body.resources.image_key).toMatch(/^[0-9a-f]{16}$/);
    expect(got.body.last_event_seq).toBe(events.at(-1).seq);
  }, 60_000);

  dbTest('a custom tool parks the session until the client answers it', async () => {
    const after = await lastSeq(sessionId);
    await say(sessionId, '/tool get_weather {"city":"Berlin"}');
    const parked = await streamUntil(sessionId, after, idleWith('requires_action'));
    const use = parked.find((e) => e.type === 'agent.custom_tool_use');
    expect(use).toMatchObject({ name: 'get_weather', input: { city: 'Berlin' } });
    expect(parked.at(-1).stop_reason.event_ids).toEqual([use.id]);
    expect((await call('GET', `/v1/sessions/${sessionId}`)).body).toMatchObject({ status: 'requires_action', pending_event_ids: [use.id] });

    const wrong = await call('POST', `/v1/sessions/${sessionId}/events`, { events: [{ type: 'user.custom_tool_result', custom_tool_use_id: 'nope', content: [{ type: 'text', text: 'x' }] }] });
    expect(wrong.status).toBe(409);
    const answer = await call('POST', `/v1/sessions/${sessionId}/events`, { events: [{ type: 'user.custom_tool_result', custom_tool_use_id: use.custom_tool_use_id, content: [{ type: 'text', text: 'sunny, 21C' }] }] });
    expect(answer.status).toBe(200);
    const done = await streamUntil(sessionId, after, idleWith('end_turn'));
    expect(done.filter((e) => e.type === 'agent.message').at(-1).content[0].text).toBe('done: sunny, 21C');
  }, 60_000);

  dbTest('a malformed event never reaches the worker', async () => {
    const r = await call('POST', `/v1/sessions/${sessionId}/events`, { events: [{ type: 'user.message', content: [] }] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('invalid_request');
  });

  dbTest('a worker that dies is started again with its whole conversation', async () => {
    const before = await call('GET', `/v1/sessions/${sessionId}/events?limit=1000`);
    const seqBefore = before.body.last_seq;
    local.crashWorker(sessionId);

    const sent = await say(sessionId, 'are you still there?');
    expect(sent.status).toBe(200);
    expect(sent.body.data[0].seq).toBe(seqBefore + 1);
    const after = await streamUntil(sessionId, seqBefore, idleWith('end_turn'));
    expect(after.filter((e) => e.type === 'agent.message').at(-1).content[0].text).toBe('echo: are you still there?');
    const all = await call('GET', `/v1/sessions/${sessionId}/events?limit=1000`);
    expect(all.body.data.slice(0, before.body.data.length)).toEqual(before.body.data);
    // PI reopened its own session file: one file, holding both turns.
    const piFiles = (await import('node:fs')).readdirSync(join(localDir, sessionId, 'state', 'sessions'));
    expect(piFiles).toHaveLength(1);
    expect(readFileSync(join(localDir, sessionId, 'state', 'sessions', piFiles[0]), 'utf8')).toContain('hello-from-the-computer');
  }, 60_000);

  dbTest('a stopped session is read without waking, and wakes on the next message', async () => {
    const stopped = await call('POST', `/v1/sessions/${sessionId}/stop`);
    expect(stopped.body).toMatchObject({ worker_status: 'stopped', status: 'idle' });
    const list = await call('GET', `/v1/sessions/${sessionId}/events?limit=1000`);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThan(10);
    expect((await call('GET', `/v1/sessions/${sessionId}`)).body.worker_status).toBe('stopped');
    const after = list.body.last_seq;
    expect((await say(sessionId, 'wake up')).status).toBe(200);
    await streamUntil(sessionId, after, idleWith('end_turn'));
    expect((await call('GET', `/v1/sessions/${sessionId}`)).body.worker_status).toBe('ready');
  }, 60_000);

  dbTest('two requests that wake a stopped session at once bring up one sandbox, not two', async () => {
    expect((await call('POST', `/v1/sessions/${sessionId}/stop`)).status).toBe(200);
    const before = (await call('GET', `/v1/sessions/${sessionId}/logs?tail=500`)).body.lifecycle.length;
    const [a, b] = await Promise.all([say(sessionId, 'one'), say(sessionId, 'two')]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const after = (await call('GET', `/v1/sessions/${sessionId}/logs?tail=500`)).body.lifecycle.slice(before);
    const ups = after.filter((e: any) => e.op === 'sandbox_built' || e.op === 'woke');
    expect(ups).toHaveLength(1);
  }, 60_000);

  dbTest('the worker API answers only its own session token', async () => {
    const [row] = await pg`SELECT worker_token_enc FROM agent_sessions WHERE id = ${sessionId}`;
    const token = decrypt(row.worker_token_enc);
    const bad = await fetch(`${base}/agent-worker/v1/boot`, { headers: { authorization: 'Bearer ptw_not-a-real-token-at-all-xxxxxxxx' } });
    expect(bad.status).toBe(401);
    const boot = await (await fetch(`${base}/agent-worker/v1/boot`, { headers: { authorization: `Bearer ${token}` } })).json() as any;
    expect(boot).toMatchObject({ session_id: sessionId, computer: { cwd: '/workspace' }, agent: { agent_id: agentId, version: 2, system: 'You write careful code.' } });
    // The worker reaches the control plane for its boot and heartbeat, nothing else.
    const gone = await fetch(`${base}/agent-worker/v1/computer/exec`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'id', cwd: '/workspace', timeout_ms: 1000 }),
    });
    expect(gone.status).toBe(404);
  });

  dbTest('a session moves to a new agent version: refused while busy, applied from its next turn, workspace kept', async () => {
    let after = await lastSeq(sessionId);
    await say(sessionId, '/bash echo kept > keep.txt && cat keep.txt');
    await streamUntil(sessionId, after, idleWith('end_turn'));
    const v3 = await call('POST', `/v1/agents/${agentId}`, { system: 'You are version three.' });
    expect(v3.body.version).toBe(3);

    // Waiting on the client is not idle: the change is refused.
    after = await lastSeq(sessionId);
    await say(sessionId, '/tool get_weather {"city":"Oslo"}');
    const parked = await streamUntil(sessionId, after, idleWith('requires_action'));
    const busy = await call('POST', `/v1/sessions/${sessionId}`, { agent: { version: 'latest' } });
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('session_busy');
    const use = parked.find((e) => e.type === 'agent.custom_tool_use');
    await call('POST', `/v1/sessions/${sessionId}/events`, { events: [{ type: 'user.custom_tool_result', custom_tool_use_id: use.custom_tool_use_id, content: [{ type: 'text', text: 'snow' }] }] });
    await streamUntil(sessionId, after, idleWith('end_turn'));

    after = await lastSeq(sessionId);
    const box = (await call('GET', `/v1/sessions/${sessionId}`)).body.resources.sandbox_id;
    const moved = await call('POST', `/v1/sessions/${sessionId}`, { agent: { version: 'latest' }, title: 'moved', metadata: { ticket: 'T-1' } });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ agent: { id: agentId, version: 3 }, worker_status: 'ready', title: 'moved', metadata: { ticket: 'T-1' } });
    // Same image and size: the worker took it where it is.
    expect(moved.body.resources.sandbox_id).toBe(box);

    await say(sessionId, '/bash cat keep.txt');
    const ev = await streamUntil(sessionId, after, idleWith('end_turn'));
    expect(ev.find((e) => e.type === 'session.updated')).toMatchObject({ agent_version: { from: 2, to: 3 } });
    expect(ev.find((e) => e.type === 'agent.tool_result').content[0].text).toContain('kept');
    const [row] = await pg`SELECT worker_token_enc FROM agent_sessions WHERE id = ${sessionId}`;
    const boot = await (await fetch(`${base}/agent-worker/v1/boot`, { headers: { authorization: `Bearer ${decrypt(row.worker_token_enc)}` } })).json() as any;
    expect(boot.agent).toMatchObject({ version: 3, system: 'You are version three.' });

    // The same version again changes nothing; a version that does not exist is refused.
    expect((await call('POST', `/v1/sessions/${sessionId}`, { agent: { version: 3 } })).body.worker_status).toBe('ready');
    expect((await call('POST', `/v1/sessions/${sessionId}`, { agent: { version: 99 } })).status).toBe(404);
  }, 90_000);

  dbTest('restart brings up a fresh worker on the same volumes, with the conversation and the workspace', async () => {
    const before = await call('GET', `/v1/sessions/${sessionId}/events?limit=1000`);
    const box = (await call('GET', `/v1/sessions/${sessionId}`)).body.resources.sandbox_id;
    const r = await call('POST', `/v1/sessions/${sessionId}/restart`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ worker_status: 'ready', status: 'idle' });
    expect(r.body.resources.sandbox_id).not.toBe(box);
    const after = await call('GET', `/v1/sessions/${sessionId}/events?limit=1000`);
    expect(after.body.data.slice(0, before.body.data.length)).toEqual(before.body.data);
    const seq = after.body.last_seq;
    await say(sessionId, '/bash cat keep.txt');
    const ev = await streamUntil(sessionId, seq, idleWith('end_turn'));
    expect(ev.find((e) => e.type === 'agent.tool_result').content[0].text).toContain('kept');
  }, 90_000);

  dbTest('follow latest: the next message finds the newer version; pinned stays; restart can take latest at once', async () => {
    const ag = await call('POST', '/v1/agents', { name: 'follower', model: { provider: 'platinum-test', id: 'scripted' }, system: 'one',
      tools: [{ type: 'agent_toolset' }, { type: 'custom', name: 'ask_user', description: 'Ask', input_schema: { type: 'object' } }] });
    const follow = await call('POST', '/v1/sessions', { agent: ag.body.id, version_policy: 'latest' });
    const pinned = await call('POST', '/v1/sessions', { agent: ag.body.id });
    expect(follow.body.version_policy).toBe('latest');
    expect(pinned.body.version_policy).toBe('pinned');
    for (const id of [follow.body.id, pinned.body.id]) { await say(id, 'hi'); await streamUntil(id, 0, idleWith('end_turn')); }

    expect((await call('POST', `/v1/agents/${ag.body.id}`, { system: 'two' })).body.version).toBe(2);
    let after = await lastSeq(follow.body.id);
    await say(follow.body.id, 'after the update');
    let ev = await streamUntil(follow.body.id, after, idleWith('end_turn'));
    expect(ev.find((e) => e.type === 'session.updated')).toMatchObject({ agent_version: { from: 1, to: 2 } });
    expect((await call('GET', `/v1/sessions/${follow.body.id}`)).body.agent.version).toBe(2);
    await say(pinned.body.id, 'still on one');
    expect((await call('GET', `/v1/sessions/${pinned.body.id}`)).body.agent.version).toBe(1);

    // Busy (waiting on the client): the move waits, the message is not held up.
    after = await lastSeq(follow.body.id);
    await say(follow.body.id, '/tool ask_user {}');
    const parked = await streamUntil(follow.body.id, after, idleWith('requires_action'));
    expect((await call('POST', `/v1/agents/${ag.body.id}`, { system: 'three' })).body.version).toBe(3);
    expect((await say(follow.body.id, 'steer while waiting')).status).toBe(200);
    expect((await call('GET', `/v1/sessions/${follow.body.id}`)).body.agent.version).toBe(2);
    const use = parked.find((e) => e.type === 'agent.custom_tool_use');
    await call('POST', `/v1/sessions/${follow.body.id}/events`, { events: [{ type: 'user.custom_tool_result', custom_tool_use_id: use.custom_tool_use_id, content: [{ type: 'text', text: 'ok' }] }] });
    await streamUntil(follow.body.id, after, (e) => e.type === 'session.status_idle' && e.stop_reason.type !== 'requires_action');
    await say(follow.body.id, 'now idle');
    expect((await call('GET', `/v1/sessions/${follow.body.id}`)).body.agent.version).toBe(3);

    // Reboot to latest: one call, no waiting for idle.
    const rebooted = await call('POST', `/v1/sessions/${pinned.body.id}/restart`, { agent: { version: 'latest' } });
    expect(rebooted.status).toBe(200);
    expect(rebooted.body).toMatchObject({ agent: { version: 3 }, worker_status: 'ready', version_policy: 'pinned' });

    // The logs tell the story.
    const logs = await call('GET', `/v1/sessions/${follow.body.id}/logs?tail=200`);
    expect(logs.status).toBe(200);
    const ops = logs.body.lifecycle.map((e: any) => e.op);
    expect(ops.slice(0, 3)).toEqual(['created', 'volumes_created', 'ready']);
    expect(logs.body.lifecycle.filter((e: any) => e.op === 'version_moved').map((e: any) => [e.from, e.to, e.by])).toEqual([[1, 2, 'auto'], [2, 3, 'auto']]);
    expect(logs.body.lifecycle.find((e: any) => e.op === 'auto_update_deferred')).toMatchObject({ from: 2, to: 3, reason: 'session_busy' });
    expect(logs.body.worker.source).toBe('worker');
    expect(logs.body.worker.lines.filter((l: any) => l.event === 'booted').map((l: any) => l.agent_version)).toEqual([1, 2, 3]);
    const pinnedOps = (await call('GET', `/v1/sessions/${pinned.body.id}/logs`)).body.lifecycle.map((e: any) => `${e.op}${e.by ? `:${e.by}` : ''}`);
    expect(pinnedOps).toContain('version_moved:restart');
    expect(pinnedOps).toContain('restarted');
    for (const id of [follow.body.id, pinned.body.id]) await call('DELETE', `/v1/sessions/${id}`);
  }, 120_000);

  dbTest('history as messages, large content by reference: blobs, images, pages, the message stream', async () => {
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const ses = (await call('POST', '/v1/sessions', { agent: agentId })).body.id;
    const up = await fetch(`${base}/v1/sessions/${ses}/blobs`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG });
    expect(up.status).toBe(201);
    const ref = await up.json() as any;
    expect(ref).toMatchObject({ mime_type: 'image/png', size: PNG.byteLength });
    expect(ref.blob).toMatch(/^sha256:[0-9a-f]{64}$/);
    const sent = await call('POST', `/v1/sessions/${ses}/events`, { events: [{ type: 'user.message', content: [
      { type: 'text', text: 'two pictures' }, { type: 'image', blob: ref.blob }, { type: 'image', data: PNG.toString('base64'), mime_type: 'image/png' },
    ] }] });
    expect(sent.status).toBe(200);
    // Both recorded as the same reference; no bytes in the event.
    expect(sent.body.data[0].content.slice(1)).toEqual([{ type: 'image', ...ref }, { type: 'image', ...ref }]);
    await streamUntil(ses, 0, idleWith('end_turn'), 60_000);
    const back = await fetch(`${base}/v1/sessions/${ses}/blobs/${ref.blob}`);
    expect(back.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await back.arrayBuffer())).toEqual(PNG);
    expect((await call('POST', `/v1/sessions/${ses}/events`, { events: [{ type: 'user.message', content: [{ type: 'image', blob: `sha256:${'1'.repeat(64)}` }] }] })).body.code).toBe('blob_not_found');

    for (let i = 0; i < 3; i++) { const a = await lastSeq(ses); await say(ses, `turn ${i}`); await streamUntil(ses, a, idleWith('end_turn')); }
    const page = await call('GET', `/v1/sessions/${ses}/messages?limit=4`);
    expect(page.status).toBe(200);
    expect(page.body.data.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(page.body.data).toHaveLength(4);
    expect(page.body.data.at(-1)).toMatchObject({ role: 'assistant', status: 'complete', blocks: [{ type: 'text', text: 'echo: turn 2' }] });
    expect(page.body.has_more).toBe(true);
    const first = await call('GET', `/v1/sessions/${ses}/messages?before=${page.body.data[0].seq}`);
    expect(first.body.data[0]).toMatchObject({ seq: 1, role: 'user', blocks: [{ type: 'text', text: 'two pictures' }, { type: 'image', blob: ref.blob }, { type: 'image', blob: ref.blob }] });
    expect(first.body.has_more).toBe(false);
    const newest = await call('GET', `/v1/sessions/${ses}/events?order=desc&limit=2&types=user.message`);
    expect(newest.body.data.map((e: any) => e.content[0].text)).toEqual(['turn 1', 'turn 2']);

    // The message stream, through the control plane.
    const res = await fetch(`${base}/v1/sessions/${ses}/events/stream?view=messages&after=0`);
    const reader = res.body!.getReader();
    let buf = '';
    const t0 = Date.now();
    while (!buf.includes('echo: turn 2') && Date.now() - t0 < 10_000) buf += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(buf).toContain('event: message');
    expect(buf).toContain('echo: turn 2');

    const huge = JSON.stringify({ events: [{ type: 'user.message', content: [{ type: 'text', text: 'x'.repeat(26 * 1024 * 1024) }] }] });
    const big = await fetch(`${base}/v1/sessions/${ses}/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: huge });
    expect(big.status).toBe(413);
    expect(((await big.json()) as any).code).toBe('body_too_large');
    await call('DELETE', `/v1/sessions/${ses}`);
  }, 120_000);

  dbTest('history without the sandbox: the journal copies every event and blob; a stopped session is read, paged and streamed without waking', async () => {
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const ses = (await call('POST', '/v1/sessions', { agent: agentId })).body.id;
    const sent = await call('POST', `/v1/sessions/${ses}/events`, { events: [{ type: 'user.message', content: [{ type: 'text', text: 'kept' }, { type: 'image', data: PNG.toString('base64'), mime_type: 'image/png' }] }] });
    const blob = sent.body.data[0].content[1].blob;
    await streamUntil(ses, 0, idleWith('end_turn'));
    const last = await lastSeq(ses);
    // The journal catches up within moments.
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [r] = await pg`SELECT journal_seq FROM agent_sessions WHERE id = ${ses}`;
      if (r.journal_seq === last || Date.now() > deadline) { expect(r.journal_seq).toBe(last); break; }
      await Bun.sleep(100);
    }
    const [{ n }] = await pg`SELECT count(*)::int AS n FROM agent_session_blobs WHERE session_id = ${ses} AND blob = ${blob}`;
    expect(n).toBe(1);

    expect((await call('POST', `/v1/sessions/${ses}/stop`)).body.worker_status).toBe('stopped');
    const stillStopped = async () => expect((await pg`SELECT status FROM agent_sessions WHERE id = ${ses}`)[0].status).toBe('stopped');

    const msgs = await call('GET', `/v1/sessions/${ses}/messages`);
    expect(msgs.status).toBe(200);
    expect(msgs.body.data.map((m: any) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs.body.data[0].blocks[1]).toMatchObject({ type: 'image', blob });
    expect(msgs.body.last_event_seq).toBe(last);
    await stillStopped();
    const evs = await call('GET', `/v1/sessions/${ses}/events?order=desc&limit=2`);
    expect(evs.body.data.map((e: any) => e.seq)).toEqual([last - 1, last]);
    expect((await call('GET', `/v1/sessions/${ses}/events?types=user.message`)).body.data).toHaveLength(1);
    const img = await fetch(`${base}/v1/sessions/${ses}/blobs/${blob}`);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await img.arrayBuffer())).toEqual(PNG);
    await stillStopped();

    // Served from the journal's copy, a stored blob carries the guard too.
    expect(img.headers.get('x-content-type-options')).toBe('nosniff');
    expect(img.headers.get('content-security-policy')).toContain('sandbox');
        // The stream of a stopped session: from the journal, not the sandbox.
    for (const view of ['', '&view=messages']) {
      const ac = new AbortController();
      const res = await fetch(`${base}/v1/sessions/${ses}/events/stream?after=0${view}`, { signal: ac.signal });
      const reader = res.body!.getReader();
      let buf = '';
      const t0 = Date.now();
      while (!buf.includes('echo: kept') && Date.now() - t0 < 5000) buf += new TextDecoder().decode((await reader.read()).value);
      ac.abort();
      expect(buf).toContain('echo: kept');
    }
    await stillStopped();

    // A blob of a type a browser would run is never served as itself: an
    // inert attachment, wherever it is read from.
    for (const type of ['text/html', 'text/html; x=json', 'text/html; charset=text/event-stream', 'image/svg+xml']) {
      const html = await (await fetch(`${base}/v1/sessions/${ses}/blobs`, { method: 'POST', headers: { 'content-type': type }, body: `<script>alert(${JSON.stringify(type)})</script>` })).json() as any;
      const served = await fetch(`${base}/v1/sessions/${ses}/blobs/${html.blob}`);
      expect(`${type}: ${served.headers.get('content-disposition')}`).toBe(`${type}: attachment`);
      expect(served.headers.get('x-content-type-options')).toBe('nosniff');
      expect(served.headers.get('content-security-policy')).toContain('sandbox');
    }

    // Stopped by the platform behind the control plane's back (auto-stop): a
    // read finds it stopped, records it, and still does not wake it.
    await say(ses, 'again');
    await streamUntil(ses, last, idleWith('end_turn'));
    expect((await pg`SELECT status FROM agent_sessions WHERE id = ${ses}`)[0].status).toBe('ready');
    const caught = await lastSeq(ses);
    for (const end = Date.now() + 10_000; (await pg`SELECT journal_seq FROM agent_sessions WHERE id = ${ses}`)[0].journal_seq !== caught && Date.now() < end;) await Bun.sleep(100);
    local.crashWorker(ses);
    expect((await call('GET', `/v1/sessions/${ses}/messages`)).status).toBe(200);
    expect((await pg`SELECT status FROM agent_sessions WHERE id = ${ses}`)[0].status).toBe('stopped');
    expect((await call('GET', `/v1/sessions/${ses}`)).body.worker_status).toBe('stopped');
    const logs = (await call('GET', `/v1/sessions/${ses}/logs`)).body.lifecycle as any[];
    expect(logs.at(-1)).toMatchObject({ op: 'stopped', by: 'platform' });
    await stillStopped();

    // A stream opened while the session is stopped (served from the journal)
    // goes on with the live worker when a message wakes it: the client sees
    // the woken turn on the same connection, without reconnecting.
    const from = await lastSeq(ses);
    expect(from).toBe(caught);
    const watching = streamUntil(ses, from, idleWith('end_turn'));
    await Bun.sleep(500);
    expect((await say(ses, 'woken')).status).toBe(200);
    const woken = await watching;
    expect(woken.find((e) => e.type === 'user.message')?.content[0].text).toBe('woken');
    expect(woken.every((e, i) => i === 0 || e.seq > woken[i - 1].seq)).toBe(true);
    expect((await call('POST', `/v1/sessions/${ses}/stop`)).body.worker_status).toBe('stopped');

    expect((await call('DELETE', `/v1/sessions/${ses}`)).status).toBe(204);
    expect((await pg`SELECT count(*)::int AS n FROM agent_session_events WHERE session_id = ${ses}`)[0].n).toBe(0);
    expect((await pg`SELECT count(*)::int AS n FROM agent_session_blobs WHERE session_id = ${ses}`)[0].n).toBe(0);
  }, 90_000);

  dbTest("a session's files: upload, the agent works on them, download; outside paths refused", async () => {
    const up = await fetch(`${base}/v1/sessions/${sessionId}/files?path=input/data.csv`, { method: 'PUT', body: 'a,b\n1,2\n' });
    expect(up.status).toBe(200);
    expect(await up.json()).toMatchObject({ type: 'file', path: '/workspace/input/data.csv', size: 8 });
    const after = await lastSeq(sessionId);
    await say(sessionId, '/bash wc -l < input/data.csv > input/count.txt && cat input/count.txt');
    await streamUntil(sessionId, after, idleWith('end_turn'));
    const down = await fetch(`${base}/v1/sessions/${sessionId}/files?path=input/count.txt`);
    expect(down.headers.get('content-type')).toBe('application/octet-stream');
    expect((await down.text()).trim()).toBe('2');
    const dir = await (await fetch(`${base}/v1/sessions/${sessionId}/files?path=input`)).json() as any;
    expect(dir.entries.map((e: any) => e.name)).toEqual(['count.txt', 'data.csv']);
    expect((await fetch(`${base}/v1/sessions/${sessionId}/files?path=/etc/passwd`)).status).toBe(403);
    expect((await fetch(`${base}/v1/sessions/${sessionId}/files?path=input`, { method: 'DELETE' })).status).toBe(200);
    expect((await fetch(`${base}/v1/sessions/${sessionId}/files?path=input`)).status).toBe(404);
  }, 60_000);

  dbTest('two sessions share a mounted volume; it outlives them', async () => {
    const mk = async (path: string, read_only = false) => {
      const r = await call('POST', '/v1/sessions', { agent: agentId, mounts: [{ volume: 'team-share', path, read_only }] });
      expect(r.status).toBe(201);
      expect(r.body.mounts).toEqual([{ volume: 'team-share', path, read_only }]);
      return r.body.id as string;
    };
    const a = await mk('/mnt/share');
    const b = await mk('/mnt/team', true);
    expect((await fetch(`${base}/v1/sessions/${a}/files?path=/mnt/share/hello.txt`, { method: 'PUT', body: 'from a' })).status).toBe(200);
    // Locally a command's absolute paths are this machine's; from /workspace,
    // ../mnt/team is the session's /mnt/team. (On Platinum it is a real mount.)
    await say(b, '/bash cat ../mnt/team/hello.txt');
    // A fresh session's first turn: generous under a loaded test run.
    const ev = await streamUntil(b, 0, idleWith('end_turn'), 60_000);
    expect(ev.find((e) => e.type === 'agent.tool_result').content[0].text).toContain('from a');
    expect(await (await fetch(`${base}/v1/sessions/${b}/files?path=/mnt/team/hello.txt`)).text()).toBe('from a');
    expect((await fetch(`${base}/v1/sessions/${b}/files?path=/mnt/team/x.txt`, { method: 'PUT', body: 'no' })).status).toBe(403);

    expect((await call('DELETE', `/v1/sessions/${a}`)).status).toBe(204);
    expect(readFileSync(join(local.volumeDir('team-share'), 'hello.txt'), 'utf8')).toBe('from a');
    expect(await (await fetch(`${base}/v1/sessions/${b}/files?path=/mnt/team/hello.txt`)).text()).toBe('from a');
    expect((await call('DELETE', `/v1/sessions/${b}`)).status).toBe(204);
    expect(existsSync(local.volumeDir('team-share'))).toBe(true);
  }, 90_000);

  dbTest('a mount is refused over the system, the state or the workspace, and without volume scope', async () => {
    for (const path of ['/state', '/workspace/x', '/', '/usr/local', '/mnt/a/../b']) {
      const r = await call('POST', '/v1/sessions', { agent: agentId, mounts: [{ volume: 'v', path }] });
      expect(`${path} ${r.status}`).toBe(`${path} 400`);
    }
    const two = await call('POST', '/v1/sessions', { agent: agentId, mounts: [{ volume: 'v', path: '/mnt/a' }, { volume: 'w', path: '/mnt/a/b' }] });
    expect(two.status).toBe(400);
    for (const path of ['/./state', '//state', '/mnt/a/', '/opt/pi-worker']) {
      const r = await call('POST', '/v1/sessions', { agent: agentId, mounts: [{ volume: 'v', path }] });
      expect(`${path} ${r.status}`).toBe(`${path} 400`);
    }
    const own = await call('POST', '/v1/sessions', { agent: agentId, mounts: [{ volume: `agent-state-${sessionId.toLowerCase()}`, path: '/mnt/x' }] });
    expect(own.body.code).toBe('session_volume');
    for (const cwd of ['/', '/usr/local/sbin', '/opt/pi-worker', '/etc', '/./workspace']) {
      const r = await call('POST', '/v1/agents', { name: 'x', model: { provider: 'platinum-test', id: 'scripted' }, sandbox: { cwd } });
      expect(`${cwd} ${r.status}`).toBe(`${cwd} 400`);
    }
    const { createSession } = await import('./service');
    const scoped: any = { orgId, apiKeyId: 'key_x', role: 'org', scopes: ['agents:write'] };
    await expect(createSession(scoped, { agent: agentId, mounts: [{ volume: 'v', path: '/mnt/a' }] })).rejects.toMatchObject({ status: 403, code: 'insufficient_scope' });
    const reader: any = { ...scoped, scopes: ['agents:write', 'volumes:read'] };
    await expect(createSession(reader, { agent: agentId, mounts: [{ volume: 'v', path: '/mnt/a' }] })).rejects.toMatchObject({ status: 403 });
    const { row } = await createSession(reader, { agent: agentId, mounts: [{ volume: 'v', path: '/mnt/a', read_only: true }] });
    expect(row.mounts).toEqual([{ volume: 'v', path: '/mnt/a', read_only: true }]);
    await pg`DELETE FROM agent_sessions WHERE id = ${row.id}`;
  }, 30_000);

  dbTest('an archived agent starts no session; deleting a session removes its worker and state', async () => {
    const other = await call('POST', '/v1/agents', { name: 'temp', model: { provider: 'platinum-test', id: 'scripted' } });
    expect((await call('POST', `/v1/agents/${other.body.id}/archive`)).body.archived_at).not.toBeNull();
    const refused = await call('POST', '/v1/sessions', { agent: other.body.id });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('agent_archived');

    expect((await call('DELETE', `/v1/sessions/${sessionId}`)).status).toBe(204);
    expect(existsSync(join(localDir, sessionId))).toBe(false);
    expect((await call('GET', `/v1/sessions/${sessionId}`)).status).toBe(404);
  }, 30_000);

  dbTest('a model_secret session needs an org owner or admin', async () => {
    const a = await call('POST', '/v1/agents', { name: 'keyed', model: { provider: 'anthropic', id: 'claude-opus-5-5' }, model_secret: 'anthropic' });
    expect(a.status).toBe(201);
    const refused = await call('POST', '/v1/sessions', { agent: a.body.id });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('owner_admin_only');
  });

  dbTest('with the flag off, every route is gone, unless the org has a grant; a grant of false turns one org off', async () => {
    __setConfigValueForTest('flags.agents_enabled', false);
    try {
      expect((await call('GET', '/v1/agents')).status).toBe(404);
      expect((await call('POST', '/v1/sessions', { agent: agentId })).status).toBe(404);
      __setConfigValueForTest('limits.org_overrides', { [orgId]: { agents: true } });
      expect((await call('GET', '/v1/agents')).status).toBe(200);
      __setConfigValueForTest('flags.agents_enabled', true);
      __setConfigValueForTest('limits.org_overrides', { [orgId]: { agents: false } });
      expect((await call('GET', '/v1/agents')).status).toBe(404);
    } finally {
      __setConfigValueForTest('limits.org_overrides', undefined);
      __setConfigValueForTest('flags.agents_enabled', true);
    }
  });
});

describe('a session of its own: overrides, start, client ids, fork', () => {
  let agentId = '';
  const bashOut = async (id: string, command: string) => {
    const from = await lastSeq(id);
    expect((await say(id, `/bash ${command}`)).status).toBe(200);
    const seen = await streamUntil(id, from, idleWith('end_turn'));
    return seen.find((e) => e.type === 'agent.message').content[0].text as string;
  };

  dbTest('one agent serves many sessions: each has its own variables, model and instructions', async () => {
    const a = await call('POST', '/v1/agents', { name: 'shared', model: { provider: 'anthropic', id: 'claude-x' }, system: 'Base.' });
    agentId = a.body.id;
    const made = await call('POST', '/v1/sessions', {
      agent: agentId, model: { provider: 'platinum-test', id: 'scripted' }, instructions: 'Project rules.', env: { PROJECT: 'alpha-secret', REGION: 'eu' },
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ env_names: ['PROJECT', 'REGION'], overrides: { instructions: 'Project rules.', model: { provider: 'platinum-test' } }, forked_from: null });
    expect(JSON.stringify(made.body)).not.toContain('alpha-secret');
    const id = made.body.id;
    expect(await bashOut(id, 'echo $PROJECT-$REGION')).toBe('done: alpha-secret-eu');
    // At rest the values are ciphertext, and the worker gets agent + session text.
    const [row] = await pg`SELECT env_enc::text AS env, worker_token_enc FROM agent_sessions WHERE id = ${id}`;
    expect(row.env).not.toContain('alpha-secret');
    const boot = await fetch(`${base}/agent-worker/v1/boot`, { headers: { authorization: `Bearer ${decrypt(row.worker_token_enc)}` } }).then((r) => r.json()) as any;
    expect(boot.agent.system).toBe('Base.\n\nProject rules.');
    // Changed on a live worker, without a restart.
    const before = (await call('GET', `/v1/sessions/${id}`)).body.resources.sandbox_id;
    const upd = await call('POST', `/v1/sessions/${id}`, { env: { PROJECT: 'beta', REGION: null } });
    expect(upd.body.env_names).toEqual(['PROJECT']);
    expect(await bashOut(id, 'echo $PROJECT-$REGION')).toBe('done: beta-');
    expect((await call('GET', `/v1/sessions/${id}`)).body.resources.sandbox_id).toBe(before);
    // Back to the agent's own model, which this session then boots with.
    const back = await call('POST', `/v1/sessions/${id}`, { model: null });
    // ... which PI does not have: said at once, and no message runs on the model before it.
    expect(back).toMatchObject({ status: 409, body: { code: 'config_refused' } });
    expect((await call('GET', `/v1/sessions/${id}`)).body.overrides).toEqual({ instructions: 'Project rules.' });
    expect(await say(id, '/bash echo no')).toMatchObject({ status: 409, body: { code: 'config_refused' } });
    expect((await call('POST', `/v1/sessions/${id}`, { model: { provider: 'platinum-test', id: 'scripted' } })).status).toBe(200);
    expect(await bashOut(id, 'echo yes')).toBe('done: yes');
    expect((await call('DELETE', `/v1/sessions/${id}`)).status).toBe(204);
  }, 60_000);

  dbTest("variables that would reach past the agent's user are refused", async () => {
    for (const name of ['PT_AGENT_TOKEN', 'PI_WORKER_PORT', 'LD_PRELOAD', 'HOME', '1BAD']) {
      const r = await call('POST', '/v1/sessions', { agent: agentId, env: { [name]: 'x' } });
      expect([name, r.status]).toEqual([name, 400]);
    }
  });

  dbTest('a message sent again under its client_id runs once, and start brings a stopped session up without cutting anything', async () => {
    const { body: s } = await call('POST', '/v1/sessions', { agent: agentId, model: { provider: 'platinum-test', id: 'scripted' } });
    const send = () => call('POST', `/v1/sessions/${s.id}/events`, { events: [{ type: 'user.message', content: [{ type: 'text', text: 'hi' }], client_id: 'c-1' }] });
    const first = await send();
    await streamUntil(s.id, 0, idleWith('end_turn'));
    await call('POST', `/v1/sessions/${s.id}/stop`);
    const up = await call('POST', `/v1/sessions/${s.id}/start`);
    expect(up.body).toMatchObject({ worker_status: 'ready', status: 'idle' });
    expect((await send()).body.data).toEqual(first.body.data);
    const box = up.body.resources.sandbox_id;
    expect((await call('POST', `/v1/sessions/${s.id}/start`)).body.resources.sandbox_id).toBe(box);
    const events = (await call('GET', `/v1/sessions/${s.id}/events?limit=1000`)).body.data;
    expect(events.filter((e: any) => e.type === 'user.message')).toHaveLength(1);
    expect(events.filter((e: any) => e.type === 'agent.message')).toHaveLength(1);
    await call('DELETE', `/v1/sessions/${s.id}`);
  }, 60_000);

  dbTest('a fork has the transcript, the files, the history and the blobs, then goes its own way and outlives its source', async () => {
    const { body: s } = await call('POST', '/v1/sessions', { agent: agentId, title: 'main', model: { provider: 'platinum-test', id: 'scripted' }, env: { WHO: 'source' }, metadata: { k: 'v' } });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    await call('POST', `/v1/sessions/${s.id}/events`, { events: [{ type: 'user.message', content: [{ type: 'text', text: 'look' }, { type: 'image', data: png.toString('base64'), mime_type: 'image/png' }] }] });
    await streamUntil(s.id, 0, idleWith('end_turn'));
    await bashOut(s.id, 'echo shared > note.txt');
    const at = await lastSeq(s.id);

    const forked = await call('POST', `/v1/sessions/${s.id}/fork`, { title: 'try B', env: { WHO: 'fork' }, metadata: { b: '1' } });
    expect(forked.status).toBe(201);
    const f = forked.body;
    expect(f).toMatchObject({ title: 'try B', metadata: { k: 'v', b: '1' }, forked_from: { session_id: s.id, at_seq: at }, last_event_seq: at });
    expect(f.resources.state_volume_id).not.toBe(s.resources.state_volume_id);

    expect(await bashOut(f.id, 'cat note.txt; echo $WHO')).toBe('done: shared');
    await bashOut(f.id, 'echo changed > note.txt');
    expect(await bashOut(s.id, 'cat note.txt')).toBe('done: shared');

    const src = (await call('GET', `/v1/sessions/${s.id}/events?limit=1000`)).body.data;
    const own = (await call('GET', `/v1/sessions/${f.id}/events?limit=1000`)).body.data;
    expect(own.slice(0, at)).toEqual(src.slice(0, at));
    expect(own[at]).toMatchObject({ type: 'session.forked', session_id: f.id, from: { session_id: s.id, at_seq: at } });
    expect(JSON.stringify(src)).not.toContain('session.forked');

    // The blob's bytes are shared: the fork still reads them once its source is deleted.
    const blob = src.find((e: any) => e.type === 'user.message').content.find((c: any) => c.type === 'image').blob;
    expect((await call('DELETE', `/v1/sessions/${s.id}`)).status).toBe(204);
    await call('POST', `/v1/sessions/${f.id}/stop`);
    const img = await fetch(`${base}/v1/sessions/${f.id}/blobs/${blob}`);
    expect(Buffer.from(await img.arrayBuffer()).equals(png)).toBe(true);
    // A stopped session forks too, with nothing started.
    const g = await call('POST', `/v1/sessions/${f.id}/fork`);
    expect(g.status).toBe(201);
    expect(await bashOut(g.body.id, 'cat note.txt')).toBe('done: changed');
    await call('DELETE', `/v1/sessions/${g.body.id}`);
    await call('DELETE', `/v1/sessions/${f.id}`);
    expect((await pg`SELECT count(*)::int AS n FROM agent_session_blobs WHERE session_id IN (${s.id}, ${f.id}, ${g.body.id})`)[0].n).toBe(0);
  }, 90_000);

  dbTest('a stopped sandbox goes on in the same process: what changed meanwhile reaches it before the next message', async () => {
    const asleep = new Map<string, any>();
    const procs = (local as any).procs as Map<string, any>;
    const mem = local as any, was = { stop: local.stopWorker, ensure: local.ensureWorker };
    const discards: boolean[] = [];
    // As on Platinum: a stop keeps the memory unless told to discard it.
    mem.stopWorker = async function (a: any, s: any, o: { fresh?: boolean } = {}) {
      discards.push(!!o.fresh);
      if (o.fresh || !procs.has(s.id)) return was.stop.call(local, a, s);
      asleep.set(s.id, procs.get(s.id)); procs.delete(s.id); return true;
    };
    mem.ensureWorker = async function (a: any, s: any, i: any) {
      const p = asleep.get(s.id);
      if (!p) return was.ensure.call(local, a, s, i);
      asleep.delete(s.id); procs.set(s.id, p);
      return { sandboxId: s.sandboxId, imageKey: s.imageKey, endpoint: { url: `http://127.0.0.1:${p.port}` }, how: 'started' };
    };
    try {
      const { body: s } = await call('POST', '/v1/sessions', { agent: agentId, model: { provider: 'platinum-test', id: 'scripted' }, env: { X: 'old' } });
      expect(await bashOut(s.id, 'echo $X')).toBe('done: old');
      // The sleeping process cannot journal, and bashOut reads on from the journal.
      const seq = await lastSeq(s.id);
      while ((await pg`SELECT journal_seq::int AS n FROM agent_sessions WHERE id = ${s.id}`)[0]!.n < seq) await Bun.sleep(20);
      await call('POST', `/v1/sessions/${s.id}/stop`);
      expect((await call('POST', `/v1/sessions/${s.id}`, { env: { X: 'new' }, instructions: 'Be brief.' })).status).toBe(200);
      expect(await bashOut(s.id, 'echo $X')).toBe('done: new');
      const pid = procs.get(s.id).child.pid;
      // A restart is a new process, also for a session that was stopped with its memory.
      for (const stop of [false, true]) {
        if (stop) await call('POST', `/v1/sessions/${s.id}/stop`);
        discards.length = 0;
        expect((await call('POST', `/v1/sessions/${s.id}/restart`)).status).toBe(200);
        expect(discards).toContain(true);
        expect(procs.get(s.id).child.pid).not.toBe(pid);
      }
      await call('DELETE', `/v1/sessions/${s.id}`);
    } finally { mem.stopWorker = was.stop; mem.ensureWorker = was.ensure; for (const p of asleep.values()) p.child.kill('SIGKILL'); }
  }, 60_000);

  dbTest('variables changed after the worker read them, and before it was up, still apply', async () => {
    const mem = local as any, was = local.ensureWorker;
    let changed: any;
    mem.ensureWorker = async function (a: any, s: any, i: any) {
      const up = await was.call(local, a, s, i);
      changed ??= await call('POST', `/v1/sessions/${s.id}`, { env: { X: 'new' } });
      return up;
    };
    try {
      const { body: s } = await call('POST', '/v1/sessions', { agent: agentId, model: { provider: 'platinum-test', id: 'scripted' }, env: { X: 'old' } });
      expect(await bashOut(s.id, 'echo $X')).toBe('done: new');
      expect(changed.status).toBe(200);
      await call('DELETE', `/v1/sessions/${s.id}`);
    } finally { mem.ensureWorker = was; }
  }, 60_000);

  dbTest('a message that reaches the source while it is forked is not in the fork, whose own history is whole', async () => {
    const { body: s } = await call('POST', '/v1/sessions', { agent: agentId, model: { provider: 'platinum-test', id: 'scripted' } });
    await bashOut(s.id, 'echo first');
    const [hold] = await pg`SELECT journal_seq::int AS n FROM agent_sessions WHERE id = ${s.id}`;
    const at = await lastSeq(s.id);
    journalHeld = true;
    await bashOut(s.id, 'echo second');
    const before = await lastSeq(s.id);
    const forking = call('POST', `/v1/sessions/${s.id}/fork`);
    await Bun.sleep(400);
    await bashOut(s.id, 'echo later');
    journalHeld = false;
    const f = await forking;
    expect(at).toBeGreaterThanOrEqual(hold!.n);
    expect(f.body.forked_from.at_seq).toBe(before);
    expect(await bashOut(f.body.id, 'echo own')).toBe('done: own');
    await call('POST', `/v1/sessions/${f.body.id}/stop`);
    const own = (await call('GET', `/v1/sessions/${f.body.id}/events?limit=1000`)).body.data;
    expect(JSON.stringify(own)).not.toContain('later');
    expect(own[before]).toMatchObject({ type: 'session.forked' });
    expect(JSON.stringify(own)).toContain('done: own');
    for (const id of [s.id, f.body.id]) await call('DELETE', `/v1/sessions/${id}`);
  }, 60_000);

  dbTest('a session whose sandbox state is not known is not forked; an archived agent starts no fork', async () => {
    const { body: a } = await call('POST', '/v1/agents', { name: 'short-lived', model: { provider: 'platinum-test', id: 'scripted' } });
    const { body: s } = await call('POST', '/v1/sessions', { agent: a.id });
    await bashOut(s.id, 'echo hi');
    const mem = local as any, was = local.isRunning;
    mem.isRunning = async () => 'unknown';
    try { expect(await call('POST', `/v1/sessions/${s.id}/fork`)).toMatchObject({ status: 503, body: { code: 'sandbox_state_unknown' } }); }
    finally { mem.isRunning = was; }
    await call('POST', `/v1/agents/${a.id}/archive`);
    expect(await call('POST', `/v1/sessions/${s.id}/fork`)).toMatchObject({ status: 409, body: { code: 'agent_archived' } });
    await call('DELETE', `/v1/sessions/${s.id}`);
  }, 60_000);

  dbTest('a message sent while a new sandbox is on its way is answered there, not cut with the old one', async () => {
    const { body: a } = await call('POST', '/v1/agents', { name: 'imaged', model: { provider: 'platinum-test', id: 'scripted' } });
    const { body: s } = await call('POST', '/v1/sessions', { agent: a.id });
    await bashOut(s.id, 'echo one');
    const from = await lastSeq(s.id);
    await call('POST', `/v1/agents/${a.id}`, { sandbox: { setup: ['true'] } });
    const mem = local as any, was = local.stopWorker;
    let stopping = () => {};
    const started = new Promise<void>((r) => { stopping = r; });
    mem.stopWorker = async function (...x: any[]) { stopping(); await Bun.sleep(600); return was.apply(local, x as any); };
    try {
      const moving = call('POST', `/v1/sessions/${s.id}`, { agent: { version: 'latest' } });
      await started;
      expect((await say(s.id, '/bash echo two')).status).toBe(200);
      expect((await moving).status).toBe(200);
      const seen = await streamUntil(s.id, from, idleWith('end_turn'));
      expect(seen.find((e) => e.type === 'agent.message').content[0].text).toBe('done: two');
      expect(seen.some((e) => e.type === 'session.status_rescheduled')).toBe(false);
    } finally { mem.stopWorker = was; }
    await call('DELETE', `/v1/sessions/${s.id}`);
  }, 60_000);

  dbTest('a session that does not say whether it is idle is not changed', async () => {
    const { body: s } = await call('POST', '/v1/sessions', { agent: agentId, model: { provider: 'platinum-test', id: 'scripted' } });
    await bashOut(s.id, 'echo one');
    const mem = local as any, was = local.isRunning;
    mem.isRunning = async () => 'unknown';
    try { expect(await call('POST', `/v1/sessions/${s.id}`, { instructions: 'x' })).toMatchObject({ status: 503, body: { code: 'worker_not_ready' } }); }
    finally { mem.isRunning = was; }
    expect((await call('GET', `/v1/sessions/${s.id}`)).body.overrides.instructions).toBeUndefined();
    await call('DELETE', `/v1/sessions/${s.id}`);
  }, 60_000);

  dbTest('a session that is running a turn is not forked', async () => {
    const { body: s } = await call('POST', '/v1/sessions', { agent: agentId, model: { provider: 'platinum-test', id: 'scripted' } });
    await say(s.id, '/sleep 20000');
    await streamUntil(s.id, 0, (e) => e.type === 'session.status_running');
    const r = await call('POST', `/v1/sessions/${s.id}/fork`);
    expect([r.status, r.body.code]).toEqual([409, 'session_busy']);
    expect((await pg`SELECT count(*)::int AS n FROM agent_sessions WHERE forked_from->>'session_id' = ${s.id}`)[0].n).toBe(0);
    await call('DELETE', `/v1/sessions/${s.id}`);
  }, 60_000);

  dbTest('a fork whose volumes cannot be made leaves nothing behind, and its source works on', async () => {
    const { body: s } = await call('POST', '/v1/sessions', { agent: agentId, model: { provider: 'platinum-test', id: 'scripted' } });
    await bashOut(s.id, 'echo one');
    const real = local.forkVolumes;
    local.forkVolumes = async () => { throw new ProvisionError('volume limit', 403, 'quota_exceeded'); };
    try {
      const r = await call('POST', `/v1/sessions/${s.id}/fork`);
      expect([r.status, r.body.code]).toEqual([403, 'quota_exceeded']);
    } finally { local.forkVolumes = real; }
    const rows = await pg`SELECT id, status, deleted_at FROM agent_sessions WHERE forked_from->>'session_id' = ${s.id}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('deleted');
    expect((await pg`SELECT count(*)::int AS n FROM agent_session_events WHERE session_id = ${rows[0].id}`)[0].n).toBe(0);
    expect(await bashOut(s.id, 'echo two')).toBe('done: two');
    expect((await call('POST', `/v1/sessions/${s.id}/fork`)).status).toBe(201);
    for (const f of await pg`SELECT id FROM agent_sessions WHERE deleted_at IS NULL AND forked_from->>'session_id' = ${s.id}`) await call('DELETE', `/v1/sessions/${f.id}`);
    await call('DELETE', `/v1/sessions/${s.id}`);
  }, 60_000);

  dbTest('stopped sessions do not count toward the limit', async () => {
    const mk = (status: string) => pg`INSERT INTO agent_sessions (id, org_id, agent_id, agent_version, status, worker_token_hash, worker_token_enc)
      SELECT 'ses_cap_' || ${status} || i, ${orgId}, ${agentId}, 1, ${status}, 'cap-' || ${status} || i, '{"n":"","c":""}'::jsonb FROM generate_series(1, 200) i`;
    try {
      await mk('stopped');
      const ok = await call('POST', '/v1/sessions', { agent: agentId, model: { provider: 'platinum-test', id: 'scripted' } });
      expect(ok.status).toBe(201);
      await streamUntil(ok.body.id, 0, () => true, 3000).catch(() => {});
      await call('DELETE', `/v1/sessions/${ok.body.id}`);
      await mk('provisioning');
      const full = await call('POST', '/v1/sessions', { agent: agentId });
      expect([full.status, full.body.code]).toEqual([409, 'session_limit']);
    } finally { await pg`DELETE FROM agent_sessions WHERE id LIKE 'ses_cap_%'`; }
  }, 60_000);
});

describe('through the TypeScript SDK', () => {
  dbTest('run() answers approvals and custom tools on a real worker, and a second run goes on with the same files', async () => {
    // By a name tsc does not follow: the SDK is typed by its own tsconfig, not this one.
    const sdk: string = '../../../../packages/sdk-ts/src/index';
    const { Platinum } = await import(sdk);
    const pt = new Platinum({ token: 'unused', apiUrl: base });
    const agent = await pt.agents.create({
      name: 'sdk', model: { provider: 'platinum-test', id: 'scripted' },
      tools: [
        { type: 'agent_toolset', configs: [{ name: 'bash', permission_policy: 'always_ask' }] },
        { type: 'custom', name: 'price', description: 'A price', input_schema: { type: 'object' }, permission_policy: 'always_ask' },
      ],
    });
    const session = await pt.sessions.create({ agent: agent.id });
    const asked: string[] = [];
    let ran = 0;
    let streamed = '';
    const first = await session.run('/tool price {"sku":"a"}', {
      approve: (c: any) => { asked.push(c.name); return true; },
      tools: { price: ({ sku }: any) => { ran++; return `3 EUR for ${sku}`; } },
      onText: (t: string) => { streamed += t; },
    });
    expect(first).toMatchObject({ text: 'done: 3 EUR for a', stop_reason: { type: 'end_turn' }, pending: [] });
    expect({ asked, ran, streamed }).toEqual({ asked: ['price'], ran: 1, streamed: 'done: 3 EUR for a' });

    const waiting = await session.run('/bash echo hi > note.txt');
    expect(waiting.pending.map((c: any) => c.name)).toEqual(['bash']);
    await session.confirm(waiting.pending[0]!, true);
    for await (const e of session.events({ after: waiting.last_event_seq })) if (e.type === 'session.status_idle') break;
    expect(new TextDecoder().decode(await session.files.read('note.txt'))).toBe('hi\n');

    const denied = await session.run('/bash rm note.txt', { approve: () => 'keep it' });
    expect(denied.text).toBe('done: keep it');
    expect((await session.files.list()).map((f: any) => f.name)).toContain('note.txt');
    await session.delete();
  });
});
