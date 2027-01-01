#!/usr/bin/env node
// Stands in for `claude -p --input-format stream-json` where the real CLI is
// not installed: the same lines, in the same order, for the fake model's script.
import { createInterface } from 'node:readline';
const out = (o) => process.stdout.write(`${JSON.stringify({ session_id: 'stub-session', ...o })}\n`);
const heard = [];
let busy = false;
let ran = false;
const reply = () => {
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `heard: ${heard.join(' | ')}` }] } });
  out({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.001, usage: { input_tokens: 100, output_tokens: 10 } });
  busy = false;
};
out({ type: 'system', subtype: 'init' });
createInterface({ input: process.stdin }).on('line', (line) => {
  const text = JSON.parse(line).message.content;
  heard.push(text);
  out({ type: 'user', isReplay: true, message: { role: 'user', content: text } });
  if (busy) return;
  busy = true;
  if (ran) return reply();
  ran = true;
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo tool-ran-42' } }] } });
  setTimeout(() => {
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'tool-ran-42', is_error: false }] } });
    reply();
  }, Number(process.env.STUB_TOOL_MS ?? 1500));
});
