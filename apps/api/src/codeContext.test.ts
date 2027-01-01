// The code-context interpreter and client (codeContext.ts), run for real with
// the local python3: the guest runs these exact strings through `python3 -c`.
// PT_CODE_DIR points both at a temp dir instead of the guest's /run/pt-code.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KERNEL_PY, CLIENT_PY, CLIENT_NO_KERNEL, CODE_CONTEXT_RE, clientArgv, parseCellReply, resetContextSh,
} from './codeContext';

const dir = mkdtempSync(join(tmpdir(), 'ptcode-'));
const env = { ...process.env, PT_CODE_DIR: dir };
const kernels: ReturnType<typeof Bun.spawn>[] = [];

function startKernel(name: string) {
  const p = Bun.spawn(['python3', '-c', KERNEL_PY, name], { env, stdout: 'ignore', stderr: 'pipe' });
  kernels.push(p);
  return p;
}
async function cell(name: string, code: string, opts: { timeoutMs?: number; waitS?: number } = {}) {
  const argv = clientArgv(name, code, opts.timeoutMs ?? 30_000, opts.waitS ?? 5);
  const p = Bun.spawn(argv, { env, stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(p.stdout).text();
  const exit = await p.exited;
  return { exit, out, reply: parseCellReply(out) };
}

beforeAll(() => { startKernel('main'); });
afterAll(() => {
  for (const k of kernels) { try { k.kill(9); } catch {} }
  rmSync(dir, { recursive: true, force: true });
});

describe('code context interpreter', () => {
  test('variables persist between cells, and the last expression comes back as text/plain', async () => {
    const a = await cell('main', 'x = 41');
    expect(a.exit).toBe(0);
    expect(a.reply?.results).toEqual([]);
    const b = await cell('main', "print('hi')\nx + 1");
    expect(b.reply?.stdout).toBe('hi\n');
    expect(b.reply?.results).toEqual([{ type: 'text/plain', data: '42' }]);
    expect(b.reply?.error).toBeNull();
  });

  test('rich objects answer text/html and image/png before text/plain', async () => {
    const r = await cell('main', [
      'class Rich:',
      "    def _repr_html_(self): return '<b>ok</b>'",
      "    def _repr_png_(self): return b'\\x89PNG fake'",
      'Rich()',
    ].join('\n'));
    const types = r.reply!.results.map((x) => x.type);
    expect(types).toEqual(['image/png', 'text/html', 'text/plain']);
    expect(Buffer.from(r.reply!.results[0].data, 'base64').toString('latin1')).toBe('\x89PNG fake');
    expect(r.reply!.results[1].data).toBe('<b>ok</b>');
  });

  test("an exception is structured, with only the cell's frames", async () => {
    const r = await cell('main', 'def f():\n    return 1/0\nf()');
    expect(r.reply?.error?.name).toBe('ZeroDivisionError');
    expect(r.reply?.error?.traceback).toContain('File "<cell>", line 2, in f');
    expect(r.reply?.error?.traceback).not.toContain('<string>');
    // The namespace survives the exception.
    expect((await cell('main', 'x')).reply?.results[0].data).toBe('41');
  });

  test('a cell past its deadline is interrupted, and the context keeps its state', async () => {
    const r = await cell('main', 'import time\ntime.sleep(30)', { timeoutMs: 7_000 });
    expect(r.reply?.timed_out).toBe(true);
    expect(r.reply?.error?.name).toBe('KeyboardInterrupt');
    expect((await cell('main', 'x')).reply?.results[0].data).toBe('41');
  });

  test("a call queued behind a running cell answers ContextBusy and never interrupts it", async () => {
    const first = cell('main', 'import time\ntime.sleep(4)\n"done"', { timeoutMs: 20_000 });
    await Bun.sleep(300);
    const second = await cell('main', 'x', { timeoutMs: 7_000 });
    expect(second.reply?.error?.name).toBe('ContextBusy');
    const a = await first;
    expect(a.reply?.error).toBeNull();
    expect(a.reply?.results[0].data).toBe("'done'");
  });

  test('another context is another namespace; a missing one exits 75', async () => {
    const none = await cell('other', 'x', { waitS: 0 });
    expect(none.exit).toBe(CLIENT_NO_KERNEL);
    startKernel('other');
    const r = await cell('other', 'x');
    expect(r.reply?.error?.name).toBe('NameError');
  });

  test('a second interpreter for the same context exits and leaves the first serving', async () => {
    const dup = startKernel('main');
    expect(await dup.exited).toBe(0);
    expect((await cell('main', 'x')).reply?.results[0].data).toBe('41');
  });

  test('matplotlib figures come back as image/png when matplotlib is installed', async () => {
    const probe = Bun.spawnSync(['python3', '-c', 'import matplotlib']);
    if (probe.exitCode !== 0) return; // not every runner has it; the guest's templates may
    const r = await cell('main', 'import matplotlib.pyplot as plt\nplt.plot([1, 2, 3])\nNone');
    expect(r.reply?.results.map((x) => x.type)).toEqual(['image/png']);
  });
});

describe('code context helpers', () => {
  test('context names are short, lowercase and shell-safe', () => {
    for (const ok of ['main', 'a', 'run_2', 'x-y']) expect(CODE_CONTEXT_RE.test(ok)).toBe(true);
    for (const bad of ['', 'Main', '-a', 'a b', 'a;rm', 'a/b', 'x'.repeat(65)]) expect(CODE_CONTEXT_RE.test(bad)).toBe(false);
    expect(() => resetContextSh('a;rm -rf /')).toThrow();
  });

  test('reset kills only a pid whose command line is a context interpreter', () => {
    const sh = resetContextSh('main');
    expect(sh).toContain("grep -q 'Platinum code context'");
    expect(KERNEL_PY.split('\n')[0]).toContain('Platinum code context');
  });

  test('the client gets the cell base64 and a deadline short of the call', () => {
    const argv = clientArgv('main', 'print("é")', 30_000, 0);
    expect(argv.slice(0, 3)).toEqual(['python3', '-c', CLIENT_PY]);
    expect(Buffer.from(argv[4], 'base64').toString('utf8')).toBe('print("é")');
    expect(argv[5]).toBe('24');
  });

  test('a reply that is not JSON, or has no results list, is no reply', () => {
    expect(parseCellReply('Traceback ...')).toBeNull();
    expect(parseCellReply('{"stdout": ""}')).toBeNull();
  });
});
