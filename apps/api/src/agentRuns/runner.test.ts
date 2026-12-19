// The normalized events, from native events captured off the CLI versions image.ts pins
// (nativeEvents.fixture.json: one run of each against fakeModel.fixture.mjs).
import { describe, expect, test } from 'bun:test';
import { sandboxGuest } from './guest';
import native from './nativeEvents.fixture.json';
import { claudeEvents, codexEvents, opencodeEvents, piEvents } from './runner.mjs';

const seen = new Set<string>();
const roles = new Map<string, string>((native.opencode as any[]).flatMap((e) => {
  const id = e.properties?.part?.messageID;
  return id ? [[id, 'assistant'] as [string, string]] : [];
}));
const NORMALIZE: Record<string, (e: any) => any[]> = {
  'claude-code': claudeEvents,
  codex: (e) => codexEvents(e.method, e.params),
  opencode: (e) => opencodeEvents(e, seen, roles),
  pi: piEvents,
};

describe('a captured run reads the same from every agent', () => {
  for (const [agent, events] of Object.entries(native)) {
    test(agent, () => {
      const out = (events as any[]).flatMap(NORMALIZE[agent]!);
      const of = (type: string) => out.find((e) => e.type === type);
      const call = of('tool_call');
      expect(call.name).toMatch(/^(bash|shell)$/i);
      expect(call.input.command).toContain('echo tool-ran-');
      expect(of('tool_result')).toMatchObject({ id: call.id, is_error: false });
      expect(of('tool_result').output).toContain('tool-ran-42');
      expect(of('message')).toMatchObject({ role: 'assistant' });
      expect(of('message').text).toStartWith('heard: say: one');
      expect(of('usage').add ?? of('usage').set).toMatchObject({ cache_read_tokens: 0, cache_write_tokens: 0 });
    });
  }
});

test('OpenCode repeats a part on every change; each step is one event', () => {
  const again = (native.opencode as any[]).flatMap((e) => opencodeEvents(e, seen, roles));
  expect(again).toEqual([]);
});

test('a retry is a status, not an error; the last failure is an error', () => {
  expect(codexEvents('error', { willRetry: true, error: { message: 'overloaded' } })).toEqual([{ type: 'status', status: 'running', reason: 'model_retry', message: 'overloaded' }]);
  expect(codexEvents('error', { willRetry: false, error: { message: 'overloaded' } })).toEqual([{ type: 'error', message: 'overloaded' }]);
  expect(claudeEvents({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'no credit' })).toContainEqual({ type: 'error', message: 'no credit' });
});

test('a process handle the sandbox made up never becomes another route', async () => {
  const asked: string[] = [];
  const guest = sandboxGuest(async (method, path) => { asked.push(`${method} ${path}`); return { status: 200, bytes: new Uint8Array() }; });
  await guest.stdin('p_0a1b', 'x');
  expect(asked).toEqual(['POST /processes/p_0a1b/stdin']);
  for (const handle of ['../../sbx_other/stop?x=', '../../sbx_other', '..', '', 'a/b', '%2e%2e']) {
    await expect(guest.stdin(handle, 'x')).rejects.toThrow('invalid process handle');
    await expect(guest.kill(handle)).rejects.toThrow('invalid process handle');
  }
  expect(asked).toHaveLength(1);
});
