// Daytona toolbox process routes — output shape.
//
// Drives the REAL /toolbox/:id/process/{execute,code-run} handlers with auth +
// the neutral execService mocked (no DB, no vsock). Covers the combined
// stdout+stderr `result` (the vendor's ExecuteResponse has no stderr field, so
// stderr-only output would otherwise vanish), that `artifacts.stdout` stays
// stdout-only, and that argv/env on code-run are forwarded rather than refused.
//
// mock.module is process-global in bun; CI runs this file on its own, so the
// module stubs here never leak into a sibling suite.

import { describe, it, expect, mock } from 'bun:test';
import { CompatError } from '../core/sandboxService';   // real class — fail() does instanceof
// Captured before the mock below replaces the module. fileService imports
// { exec, shellq } from execService, so a stub that omits shellq makes that
// import fail to resolve at load time. Pass the real (pure) helper through.
import { shellq } from '../core/execService';

mock.module('../core/auth', () => ({
  authenticateCompat: async () => ({ role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' }),
  extractCompatToken: () => 'pt_live_test',
}));

type Result = { stdout: string; stderr: string; exitCode: number; error?: string; durationMs?: number };
let nextResult: Result = { stdout: '', stderr: '', exitCode: 0 };
let nextThrow: unknown = null;
const execCalls: any[] = [];
const runCodeCalls: any[] = [];
mock.module('../core/execService', () => ({
  exec: async (_auth: any, id: string, cmd: any, opts: any) => {
    execCalls.push({ id, cmd, opts });
    if (nextThrow) throw nextThrow;
    return nextResult;
  },
  runCode: async (_auth: any, id: string, code: string, opts: any) => {
    runCodeCalls.push({ id, code, opts });
    if (nextThrow) throw nextThrow;
    return nextResult;
  },
  shellq,
}));

const { daytonaToolboxRoute } = await import('./toolbox');

function post(path: string, body: unknown) {
  return daytonaToolboxRoute.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const execute = (body: unknown) => post('/sbx_1/process/execute', body);
const codeRun = (body: unknown) => post('/sbx_1/process/code-run', body);

describe('daytona toolbox process output', () => {
  // Each case runs through BOTH handlers: they must agree byte-for-byte.
  const cases: Array<{ name: string; r: Result; result: string }> = [
    { name: 'stdout only', r: { stdout: 'hello\n', stderr: '', exitCode: 0 }, result: 'hello\n' },
    { name: 'stderr only', r: { stdout: '', stderr: "ls: /nope: No such file\n", exitCode: 2 }, result: "ls: /nope: No such file\n" },
    { name: 'both, stdout already newline-terminated', r: { stdout: 'out\n', stderr: 'err\n', exitCode: 1 }, result: 'out\nerr\n' },
    { name: 'both, stdout not newline-terminated', r: { stdout: 'out', stderr: 'err', exitCode: 1 }, result: 'out\nerr' },
    { name: 'neither', r: { stdout: '', stderr: '', exitCode: 0 }, result: '' },
  ];

  for (const tc of cases) {
    it(`execute: ${tc.name}`, async () => {
      nextThrow = null;
      nextResult = tc.r;
      const res = await execute({ command: 'x' });
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.result).toBe(tc.result);
      expect(body.exitCode).toBe(tc.r.exitCode);
      // artifacts.stdout is stdout ONLY — never the combined stream.
      expect(body.artifacts.stdout).toBe(tc.r.stdout);
      expect(body.artifacts.charts).toEqual([]);
    });

    it(`code-run: ${tc.name}`, async () => {
      nextThrow = null;
      nextResult = tc.r;
      const res = await codeRun({ code: 'x' });
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.result).toBe(tc.result);
      expect(body.exitCode).toBe(tc.r.exitCode);
      expect(body.artifacts.stdout).toBe(tc.r.stdout);
      expect(body.artifacts.charts).toEqual([]);
    });
  }

  it('a failing command carries its message instead of an empty result', async () => {
    nextThrow = null;
    nextResult = { stdout: '', stderr: "ls: cannot access '/nonexistent': No such file or directory\n", exitCode: 2 };
    const body: any = await (await execute({ command: 'ls /nonexistent' })).json();
    expect(body.exitCode).toBe(2);
    expect(body.result).toContain('No such file or directory');
  });

  it('falls back to the transport error when the guest wrote nothing', async () => {
    // Interpreter missing: both streams empty, the only message is `error`.
    nextThrow = null;
    nextResult = { stdout: '', stderr: '', exitCode: 127, error: 'exec: "node": executable file not found in $PATH' };
    const body: any = await (await codeRun({ code: 'x', language: 'node' })).json();
    expect(body.exitCode).toBe(127);
    expect(body.result).toContain('executable file not found');
    // artifacts.stdout is still stdout — the error text does not leak into it.
    expect(body.artifacts.stdout).toBe('');
  });

  it('prefers real stderr over the transport error', async () => {
    nextThrow = null;
    nextResult = { stdout: '', stderr: 'boom\n', exitCode: 1, error: 'timeout' };
    const body: any = await (await execute({ command: 'x' })).json();
    expect(body.result).toBe('boom\n');
  });
});

describe('daytona toolbox code-run argv/env', () => {
  it('forwards argv and envs instead of rejecting them', async () => {
    nextThrow = null;
    nextResult = { stdout: 'ok', stderr: '', exitCode: 0 };
    runCodeCalls.length = 0;
    const res = await codeRun({ code: 'print(1)', language: 'python', argv: ['a', 'b'], envs: { K: 'v' } });
    expect(res.status).toBe(200);   // was 501 unsupported_feature
    expect(runCodeCalls.length).toBe(1);
    expect(runCodeCalls[0].opts.argv).toEqual(['a', 'b']);
    expect(runCodeCalls[0].opts.env).toEqual({ K: 'v' });
    expect(runCodeCalls[0].opts.lang).toBe('python');
  });

  it('accepts `env` as well as `envs`', async () => {
    nextThrow = null;
    nextResult = { stdout: '', stderr: '', exitCode: 0 };
    runCodeCalls.length = 0;
    expect((await codeRun({ code: 'x', env: { A: '1' } })).status).toBe(200);
    expect(runCodeCalls[0].opts.env).toEqual({ A: '1' });
  });

  it('an empty spelling never shadows the populated one', async () => {
    nextThrow = null;
    runCodeCalls.length = 0;
    execCalls.length = 0;
    await codeRun({ code: 'x', envs: {}, env: { A: '1' } });
    await execute({ command: 'x', env: {}, envs: { B: '2' } });
    expect(runCodeCalls[0].opts.env).toEqual({ A: '1' });
    expect(execCalls[0].opts.env).toEqual({ B: '2' });
  });

  it('argv alone no longer 501s', async () => {
    nextThrow = null;
    nextResult = { stdout: '', stderr: '', exitCode: 0 };
    runCodeCalls.length = 0;
    expect((await codeRun({ code: 'x', argv: ['only'] })).status).toBe(200);
    expect(runCodeCalls[0].opts.argv).toEqual(['only']);
  });

  it('accepts `lang` as well as `language`', async () => {
    nextThrow = null;
    runCodeCalls.length = 0;
    await codeRun({ code: 'x', lang: 'bash' });
    expect(runCodeCalls[0].opts.lang).toBe('bash');
  });

  it('converts the vendor `timeout` (seconds) to ms', async () => {
    nextThrow = null;
    nextResult = { stdout: '', stderr: '', exitCode: 0 };
    runCodeCalls.length = 0;
    execCalls.length = 0;
    await codeRun({ code: 'x', timeout: 5 });
    await execute({ command: 'x', timeout: 5 });
    expect(runCodeCalls[0].opts.timeoutMs).toBe(5000);
    expect(execCalls[0].opts.timeoutMs).toBe(5000);
  });

  it('execute without a command is a 400 and runs nothing', async () => {
    // giga toolbox.process.execute_requires_command: {cwd} alone and {command: ""}
    // both answered 200 after running `sh -c ''` in the guest.
    nextThrow = null;
    execCalls.length = 0;
    for (const body of [{ cwd: '/tmp' }, { command: '' }, { command: '   ' }, { command: 42 }]) {
      const res = await execute(body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).code).toBe('invalid_request');
    }
    expect(execCalls).toHaveLength(0);
  });

  it('surfaces a service-level rejection with its own status, not a 500', async () => {
    nextThrow = new CompatError(400, 'argv must be an array of strings', 'invalid_request');
    const res = await codeRun({ code: 'x', argv: 'nope' });
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.code).toBe('invalid_request');
    nextThrow = null;
  });
});
