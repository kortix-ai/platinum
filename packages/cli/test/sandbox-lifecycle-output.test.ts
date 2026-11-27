// What `pt sandbox create` and `pt sandbox stop|start` print must be what the
// sandbox is (docs verification on prod, 2026-11-16):
//  - the create answer carries no cpu, ram or template (only GET does), so the
//    table showed `-` for all three;
//  - stop printed `✓ stopped` while the sandbox was still `stopping`;
//  - start of an archived sandbox returned at ~66 s still `starting` despite
//    `--timeout 300`: the API holds a wait 60 s at most, and nothing polled on.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000001';

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let stopQueries: URLSearchParams[] = [];
let stopAnswer: { status: number; body: any } = { status: 200, body: { id: SBX, state: 'stopped' } };
let startQueries: URLSearchParams[] = [];
// What the next GETs say the sandbox is; the last one sticks (none: running).
let sbxStates: string[] = [];
const nextState = () => (sbxStates.length > 1 ? sbxStates.shift()! : sbxStates[0] ?? 'running');

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const p = u.pathname;
      // Prod's create answer: no cpu, ramMb or templateName.
      if (p === '/v1/sandboxes' && req.method === 'POST') return Response.json({ id: SBX, name: null, state: 'running' }, { status: 201 });
      if (p === `/v1/sandboxes/${SBX}` && req.method === 'GET') {
        return Response.json({ id: SBX, name: null, state: nextState(), cpu: 2, ramMb: 4096, templateName: 'pt-base', templateId: 'tpl_1' });
      }
      // The API's hold ran out (60 s at most) with the box still on its way.
      if (p === `/v1/sandboxes/${SBX}/start` && req.method === 'POST') {
        startQueries.push(u.searchParams);
        return Response.json({ id: SBX, state: 'starting', wait_timed_out: true }, { status: 202 });
      }
      if (p === `/v1/sandboxes/${SBX}/stop` && req.method === 'POST') {
        stopQueries.push(u.searchParams);
        return Response.json(stopAnswer.body, { status: stopAnswer.status });
      }
      if (p === '/v1/templates') return Response.json([{ id: 'tpl_1', name: 'pt-base', state: 'ready' }]);
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));

async function pt(args: string[]): Promise<string> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`pt exited ${code}\n--- stderr ---\n${err}\n--- stdout ---\n${out}`);
  return err + out;
}

describe('pt sandbox create output', () => {
  test('the table shows the size and template the sandbox got, not `-`', async () => {
    const out = await pt(['sandbox', 'create', '-t', 'pt-base']);
    expect(out).toContain('pt-base');
    expect(out).toContain('4096');
    expect(out).toMatch(/cpu\s+2\b|\b2\s+4096\b/);
  });
});

describe('pt sandbox stop', () => {
  test('waits for stopped server-side and says stopped only when it is', async () => {
    stopQueries = []; stopAnswer = { status: 200, body: { id: SBX, state: 'stopped' } };
    const out = await pt(['sandbox', 'stop', SBX]);
    expect(stopQueries[0].get('wait_for_state')).toBe('stopped');
    expect(out).toContain(`stopped ${SBX}`);
  });

  test('a wait that ran out says the state the sandbox is in, not `stopped`', async () => {
    stopQueries = []; stopAnswer = { status: 202, body: { id: SBX, state: 'stopping', code: 'wait_timed_out' } }; sbxStates = ['stopping'];
    const out = await pt(['sandbox', 'stop', SBX, '--timeout', '1']);
    expect(out).toContain('is stopping');
    expect(out).not.toContain(`✓ stopped ${SBX}`);
  });

  test('--no-wait asks for no wait and does not claim stopped', async () => {
    stopQueries = []; stopAnswer = { status: 200, body: { id: SBX, state: 'stopping' } };
    const out = await pt(['sandbox', 'stop', SBX, '--no-wait']);
    expect(stopQueries[0].get('wait_for_state')).toBeNull();
    expect(out).toContain('is stopping');
  });
});

describe('pt sandbox start', () => {
  test('waits past the server hold until running, within --timeout', async () => {
    startQueries = []; sbxStates = ['unarchiving', 'starting', 'running'];
    const out = await pt(['sandbox', 'start', SBX, '--timeout', '300']);
    expect(startQueries[0].get('wait_for_state')).toBe('running');
    expect(out).toContain(`✓ started ${SBX}`);
    expect(out).not.toContain('is starting');
  });
});
