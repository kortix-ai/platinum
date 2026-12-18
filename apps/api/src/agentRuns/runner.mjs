// The agent runner: one process inside the sandbox per agent run.
//
//   node runner.mjs <run dir>
//
// It starts one coding agent in its headless mode, feeds it the prompt and
// every later message, and writes what happens to the run's directory:
//
//   spec.json     what to run; written by the control plane, deleted once read
//   events.jsonl  the normalized events, one JSON object per line
//   state.json    the run's current state, replaced whole on every change
//
// Commands arrive on stdin, one JSON object per line:
//   {"type":"message","id":"msg_…","text":"…"}   {"type":"cancel"}
//
// The log lives on the sandbox's disk, so a reader that is slow, late or
// reconnecting misses nothing, and the control plane stores none of it.
//
// The control plane sends this file with each run (agentRuns/service.ts), so it
// has no dependencies and runs on any Node >= 20. Each agent's protocol was read
// from the version image.ts pins: `claude --help` and its stream-json output,
// `codex app-server generate-json-schema`, OpenCode's /doc, PI's docs/rpc.md.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** A longer text is cut, and a longer raw event left out, so one line is always readable in one read. */
const TEXT_MAX = 64 * 1024;
const RAW_MAX = 64 * 1024;
const STOP_GRACE_MS = 5_000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));
/** The text of a content value: a string, or blocks of which the text ones count. */
const contentText = (c) => (typeof c === 'string' ? c
  : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : b?.type ? `[${b.type}]` : '')).join('\n') : str(c));

/** The agent is waiting to ask its model again: not an error yet, and not silence either. */
const retrying = (why) => [{ type: 'status', status: 'running', reason: 'model_retry', message: str(why) }];

// ── normalization ───────────────────────────────────────────────────────────
// One pure function per agent: a native event in, normalized events out.
// `usage` events carry what to `add` to the run's totals, or the totals as `set`.

export function claudeEvents(e) {
  if (e.type === 'assistant') {
    return (e.message?.content ?? []).flatMap((b) => {
      if (b.type === 'text' && b.text) return [{ type: 'message', role: 'assistant', text: b.text }];
      if (b.type === 'thinking' && b.thinking) return [{ type: 'message', role: 'assistant', thinking: true, text: b.thinking }];
      if (b.type === 'tool_use') return [{ type: 'tool_call', id: b.id, name: b.name, input: b.input ?? {} }];
      return [];
    });
  }
  if (e.type === 'user' && !e.isReplay && Array.isArray(e.message?.content)) {
    return e.message.content.filter((b) => b.type === 'tool_result')
      .map((b) => ({ type: 'tool_result', id: b.tool_use_id, output: contentText(b.content), is_error: b.is_error === true }));
  }
  if (e.type === 'system' && e.subtype === 'api_retry') return retrying(`${e.error_status ?? ''} ${e.error ?? ''}`.trim());
  if (e.type === 'result') {
    const u = e.usage ?? {};
    const out = [{
      type: 'usage',
      add: { input_tokens: num(u.input_tokens), output_tokens: num(u.output_tokens), cache_read_tokens: num(u.cache_read_input_tokens), cache_write_tokens: num(u.cache_creation_input_tokens) },
      // The session's total so far, unlike `usage`, which is this turn's.
      ...(typeof e.total_cost_usd === 'number' ? { set: { cost_usd: e.total_cost_usd } } : {}),
    }];
    if (e.is_error) out.push({ type: 'error', message: str(e.result) || (e.errors ?? []).map(str).join('; ') || `the turn ended with ${e.subtype}` });
    return out;
  }
  return [];
}

export function codexEvents(method, p) {
  const item = p.item ?? {};
  const tool = (name, input) => [{ type: 'tool_call', id: item.id, name, input }];
  const result = (output, isError) => [{ type: 'tool_result', id: item.id, output, is_error: isError }];
  const failed = item.status === 'failed' || item.status === 'declined';
  if (method === 'item/started') {
    if (item.type === 'commandExecution') return tool('shell', { command: item.command, cwd: item.cwd });
    if (item.type === 'fileChange') return tool('file_change', { changes: item.changes });
    if (item.type === 'mcpToolCall') return tool(`${item.server}.${item.tool}`, item.arguments ?? {});
    if (item.type === 'webSearch') return tool('web_search', { query: item.query });
    return [];
  }
  if (method === 'item/completed') {
    if (item.type === 'agentMessage' && item.text) return [{ type: 'message', role: 'assistant', text: item.text }];
    if (item.type === 'reasoning') {
      const text = [...(item.summary ?? []), ...(item.content ?? [])].map(str).join('\n');
      return text ? [{ type: 'message', role: 'assistant', thinking: true, text }] : [];
    }
    if (item.type === 'commandExecution') return result(item.aggregatedOutput ?? '', failed || num(item.exitCode) !== 0);
    if (item.type === 'fileChange') return result(item.status ?? '', failed);
    if (item.type === 'mcpToolCall') return result(item.error ? str(item.error.message ?? item.error) : contentText(item.result?.content), failed || !!item.error);
    if (item.type === 'webSearch') return result(str(item.results), false);
    return [];
  }
  if (method === 'thread/tokenUsage/updated') {
    const t = p.tokenUsage?.total ?? {};
    const cached = num(t.cachedInputTokens);
    // Codex counts cached input inside inputTokens; the other agents do not.
    return [{ type: 'usage', set: { input_tokens: Math.max(0, num(t.inputTokens) - cached), output_tokens: num(t.outputTokens), cache_read_tokens: cached, cache_write_tokens: num(t.cacheWriteInputTokens) } }];
  }
  if (method === 'error') return p.willRetry ? retrying(p.error?.message) : [{ type: 'error', message: str(p.error?.message) }];
  return [];
}

export function piEvents(e) {
  if (e.type === 'message_end' && e.message?.role === 'assistant') {
    const m = e.message;
    const u = m.usage ?? {};
    const out = (m.content ?? []).flatMap((b) => {
      if (b.type === 'text' && b.text) return [{ type: 'message', role: 'assistant', text: b.text }];
      if (b.type === 'thinking' && b.thinking) return [{ type: 'message', role: 'assistant', thinking: true, text: b.thinking }];
      return [];
    });
    out.push({ type: 'usage', add: { input_tokens: num(u.input), output_tokens: num(u.output), cache_read_tokens: num(u.cacheRead), cache_write_tokens: num(u.cacheWrite), cost_usd: num(u.cost?.total) } });
    return out;
  }
  if (e.type === 'auto_retry_start') return retrying(e.errorMessage);
  if (e.type === 'tool_execution_start') return [{ type: 'tool_call', id: e.toolCallId, name: e.toolName, input: e.args ?? {} }];
  if (e.type === 'tool_execution_end') return [{ type: 'tool_result', id: e.toolCallId, output: contentText(e.result?.content), is_error: e.isError === true }];
  return [];
}

/** OpenCode updates a part many times; `seen` keeps each step to one event. `roles` maps message id to role. */
export function opencodeEvents(e, seen, roles) {
  const once = (key, ev) => (seen.has(key) ? [] : (seen.add(key), [ev]));
  if (e.type === 'session.error') {
    const err = e.properties?.error ?? {};
    return [{ type: 'error', message: str(err.data?.message ?? err.name ?? 'the session failed') }];
  }
  if (e.type === 'session.status' && e.properties?.status?.type === 'retry') return retrying(e.properties.status.message);
  if (e.type !== 'message.part.updated') return [];
  const part = e.properties?.part ?? {};
  if ((part.type === 'text' || part.type === 'reasoning') && part.time?.end && part.text && roles.get(part.messageID) === 'assistant') {
    return once(part.id, { type: 'message', role: 'assistant', ...(part.type === 'reasoning' ? { thinking: true } : {}), text: part.text });
  }
  if (part.type === 'tool') {
    const s = part.state ?? {};
    const call = s.status === 'pending' ? [] : once(`${part.id}:call`, { type: 'tool_call', id: part.callID, name: part.tool, input: s.input ?? {} });
    if (s.status === 'completed') return [...call, ...once(`${part.id}:result`, { type: 'tool_result', id: part.callID, output: str(s.output), is_error: false })];
    if (s.status === 'error') return [...call, ...once(`${part.id}:result`, { type: 'tool_result', id: part.callID, output: str(s.error), is_error: true })];
    return call;
  }
  if (part.type === 'step-finish') {
    const t = part.tokens ?? {};
    return once(part.id, { type: 'usage', add: { input_tokens: num(t.input), output_tokens: num(t.output) + num(t.reasoning), cache_read_tokens: num(t.cache?.read), cache_write_tokens: num(t.cache?.write), cost_usd: num(part.cost) } });
  }
  return [];
}

// ── drivers ─────────────────────────────────────────────────────────────────
// A driver starts its agent and returns send(text), for the prompt and every
// message after it. It reports through `run`: native(events, raw) for what the
// agent did, turnDone() when the agent has nothing left to do, fatal(message)
// when it cannot go on.

function lines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  // Split on LF only: U+2028 and U+2029 are legal inside JSON strings.
  stream.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
}
const jsonLines = (stream, onJson) => lines(stream, (l) => { let v; try { v = JSON.parse(l); } catch { return; } onJson(v); });
const write = (child, v) => { child.stdin.write(`${JSON.stringify(v)}\n`); };

function claude(run, spec) {
  const child = run.spawn('claude', [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--replay-user-messages', '--permission-mode', 'bypassPermissions',
    ...(spec.model ? ['--model', spec.model] : []),
    // Claude Code refuses bypassPermissions as root unless it is told it is in a sandbox.
  ], { IS_SANDBOX: '1' });
  // Every message is echoed once the agent takes it up. A turn that ends with
  // one still unread is followed by a turn for it.
  let unread = 0;
  jsonLines(child.stdout, (e) => {
    if (e.session_id) run.session(e.session_id);
    if (e.type === 'user' && e.isReplay) unread = Math.max(0, unread - 1);
    run.native(claudeEvents(e), e);
    // It asks ten times over several minutes even when the key itself is refused; that does not change by waiting.
    if (e.subtype === 'api_retry' && (e.error_status === 401 || e.error_status === 403) && e.attempt > 1) {
      return run.fatal(`the model provider refused the key (${e.error_status} ${e.error ?? ''})`);
    }
    if (e.type === 'result' && unread === 0) run.turnDone();
  });
  return (text) => { unread++; write(child, { type: 'user', message: { role: 'user', content: text } }); };
}

function pi(run, spec) {
  const child = run.spawn('pi', ['--mode', 'rpc', '--approve', ...(spec.model ? ['--model', spec.model] : [])]);
  let failure = null;
  jsonLines(child.stdout, (e) => {
    if (e.type === 'response') {
      if (e.command === 'get_state' && e.data?.sessionId) run.session(e.data.sessionId);
      if (e.command === 'prompt' && !e.success) { run.native([{ type: 'error', message: str(e.error) }], e); run.turnDone(); }
      return;
    }
    if (e.type === 'message_end' && e.message?.role === 'assistant') failure = e.message.stopReason === 'error' ? str(e.message.errorMessage) || 'the model request failed' : null;
    run.native(piEvents(e), e);
    if (e.type === 'agent_settled') {
      if (failure) run.native([{ type: 'error', message: failure }], e);
      failure = null;
      run.turnDone();
    }
  });
  write(child, { type: 'get_state' });
  return (text) => write(child, { type: 'prompt', message: text, streamingBehavior: 'steer' });
}

async function codex(run, spec) {
  const child = run.spawn('codex', ['app-server']);
  let seq = 0;
  let turn = null;
  let thread = null;
  const waiting = new Map();
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    write(child, { id, method, params });
  });
  jsonLines(child.stdout, (m) => {
    if (m.id !== undefined && !m.method) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w?.reject(new Error(str(m.error.message))); else w?.resolve(m.result);
      return;
    }
    // Approvals are off, so a request from the server is one this run cannot answer.
    if (m.id !== undefined) return write(child, { id: m.id, error: { code: -32601, message: `${m.method} is not supported in an agent run` } });
    const p = m.params ?? {};
    // A sub-agent is a thread of its own; the run follows the main one.
    if (!thread || p.threadId !== thread) return;
    if (m.method === 'turn/started') turn = p.turn?.id ?? turn;
    run.native(codexEvents(m.method, p), m);
    if (m.method === 'turn/completed') {
      turn = null;
      if (p.turn?.status === 'failed') run.failTurn(str(p.turn.error?.message) || 'the turn failed', m);
      run.turnDone();
    }
  });
  await call('initialize', { clientInfo: { name: 'platinum', title: 'Platinum agent run', version: '1' } });
  write(child, { method: 'initialized' });
  // The key is read from the environment rather than from a login on disk, so
  // the sandbox's placeholder is what goes out. Without one, Codex uses its own login.
  // A profile that has Codex on an API key sets CODEX_API_KEY. One that has it on a
  // ChatGPT login sets a CHATGPT_ variable instead, and any OPENAI_API_KEY beside it
  // is there for the other agents.
  const env = process.env;
  const keyEnv = env.CODEX_API_KEY ? 'CODEX_API_KEY'
    : env.OPENAI_API_KEY && !env.CHATGPT_PLAN_TOKEN && !env.CHATGPT_ACCESS_TOKEN ? 'OPENAI_API_KEY' : null;
  const key = keyEnv ? {
    modelProvider: 'platinum-openai',
    config: { model_providers: { 'platinum-openai': {
      name: 'OpenAI', base_url: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      env_key: keyEnv, wire_api: 'responses',
    } } },
  } : {};
  const started = await call('thread/start', {
    cwd: spec.cwd, approvalPolicy: 'never', sandbox: 'danger-full-access', ...(spec.model ? { model: spec.model } : {}), ...key,
  });
  thread = started.thread.id;
  run.session(thread);
  const input = (text) => [{ type: 'text', text }];
  return async (text) => {
    if (turn) {
      try { await call('turn/steer', { threadId: thread, expectedTurnId: turn, input: input(text) }); return; }
      catch { /* the turn ended first: the message starts the next one */ }
    }
    const r = await call('turn/start', { threadId: thread, input: input(text) });
    turn = r.turn?.id ?? turn;
  };
}

async function opencode(run, spec) {
  // Its server listens on loopback with a password of its own, so nothing else in the sandbox can drive the run.
  const password = randomBytes(24).toString('hex');
  const child = run.spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    OPENCODE_SERVER_PASSWORD: password, OPENCODE_PERMISSION: '{"*":"allow"}', OPENCODE_DISABLE_AUTOUPDATE: '1',
  });
  const base = await new Promise((resolve) => lines(child.stdout, (l) => {
    const m = /listening on (http:\/\/\S+)/.exec(l);
    if (m) resolve(m[1]);
  }));
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' };
  const url = (path) => `${base}${path}?directory=${encodeURIComponent(spec.cwd)}`;
  const call = async (path, body) => {
    const r = await fetch(url(path), { method: 'POST', headers, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`opencode answered ${r.status}: ${(await r.text()).slice(0, 500)}`);
    return r.status === 204 ? null : r.json();
  };
  const events = await fetch(url('/event'), { headers });
  const session = (await call('/session', {})).id;
  run.session(session);
  const seen = new Set();
  const roles = new Map();
  let unread = 0;
  const onEvent = (e) => {
    const p = e.properties ?? {};
    if ((p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID) !== session) return;
    if (e.type === 'message.updated' && p.info?.id && !roles.has(p.info.id)) {
      roles.set(p.info.id, p.info.role);
      if (p.info.role === 'user') unread = Math.max(0, unread - 1);
    }
    run.native(opencodeEvents(e, seen, roles), e);
    if (e.type === 'session.idle' && unread === 0) run.turnDone();
  };
  (async () => {
    let buf = '';
    const decoder = new TextDecoder();
    for await (const chunk of events.body) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const data = buf.slice(0, i).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');
        buf = buf.slice(i + 2);
        if (data) onEvent(JSON.parse(data));
      }
    }
  })().catch((e) => run.fatal(`lost the agent's event stream: ${e.message}`));
  const [providerID, ...rest] = (spec.model ?? '').split('/');
  const model = rest.length ? { model: { providerID, modelID: rest.join('/') } } : {};
  return async (text) => { unread++; await call(`/session/${session}/prompt_async`, { ...model, parts: [{ type: 'text', text }] }); };
}

const DRIVERS = { 'claude-code': claude, codex, opencode, pi };

// ── the run ─────────────────────────────────────────────────────────────────

/** Every process below `pid`, as `pid:start time`, so a reused pid is never mistaken for one of them. */
function descendants(pid) {
  const children = new Map();
  for (const p of readdirSync('/proc')) {
    if (!/^\d+$/.test(p)) continue;
    try {
      const f = readFileSync(`/proc/${p}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ');
      children.set(f[1], [...(children.get(f[1]) ?? []), { pid: Number(p), start: f[19] }]);
    } catch { /* it exited while we looked */ }
  }
  const walk = (id) => (children.get(String(id)) ?? []).flatMap((c) => [c, ...walk(c.pid)]);
  return walk(pid);
}
function killAll(procs) {
  for (const { pid, start } of procs) {
    try {
      if (readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[19] === start) process.kill(pid, 'SIGKILL');
    } catch { /* already gone */ }
  }
}

async function main(dir) {
  const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8'));
  rmSync(join(dir, 'spec.json'), { force: true });   // it holds the prompt; events.jsonl has it from here on
  process.env.HOME ||= homedir();
  // The guest agent's environment may name neither: some CLIs refuse to start without a home.
  process.env.PATH = `${process.env.PATH ?? ''}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;

  const now = () => new Date().toISOString();
  const state = {
    id: spec.id, agent: spec.agent, model: spec.model ?? null, cwd: spec.cwd, status: 'running',
    session_id: null, usage: null, error: null, created_at: spec.created_at, finished_at: null, last_seq: 0,
  };
  const save = () => {
    writeFileSync(join(dir, 'state.json.tmp'), JSON.stringify(state));
    renameSync(join(dir, 'state.json.tmp'), join(dir, 'state.json'));
  };
  const emit = (event, raw) => {
    const ev = { seq: ++state.last_seq, at: now(), ...event };
    for (const k of ['text', 'output', 'message']) {
      if (typeof ev[k] === 'string' && ev[k].length > TEXT_MAX) { ev[k] = ev[k].slice(0, TEXT_MAX); ev.truncated = true; }
    }
    if (ev.input && JSON.stringify(ev.input).length > RAW_MAX) { ev.input = {}; ev.truncated = true; }
    if (raw !== undefined) {
      if (JSON.stringify(raw).length <= RAW_MAX) ev.raw = raw; else ev.raw_truncated = true;
    }
    appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify(ev)}\n`);
  };

  let child = null;
  let stderr = '';
  let finished = false;
  let turnError = null;
  let idleTimer = null;

  const finish = async (status, reason) => {
    if (finished) return;
    finished = true;
    clearTimeout(idleTimer);
    // A cancelled run takes its commands with it: agents run them in process
    // groups of their own, so they are found by parentage, before the agent
    // exits. A completed run leaves what the agent started on purpose, such as
    // a dev server, running.
    const tree = status === 'cancelled' ? descendants(process.pid) : [];
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      const hard = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS);
      await gone;
      clearTimeout(hard);
    }
    killAll(tree);
    Object.assign(state, { status, finished_at: now(), error: status === 'failed' ? turnError : null });
    emit({ type: 'status', status, ...(reason ? { reason } : {}) });
    save();
    process.exit(0);
  };

  const run = {
    spawn(cmd, args, env = {}) {
      child = spawn(cmd, args, { cwd: spec.cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4096); });
      child.stdin.on('error', () => {});
      child.on('error', (e) => run.fatal(e.code === 'ENOENT' ? `${cmd} is not installed in this sandbox` : e.message));
      child.on('exit', (code, signal) => run.fatal(`${cmd} exited (${signal ?? code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
      return child;
    },
    session(id) { if (state.session_id !== id) { state.session_id = id; save(); } },
    native(events, raw) {
      events.forEach((ev, i) => {
        // A native event that became several is attached once.
        const r = i === 0 ? raw : undefined;
        if (ev.type === 'usage') {
          const u = state.usage ?? { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null };
          for (const [k, v] of Object.entries(ev.add ?? {})) u[k] = (u[k] ?? 0) + v;
          state.usage = { ...u, ...ev.set };
          return emit({ type: 'usage', ...state.usage }, r);
        }
        if (ev.type === 'error') turnError = ev.message;
        emit(ev, r);
      });
    },
    failTurn(message, raw) { if (turnError === null) run.native([{ type: 'error', message }], raw); },
    turnDone() {
      if (finished) return;
      if (!spec.idle_timeout_s) return void finish(turnError === null ? 'completed' : 'failed');
      state.status = 'idle';
      save();
      emit({ type: 'status', status: 'idle' });
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(turnError === null ? 'completed' : 'failed', 'idle_timeout'), spec.idle_timeout_s * 1000);
    },
    fatal(message) {
      if (finished) return;
      if (turnError === null) { turnError = message; emit({ type: 'error', message }); }
      void finish('failed');
    },
  };

  const busy = () => {
    clearTimeout(idleTimer);
    turnError = null;
    if (state.status === 'running') return;
    state.status = 'running';
    save();
    emit({ type: 'status', status: 'running' });
  };

  process.on('SIGTERM', () => finish('cancelled'));
  const fail = (e) => run.fatal(e?.message ?? String(e));
  let driver;
  // A message that arrives while the agent is still starting waits for it, in order.
  let queue = Promise.resolve();
  const deliver = (id, text) => {
    busy();
    emit({ type: 'message', role: 'user', ...(id ? { id } : {}), text });
    queue = queue.then(async () => (await driver)(text)).catch(fail);
  };

  save();
  emit({ type: 'status', status: 'running' });
  jsonLines(process.stdin, (c) => {
    if (c.type === 'cancel') return void finish('cancelled');
    if (c.type !== 'message') return;
    if (finished) return emit({ type: 'error', message: `message ${c.id} arrived after the run ended and was not delivered` });
    deliver(c.id, c.text);
  });
  mkdirSync(spec.cwd, { recursive: true });
  driver = Promise.resolve().then(() => DRIVERS[spec.agent](run, spec));
  deliver(null, spec.prompt);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2]);
