// `pt sandbox start|stop|pause|resume` wait for the box to settle, like create.
// Prod 2026-11-03: `pt sandbox start` printed "started" with the box still
// `starting` (the API answers at once without ?wait_for_state=), and the next
// `pt sandbox exec` got 409 sandbox_not_running. Requests go to a local stub.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { LIFECYCLE_SERVER_WAIT_MAX_MS, lifecycleWaitQuery } from '../src/commands/sandbox';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000000';

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let calls: Array<{ method: string; path: string; query: Record<string, string> }> = [];
// What the box does on the stub: settled after a waited lifecycle call, still on
// its way after an unwaited one, and settled after `getsUntilSettled` GETs.
let state = 'stopped';
let getsUntilSettled = 0;
let pending: string | null = null;
let serverWaitTimesOut = false;

const settleOf: Record<string, string> = { start: 'running', resume: 'running', stop: 'stopped', pause: 'stopped' };
const onTheWay: Record<string, string> = { start: 'starting', resume: 'starting', stop: 'stopping', pause: 'stopping' };

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const query = Object.fromEntries(url.searchParams);
      calls.push({ method: req.method, path: url.pathname, query });
      const m = url.pathname.match(/^\/v1\/sandboxes\/([^/]+)\/(start|stop|pause|resume|archive|exec)$/);
      if (req.method === 'POST' && m?.[2] === 'exec') {
        if (state !== 'running') return Response.json({ error: 'sandbox not running', code: 'sandbox_not_running' }, { status: 409 });
        return Response.json({ exit_code: 0, stdout: '', stderr: '' });
      }
      if (req.method === 'POST' && m?.[2] === 'archive') return Response.json({ id: SBX, state: 'archiving' });
      if (req.method === 'POST' && m) {
        const verb = m[2];
        if (query.wait_for_state && !serverWaitTimesOut) {
          state = settleOf[verb];
          return Response.json({ id: SBX, state });
        }
        state = onTheWay[verb];
        pending = settleOf[verb];
        if (query.wait_for_state) return Response.json({ id: SBX, state, wait_timed_out: true }, { status: 202 });
        return Response.json({ id: SBX, state });
      }
      if (req.method === 'GET' && url.pathname === `/v1/sandboxes/${SBX}`) {
        if (pending && getsUntilSettled-- <= 0) { state = pending; pending = null; }
        return Response.json({ id: SBX, state });
      }
      return Response.json({ error: 'no route', path: url.pathname }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));

beforeEach(() => { calls = []; state = 'stopped'; pending = null; getsUntilSettled = 0; serverWaitTimesOut = false; });

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'json' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

const lifecycleCall = () => calls.find((c) => c.method === 'POST' && /\/(start|stop|pause|resume|archive)$/.test(c.path))!;

describe('pt sandbox start|stop|pause|resume wait for the box', () => {
  test('start waits for running, so the next exec runs instead of 409', async () => {
    const r = await pt(['sandbox', 'start', SBX]);
    expect(r.code).toBe(0);
    expect(lifecycleCall().query).toEqual({ wait_for_state: 'running', wait_timeout_ms: '60000' });
    expect(state).toBe('running');
    const x = await pt(['sandbox', 'exec', SBX, 'true']);
    expect(x.err).not.toContain('sandbox_not_running');
    expect(x.code).toBe(0);
  });

  test('stop and pause wait for stopped; resume waits for running', async () => {
    for (const [verb, target, from] of [['stop', 'stopped', 'running'], ['pause', 'stopped', 'running'], ['resume', 'running', 'stopped']] as const) {
      calls = []; state = from;
      const r = await pt(['sandbox', verb, SBX]);
      expect(r.code).toBe(0);
      expect(lifecycleCall().query.wait_for_state).toBe(target);
      expect(state).toBe(target);
    }
  });

  test('a server wait that runs out (202) is finished by polling', async () => {
    serverWaitTimesOut = true; getsUntilSettled = 2;
    const r = await pt(['sandbox', 'start', SBX]);
    expect(r.code).toBe(0);
    expect(state).toBe('running');
    expect(calls.filter((c) => c.method === 'GET').length).toBe(3);
  });

  test('--no-wait returns at once and sends no wait', async () => {
    const r = await pt(['sandbox', 'start', SBX, '--no-wait']);
    expect(r.code).toBe(0);
    expect(lifecycleCall().query).toEqual({});
    expect(state).toBe('starting');
    expect(calls.filter((c) => c.method === 'GET').length).toBe(0);
  });

  test('archive stays a queued background job', async () => {
    state = 'stopped';
    const r = await pt(['sandbox', 'archive', SBX]);
    expect(r.code).toBe(0);
    expect(lifecycleCall().query).toEqual({});
  });

  test('the server wait is capped at the API limit; --timeout under it is passed through', () => {
    expect(lifecycleWaitQuery('start', {})).toEqual({ wait_for_state: 'running', wait_timeout_ms: LIFECYCLE_SERVER_WAIT_MAX_MS });
    expect(lifecycleWaitQuery('stop', { timeout: '10' })).toEqual({ wait_for_state: 'stopped', wait_timeout_ms: 10_000 });
    expect(lifecycleWaitQuery('pause', { timeout: '900' })).toEqual({ wait_for_state: 'stopped', wait_timeout_ms: 60_000 });
    expect(lifecycleWaitQuery('resume', { 'no-wait': true })).toBeUndefined();
  });
});
