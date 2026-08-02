// execService.runCode — argv/env composition.
//
// argv and per-call env are first-class vendor params, but the native
// /run-code body has no fields for them, so runCode composes the interpreter
// invocation itself and sends it through /exec. This drives the REAL runCode
// with the in-process dispatcher stubbed (no DB, no vsock) and asserts the
// exact argv vector it sends, per language.
//
// mock.module is process-global in bun; CI runs this file on its own, so the
// module stubs here never leak into a sibling suite.

import { describe, it, expect, mock } from 'bun:test';
import { CompatError } from './sandboxService';

// Keep the REAL CompatError (callers do `instanceof`); stub only the DB lookup.
mock.module('./sandboxService', () => ({
  CompatError,
  resolveFullId: async (_auth: any, id: string) => (id.startsWith('sbx_') ? id : `sbx_${id}`),
}));

type Call = { method: string; path: string; body: any };
const calls: Call[] = [];
let sandboxRow: any = { id: 'sbx_1', language: null };
let execResult: any = { stdout: 'o', stderr: 'e', exit_code: 0 };
let failWith: { status: number; body: any } | null = null;
let execEnvelope: any = null;
mock.module('./dispatch', () => ({
  internalRequest: async (_auth: any, method: string, path: string, body?: any) => {
    calls.push({ method, path, body });
    if (method === 'GET') return { status: 200, body: sandboxRow };
    if (failWith) return failWith;
    if (path.endsWith('/exec')) return { status: 200, body: execEnvelope ?? { result: execResult } };
    return { status: 200, body: execResult };
  },
}));

const { runCode } = await import('./execService');
const auth: any = { role: 'org', orgId: 'org_test' };

function reset() {
  calls.length = 0;
  sandboxRow = { id: 'sbx_1', language: null };
  execResult = { stdout: 'o', stderr: 'e', exit_code: 0 };
  failWith = null;
  execEnvelope = null;
}

describe('runCode argv/env', () => {
  it('uses the native /run-code primitive when neither argv nor env is given', async () => {
    reset();
    const r = await runCode(auth, '1', 'print(1)', { lang: 'python', timeoutMs: 5000 });
    expect(calls.length).toBe(1);
    expect(calls[0].path).toBe('/sbx_1/run-code');
    expect(calls[0].body).toEqual({ code: 'print(1)', lang: 'python', timeout_ms: 5000 });
    expect(r).toMatchObject({ stdout: 'o', stderr: 'e', exitCode: 0 });
  });

  it('sends python argv after the -c payload', async () => {
    reset();
    await runCode(auth, '1', 'import sys; print(sys.argv)', { lang: 'python', argv: ['a', 'b'] });
    expect(calls.length).toBe(1);
    expect(calls[0].path).toBe('/sbx_1/exec');
    expect(calls[0].body.cmd).toEqual(['python3', '-c', 'import sys; print(sys.argv)', 'a', 'b']);
    expect(calls[0].body.timeout_ms).toBe(30_000);
  });

  it('sends node argv after the -e payload', async () => {
    reset();
    await runCode(auth, '1', 'console.log(1)', { lang: 'node', argv: ['x'] });
    expect(calls[0].body.cmd).toEqual(['node', '-e', 'console.log(1)', 'x']);
  });

  it('inserts a $0 placeholder so bash argv lands on $1', async () => {
    reset();
    await runCode(auth, '1', 'echo "$1"', { lang: 'bash', argv: ['first'] });
    expect(calls[0].body.cmd).toEqual(['bash', '-c', 'echo "$1"', 'bash', 'first']);
  });

  it('prefixes env with the end-of-options sentinel', async () => {
    reset();
    await runCode(auth, '1', 'code', { lang: 'python', env: { K: 'v', N: '-x' } });
    expect(calls[0].path).toBe('/sbx_1/exec');
    expect(calls[0].body.cmd).toEqual(['env', '--', 'K=v', 'N=-x', 'python3', '-c', 'code']);
  });

  it('orders env, interpreter, $0 and argv correctly when both are given', async () => {
    reset();
    await runCode(auth, '1', 'echo "$1"', { lang: 'bash', argv: ['a'], env: { K: 'v' } });
    expect(calls[0].body.cmd).toEqual(['env', '--', 'K=v', 'bash', '-c', 'echo "$1"', 'bash', 'a']);
  });

  it('treats an empty envs array as "no env" rather than an error', async () => {
    reset();
    await runCode(auth, '1', 'code', { env: [] as any });
    expect(calls.length).toBe(1);
    expect(calls[0].path).toBe('/sbx_1/run-code');   // no argv, no env → native path
  });

  it('rejects a populated non-object env', async () => {
    reset();
    await expect(runCode(auth, '1', 'code', { env: ['A=1'] as any })).rejects.toThrow(/env must be an object/);
    expect(calls.length).toBe(0);
  });

  it("falls back to the sandbox's configured language when none is given", async () => {
    reset();
    sandboxRow = { id: 'sbx_1', language: 'node' };
    await runCode(auth, '1', 'code', { argv: ['a'] });
    expect(calls[0].method).toBe('GET');
    expect(calls[0].path).toBe('/sbx_1');
    expect(calls[1].body.cmd).toEqual(['node', '-e', 'code', 'a']);
  });

  it('falls back to python when the row has no language', async () => {
    reset();
    await runCode(auth, '1', 'code', { argv: ['a'] });
    expect(calls[1].body.cmd).toEqual(['python3', '-c', 'code', 'a']);
  });

  // The catch-all `:` arm of the interpreter ternary is bash. Without the same
  // enum gate the native handler applies, an unrecognized language would run its
  // payload under bash — a wrong-interpreter run reported as a plain non-zero
  // exit. `javascript` is NOT one of those: it is the client's own spelling of
  // node, and gating it unmapped turned an ordinary codeRun() into a 400.
  for (const bad of ['python3', 'Python', 'js']) {
    it(`rejects the unrecognized language ${bad} instead of falling through to bash`, async () => {
      reset();
      await expect(runCode(auth, '1', 'code', { lang: bad, argv: ['a'] })).rejects.toThrow(/unsupported language/);
      // …and on the native path too, where it used to reach a zod 500.
      await expect(runCode(auth, '1', 'code', { lang: bad })).rejects.toThrow(/unsupported language/);
      expect(calls.length).toBe(0);
    });
  }

  it('maps the client spelling `javascript` onto node on the argv path', async () => {
    reset();
    await runCode(auth, '1', 'console.log(1)', { lang: 'javascript', argv: ['a'] });
    expect(calls[calls.length - 1].body.cmd).toEqual(['node', '-e', 'console.log(1)', 'a']);
  });

  it('sends the native spelling, not `javascript`, on the plain run-code path', async () => {
    reset();
    await runCode(auth, '1', 'console.log(1)', { lang: 'javascript' });
    // Native's zod enum has never heard of `javascript`; forwarding it verbatim
    // was a rejection for a language the client offers by name.
    expect(calls[calls.length - 1].body.lang).toBe('node');
  });

  it('refuses typescript with a reason rather than running it as JavaScript', async () => {
    reset();
    // node cannot execute TS; running it anyway fails on the first type
    // annotation with a syntax error blamed on the caller's source.
    await expect(runCode(auth, '1', 'const x: number = 1', { lang: 'typescript' }))
      .rejects.toThrow(/no runtime in this sandbox/);
    expect(calls.length).toBe(0);
  });

  it('rejects empty or oversized code on the argv path, same as the native route', async () => {
    reset();
    await expect(runCode(auth, '1', '', { argv: ['a'] })).rejects.toThrow(/code is required/);
    await expect(runCode(auth, '1', 'x'.repeat(1024 * 1024 + 1), { argv: ['a'] })).rejects.toThrow(/code too large/);
    expect(calls.length).toBe(0);
  });

  it('rejects a non-array argv rather than spreading it', async () => {
    reset();
    await expect(runCode(auth, '1', 'code', { argv: 'abc' as any })).rejects.toThrow(/argv must be an array/);
    expect(calls.length).toBe(0);
  });

  it('rejects an env key env(1) would misparse', async () => {
    reset();
    await expect(runCode(auth, '1', 'code', { env: { 'A B': '1' } })).rejects.toThrow(/invalid env var key/);
  });

  it('rejects a non-string env value', async () => {
    reset();
    await expect(runCode(auth, '1', 'code', { env: { A: 8080 as any } })).rejects.toThrow(/expected a string/);
  });

  it('surfaces an exec error body as a CompatError', async () => {
    reset();
    failWith = { status: 409, body: { error: 'sandbox not running', code: 'sandbox_not_running' } };
    await expect(runCode(auth, '1', 'code', { lang: 'python', argv: ['a'] })).rejects.toBeInstanceOf(CompatError);
  });

  // /exec's queued fallback answers { result: null, error } on failure. Reading
  // only `result` lost the message AND reported exit 0 — a hard failure that
  // read as a clean success.
  it('reads the error off the envelope when the queued path returns a null result', async () => {
    reset();
    execEnvelope = { result: null, error: 'exec failed on the host agent' };
    const r = await runCode(auth, '1', 'code', { lang: 'python', argv: ['a'] });
    expect(r.error).toBe('exec failed on the host agent');
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe('');
  });

  it('keeps a genuine success at exit 0', async () => {
    reset();
    execEnvelope = { result: { ok: true, exit_code: 0, stdout: 'hi', stderr: '' } };
    const r = await runCode(auth, '1', 'code', { lang: 'python', argv: ['a'] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('hi');
    expect(r.error).toBeUndefined();
  });
});
