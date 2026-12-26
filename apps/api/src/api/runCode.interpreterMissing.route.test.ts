// run-code on a template without the interpreter (pt-base has no node) answered exit 127 and no `error`
// whenever the sandbox had env vars: env(1) runs first and prints "env: 'node': No such file or directory",
// and the detection required an empty stderr. Found by the docs E2E on Dev (2026-11-27). Real handler over
// a stubbed DB and a stubbed execInvm, as exec-outputTooLarge.test.ts does.
import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

let enqueued = 0;
let execCalls = 0;
let execReplies: any[] = [];
const execCmds: string[][] = [];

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
  execInvm: async (_id: string, cmd: string[]) => { execCalls++; execCmds.push(cmd); return execReplies.shift(); },
}));
const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async () => { enqueued++; return 'cmd_stub'; },
}));
const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({
  ...actualHelpers,
  waitForCommand: async () => ({ result: { ok: true }, errorMessage: null }),
}));

const { sandboxesRoute } = await import('./sandboxes');
const { apiOnError } = await import('../apiOnError');

const ORG = 'org_interp';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError(apiOnError);
app.route('/', sandboxesRoute);

const SBX = {
  id: 'sbx_interp', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', state: 'running', deletedAt: null,
  internalIp: '10.0.0.2', vsockCid: 4242, envVars: { LOG_LEVEL: 'info' }, metadata: {}, language: 'python',
};
beforeEach(() => { enqueued = 0; execCalls = 0; execCmds.length = 0; });
const runCode = (body: unknown) => {
  selectQueue = Array.from({ length: 8 }, () => [SBX]);
  return app.request('/sbx_interp/run-code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
};

test("a sandbox with env vars and no node: interpreter_not_found, not a bare 127", async () => {
  execReplies = [
    { ok: false, exit_code: 127, stdout: '', stderr: "env: 'node': No such file or directory\n" },
    { ok: false, exit_code: 1, stdout: '', stderr: '' },          // the `command -v node` probe
  ];
  const res = await runCode({ code: '1', lang: 'node' });
  const body: any = await res.json();
  expect(res.status).toBe(200);
  expect(body.code).toBe('interpreter_not_found');
  expect(body.error).toBe("node is not installed in this sandbox's template");
  expect(body.exit_code).toBe(127);
  expect(execCmds[0]).toContain('env');
  expect(execCmds[1]).toEqual(['sh', '-c', 'command -v node']);
});

test('a script that exits 127 with its own output is left alone, with no probe', async () => {
  execReplies = [{ ok: false, exit_code: 127, stdout: '', stderr: 'sh: 1: foo: not found\n' }];
  const res = await runCode({ code: 'foo', lang: 'bash' });
  const body: any = await res.json();
  expect(body.code).toBeUndefined();
  expect(body.stderr).toBe('sh: 1: foo: not found\n');
  expect(execCalls).toBe(1);
});
