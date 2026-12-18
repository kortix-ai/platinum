// A scripted model endpoint for the agent-run tests: the Messages API (Claude
// Code, OpenCode, PI) and the Responses API (Codex), streaming, deterministic.
// It runs on Bun or Node, so a test can put it inside a sandbox too.
//
// The script: the first request of a conversation asks for one shell command;
// once its result is there, the reply is text that repeats every user message
// the model was sent, so a steer that reached the model is visible in it.

import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

export const TOOL_OUTPUT = 'tool-ran-42';
const commandFor = (seconds) => `echo tool-ran-$((40+2)); sleep ${seconds}`;

const SHELL = /^(bash|shell|shell_command|exec_command)$/i;
const textOf = (content) => (typeof content === 'string' ? [content]
  : (content ?? []).filter((p) => typeof p.text === 'string' && p.type !== 'tool_result').map((p) => p.text));
/** What the user said, wherever the agent put it: Claude Code wraps a message sent mid-turn in a notice. */
const said = (texts) => texts.flatMap((t) => t.match(/say: \w+/g) ?? []).join(' | ');

function shellArgs(tool, seconds) {
  const name = (tool.name ?? '').toLowerCase();
  const cmd = commandFor(seconds);
  if (name === 'exec_command') return { cmd, yield_time_ms: 20_000 };
  if (name === 'shell') return { command: ['sh', '-c', cmd] };
  return { command: cmd, description: 'run the scripted command' };
}

function sse(res, frames) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const [event, data] of frames) res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  res.end();
}

function messages(body, seconds) {
  const tool = (body.tools ?? []).find((t) => SHELL.test(t.name));
  const ran = body.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'tool_result'));
  const heard = said(body.messages.filter((m) => m.role !== 'assistant').flatMap((m) => textOf(m.content)));
  const call = tool && !ran;
  const block = call ? { type: 'tool_use', id: 'toolu_fake1', name: tool.name, input: {} } : { type: 'text', text: '' };
  const delta = call
    ? { type: 'input_json_delta', partial_json: JSON.stringify(shellArgs(tool, seconds)) }
    : { type: 'text_delta', text: tool ? `heard: ${heard}` : 'title' };
  return [
    ['message_start', { message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } }],
    ['content_block_start', { index: 0, content_block: block }],
    ['content_block_delta', { index: 0, delta }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }],
    ['message_stop', {}],
  ];
}

function responses(body, seconds) {
  const input = Array.isArray(body.input) ? body.input : [{ role: 'user', content: body.input }];
  const tool = (body.tools ?? []).find((t) => SHELL.test(t.name ?? ''));
  const ran = input.some((i) => i.type === 'function_call_output');
  const heard = said(input.filter((i) => i.role === 'user').flatMap((i) => textOf(i.content)));
  const item = tool && !ran
    ? { type: 'function_call', id: 'fc_fake1', call_id: 'call_fake1', name: tool.name, arguments: JSON.stringify(shellArgs(tool, seconds)), status: 'completed' }
    : { type: 'message', id: `msg_${Date.now()}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `heard: ${heard}`, annotations: [] }] };
  const response = { id: `resp_${Date.now()}`, object: 'response', model: body.model, status: 'in_progress', output: [] };
  return [
    ['response.created', { response }],
    ['response.output_item.added', { output_index: 0, item }],
    ['response.output_item.done', { output_index: 0, item }],
    ['response.completed', { response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 110 } } }],
  ];
}

/** Listens on 127.0.0.1. `keys` collects the credential each request carried. */
export async function startFakeModel({ port = 0, toolSeconds = 0, refuse = false, log = null } = {}) {
  const keys = new Set();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const key = req.headers['x-api-key'] ?? (req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (req.method === 'POST' && key) keys.add(String(key));
    let body = {};
    // Codex compresses its requests on a ChatGPT login.
    const raw = Buffer.concat(chunks);
    try { body = JSON.parse((req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw).toString() || '{}'); } catch { /* not JSON: answered below */ }
    log?.(req.method, req.url, body, req.headers);
    const path = (req.url ?? '').split('?')[0];
    // As the egress proxy answers a websocket to a host that carries a secret: use HTTPS.
    if (req.headers.upgrade === 'websocket') { res.writeHead(426); return res.end(); }
    if (refuse && req.method === 'POST') {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    }
    if (req.method === 'POST' && path.endsWith('/messages') && body.messages) return sse(res, messages(body, toolSeconds));
    if (req.method === 'POST' && path.endsWith('/responses') && body.input) return sse(res, responses(body, toolSeconds));
    if (req.method === 'POST' && path.endsWith('/count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"input_tokens":100}'); }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"not found"}}');
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, keys, close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const m = await startFakeModel({ port: Number(process.argv[2] ?? 0), toolSeconds: Number(process.argv[3] ?? 0), log: process.env.FAKE_LOG ? (method, url, body) => console.log(method, url, Object.keys(body).join(','), (body.tools ?? []).map((t) => t.name ?? t.type).join(',')) : null });
  console.log(m.url);
}
