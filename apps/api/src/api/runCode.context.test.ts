// POST /:id/run-code with `context` (codeContext.ts): the route asks the
// context's interpreter through the client; when the client exits 75 (nothing
// listens) it starts the interpreter as a managed process and asks again.
//
// Drives the REAL handler over a stubbed DB and a stubbed guest: execInvm plays
// the client (and the reset / count scripts), procStart records the start.
import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { CLIENT_PY, KERNEL_PY, COUNT_CONTEXTS_SH, CODE_CONTEXT_RE } from '../codeContext';

type Exec = { cmd: string[] };
let execs: Exec[] = [];
let starts: any[] = [];
let running = new Set<string>();
let contexts = 0;
let reply: Record<string, unknown> = {};
let clientExit: number | null = null;

let selectQueue: any[][] = [];
const selectChain: any = {
  from() { return this; }, where() { return this; }, innerJoin() { return this; }, leftJoin() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
  then(resolve: any, reject: any) { return Promise.resolve(selectQueue.shift() ?? []).then(resolve, reject); },
};
mock.module('../db/client', () => ({
  db: {
    select: () => selectChain,
    execute: async () => [],
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));

const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  execInvm: async (_id: string, cmd: string[]) => {
    execs.push({ cmd });
    if (cmd[0] === 'sh' && cmd[2] === COUNT_CONTEXTS_SH) return { ok: true, exit_code: 0, stdout: `${contexts}\n`, stderr: '' };
    if (cmd[0] === 'sh') {                       // the reset script
      const name = /pt-code\/([a-z0-9_-]+)\.pid/.exec(cmd[2])?.[1];
      if (name) running.delete(name);
      return { ok: true, exit_code: 0, stdout: '', stderr: '' };
    }
    if (cmd[2] === CLIENT_PY) {
      const name = cmd[3];
      if (!running.has(name)) return { ok: false, exit_code: 75, stdout: '', stderr: '' };
      if (clientExit !== null) return { ok: false, exit_code: clientExit, stdout: '', stderr: '' };
      return { ok: true, exit_code: 0, stdout: JSON.stringify(reply), stderr: '' };
    }
    throw new Error(`unexpected exec ${cmd.join(' ').slice(0, 60)}`);
  },
  procStart: async (_id: string, opts: any) => {
    starts.push(opts);
    running.add(opts.cmd[opts.cmd.length - 1]);
    return { ok: true, handle: 'p_0123456789abcdef', pid: 77 };
  },
}));

const { sandboxesRoute } = await import('./sandboxes');
const { apiOnError } = await import('../apiOnError');

const ORG = 'org_ctx';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError(apiOnError);
app.route('/', sandboxesRoute);

const SBX = {
  id: 'sbx_ctx', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', state: 'running', deletedAt: null,
  internalIp: '10.0.0.3', vsockCid: 4243, envVars: { PROJECT: 'p1' }, metadata: {}, language: 'python',
};

beforeEach(() => {
  execs = []; starts = []; running = new Set(); contexts = 0; clientExit = null;
  reply = { stdout: '', stderr: '', results: [{ type: 'text/plain', data: '42' }], error: null, results_truncated: false };
});

const post = async (body: unknown) => {
  selectQueue = Array.from({ length: 12 }, () => [SBX]);
  const res = await app.request('/sbx_ctx/run-code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};

test('the first call starts the context interpreter with the sandbox env, the second reuses it', async () => {
  const a = await post({ code: 'x = 41', context: 'main' });
  expect(a.status, JSON.stringify(a.body)).toBe(200);
  expect(a.body.context).toBe('main');
  expect(a.body.context_started).toBe(true);
  expect(starts).toHaveLength(1);
  expect(starts[0].cmd).toEqual(['python3', '-c', KERNEL_PY, 'main']);
  expect(starts[0].env).toContain('MPLBACKEND=Agg');
  expect(starts[0].timeoutMs).toBe(0);
  // client (75) → count → start → client again, waiting for the socket
  expect(execs.map((e) => e.cmd[0] === 'sh' ? 'sh' : `client wait=${e.cmd[6]}`)).toEqual(['client wait=0', 'sh', 'client wait=8']);

  const b = await post({ code: 'x + 1', context: 'main' });
  expect(b.status).toBe(200);
  expect(b.body.context_started).toBe(false);
  expect(b.body.results).toEqual([{ type: 'text/plain', data: '42' }]);
  expect(b.body.exception).toBeNull();
  expect(b.body.exit_code).toBe(0);
  expect(b.body.lang).toBe('python');
  expect(starts).toHaveLength(1);
});

test('an exception is exit_code 1 with the structured exception', async () => {
  running.add('main');
  reply = { stdout: '', stderr: '', results: [], error: { name: 'NameError', value: "name 'y' is not defined", traceback: 'Traceback' } };
  const r = await post({ code: 'y', context: 'main' });
  expect(r.status).toBe(200);
  expect(r.body.exit_code).toBe(1);
  expect(r.body.exception).toEqual({ name: 'NameError', value: "name 'y' is not defined", traceback: 'Traceback' });
});

test('reset stops the interpreter first, so the cell runs in a fresh one', async () => {
  running.add('main');
  const r = await post({ code: 'x', context: 'main', reset: true });
  expect(r.status).toBe(200);
  expect(r.body.context_started).toBe(true);
  expect(execs[0].cmd[0]).toBe('sh');
  expect(execs[0].cmd[2]).toContain('/run/pt-code/main.pid');
});

test('an interpreter that dies mid-cell answers ContextLost', async () => {
  running.add('main');
  clientExit = 76;
  const r = await post({ code: 'import os; os._exit(1)', context: 'main' });
  expect(r.status).toBe(200);
  expect(r.body.exception.name).toBe('ContextLost');
});

test('refusals: not python, reset alone, a cell over 64 KiB, a ninth context', async () => {
  expect((await post({ code: 'echo hi', lang: 'bash', context: 'main' })).body.code).toBe('context_requires_python');
  expect((await post({ code: 'x', reset: true })).status).toBe(400);
  const big = await post({ code: 'x = 1\n'.repeat(20_000), context: 'main' });
  expect(big.status).toBe(413);
  expect(big.body.code).toBe('code_too_large');
  contexts = 8;
  const ninth = await post({ code: 'x', context: 'ninth' });
  expect(ninth.status).toBe(409);
  expect(ninth.body.code).toBe('too_many_contexts');
  expect(starts).toHaveLength(0);
  expect((await post({ code: 'x', context: 'Bad Name' })).status).toBe(400);
  expect(CODE_CONTEXT_RE.test('main')).toBe(true);
});

test('without a context, run-code is the one-shot interpreter it was', async () => {
  const r = await post({ code: 'print(1)', lang: 'python' });
  // The stub has no plain python3 -c path: the handler must not have taken the context path.
  expect(execs[0].cmd).not.toContain(CLIENT_PY);
  expect(r.body.context).toBeUndefined();
});
