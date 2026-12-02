// The terminal's Clear runs in the sandbox under tmux: Ctrl+L to the pane first (the
// shell redraws its prompt, keeping a half-typed line), then the pane history is
// dropped. tmux files the cleared screen into history, so the reverse order leaves
// the old output in scrollback.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { clearPane } from '../components/tabs/lib';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function captureExec(): { calls: { url: string; cmd: string }[] } {
  const seen = { calls: [] as { url: string; cmd: string }[] };
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.calls.push({ url: String(url), cmd: JSON.parse(String(init?.body)).cmd });
    return new Response(JSON.stringify({ ok: true, stdout: '', exit_code: 0 }), { status: 200 });
  }) as typeof fetch;
  return seen;
}

test('clearPane redraws the pane, then drops its history, in one exec', async () => {
  const seen = captureExec();
  await clearPane('sbx_1', 'main', undefined);
  assert.equal(seen.calls.length, 1);
  assert.equal(seen.calls[0].url, '/v1/sandboxes/sbx_1/exec');
  const cmd = seen.calls[0].cmd;
  const redraw = cmd.indexOf('tmux send-keys -t main C-l');
  const drop = cmd.indexOf('tmux clear-history -t main');
  assert.ok(redraw >= 0, `no redraw in ${cmd}`);
  assert.ok(drop > redraw, `history dropped before the redraw: ${cmd}`);
});

test('clearPane strips shell metacharacters from the session name', async () => {
  const seen = captureExec();
  await clearPane('sbx_1', 'a;rm -rf ~', undefined);
  assert.ok(seen.calls[0].cmd.includes('-t arm-rf '));
  assert.ok(!seen.calls[0].cmd.includes(';rm'));
});
