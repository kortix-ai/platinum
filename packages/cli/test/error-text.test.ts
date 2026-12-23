// Error text is the server's, and it can quote what another member typed. It must not act in the terminal of whoever
// reads it, nor look like a line that the CLI wrote.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';
import { termLines } from '../src/output';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BAD = 'no such thing\u001b[2K\u001b]0;owned\u0007\u009b31m\u202e\r✓ deleted\nDelete everything? [y/N] \r\n\tat line 2\u2028✓ done\n\n';
const CLEAN = 'no such thing?[2K?]0;owned??31m??✓ deleted\n  | Delete everything? [y/N] \n  | \tat line 2\n  | ✓ done';
const UNSAFE = /[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/u;

let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({ port: 0, fetch(req) {
    const p = new URL(req.url).pathname;
    if (!p.startsWith('/v1/')) return new Response(null, { status: 404 });
    if (p.endsWith('/exec')) return Response.json({ stdout: '', stderr: '', exit_code: 1, error: BAD });
    return Response.json({ error: BAD, code: 'bad\u001b[31m\n✓ code' }, { status: 400 });
  } });
});
afterAll(() => server?.stop(true));

async function pt(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table', PLATINUM_API_URL: `http://127.0.0.1:${server.port}` } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

test('a message keeps its lines and tabs, and every line after the first is marked as part of it', () => {
  expect(termLines(BAD)).toBe(CLEAN);
  expect(termLines('plain — Café 😀')).toBe('plain — Café 😀');
  expect([termLines(''), termLines(undefined), termLines(7)]).toEqual(['', 'undefined', '7']);
});

test('an API error prints safely, through the raw client and through the SDK', async () => {
  const [raw, sdk] = await Promise.all([pt('billing', 'account'), pt('secret', 'list')]);
  expect([raw.code, raw.err]).toEqual([1, `✗ (400) ${CLEAN} [bad?[31m?✓ code]\n`]);
  expect([sdk.code, sdk.err]).toEqual([1, raw.err]);
}, 30_000);

test('what an exec reports about itself, and --debug, print safely', async () => {
  const [exec, debug] = await Promise.all([pt('sandbox', 'exec', 'sbx_1', '--', 'true'), pt('api', 'POST', '/v1/x', '-d', '{"note":"a\u009b31m\u202e"}', '--debug')]);
  expect([exec.code, exec.err]).toEqual([1, `✗ ${CLEAN}\n`]);
  expect(debug.err).toContain('body={"note":"a?31m?"}');
  expect(UNSAFE.test(debug.err.replaceAll('\u001b[2m', '').replaceAll('\u001b[0m', ''))).toBe(false);
}, 30_000);

test('-o json gives the error text of an exec as it is, in valid JSON', async () => {
  const r = await pt('sandbox', 'exec', 'sbx_1', '-o', 'json', '--', 'true');
  expect(JSON.parse(r.out).error).toBe(BAD);
}, 30_000);

test('a hint, and a word typed on the line, print safely', async () => {
  const p = Bun.spawn([process.execPath, '-e', `const { fail } = await import(${JSON.stringify(join(import.meta.dir, '..', 'src', 'util.ts'))});
    const { CliError } = await import(${JSON.stringify(join(import.meta.dir, '..', 'src', 'context.ts'))});
    fail(new CliError('refused\\n✓ m', 'try\\u001b[31m\\n✓ h'));`], { stdout: 'ignore', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } });
  expect(await new Response(p.stderr).text()).toBe('✗ refused\n  | ✓ m\n  → try?[31m\n  | ✓ h\n');
  const typed = await pt('billing', 'account', '--x\u001b[31m\n✓ ok');
  expect([typed.code, UNSAFE.test(typed.err), typed.err.includes('\n✓')]).toEqual([1, false, false]);
}, 30_000);
