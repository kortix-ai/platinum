// Error text is the server's, and it can quote what another member typed. It must not act in the terminal of whoever
// reads it, nor look like a line that the CLI wrote.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { termLines, termSafe, toTable } from '../src/output';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BAD = 'no such thing\u001b[2K\u001b]0;owned\u0007\u009b31m\u202e\r✓ deleted\nDelete everything? [y/N] \r\n\tat line 2\u2028✓ done\n\n';
const CLEAN = 'no such thing?[2K?]0;owned??31m??✓ deleted\n  | Delete everything? [y/N] \n  | \tat line 2\n  | ✓ done';
/** Runs argv on a terminal, prints what showed and ends with its exit code. */
const TERMINAL = `import os,pty,select,subprocess,sys
fd,tty=pty.openpty(); p=subprocess.Popen(sys.argv[1:],stdin=tty,stdout=tty,stderr=tty,start_new_session=True)
while True:
    ended=p.poll() is not None
    if select.select([fd],[],[],0 if ended else 0.1)[0]: sys.stdout.buffer.write(os.read(fd,4096))
    elif ended: break
sys.stdout.flush(); sys.exit(p.returncode)`;
const UNSAFE = /[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/u;

let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({ port: 0, fetch(req) {
    const p = new URL(req.url).pathname;
    if (!p.startsWith('/v1/')) return new Response(null, { status: 404 });
    if (p === '/v1/auth/me') return Response.json({ orgId: 'org_1', features: { ptxpEnabled: true } });   // `box` asks
    if (p === '/v1/sandboxes') return Response.json([{ id: 'sbx_1', name: 'box-work', state: 'running', metadata: { 'pt.experience': 'box', 'pt.box': 'work' } }]);
    if (p === '/v1/templates') return Response.json([]);
    if (p === '/v1/templates/from-spec') return Response.json({ id: 'tpl_1', state: BAD });   // progress shows the state
    if (p === '/v1/templates/tpl_1') return Response.json({ id: 'tpl_1', state: 'ready' });
    if (req.method === 'PUT' && /^\/v1\/volumes\/[^/]+$/.test(p)) return Response.json({ id: 'vol_1', name: 'home', state: 'ready' });
    if (p === '/v1/separator') return Response.json({ error: 'no', code: 'bad\u2028✓ code' }, { status: 400 });
    if (p.endsWith('/exec')) return Response.json({ stdout: '', stderr: '', exit_code: 1, error: BAD });
    return Response.json({ error: BAD, code: 'bad\u001b[31m\n✓ code' }, { status: 400 });
  } });
});
afterAll(() => server?.stop(true));

const pt = (...args: string[]) => pt.with({}, ...args);
pt.env = () => ({ PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table', PLATINUM_API_URL: `http://127.0.0.1:${server.port}` });
pt.with = async (more: Record<string, string>, ...args: string[]) => {
  const p = Bun.spawn([process.execPath, MAIN, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, ...pt.env(), ...more } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};

test('a message keeps its lines and tabs, and every line after the first is marked as part of it', () => {
  expect(termLines(BAD)).toBe(CLEAN);
  expect(termLines('plain — Café 😀')).toBe('plain — Café 😀');
  expect([termLines(''), termLines(undefined), termLines(7)]).toEqual(['', 'undefined', '7']);
});

test('real text keeps what it is made of, in errors and in tables; what only hides or turns text around does not stay', () => {
  // A Persian word with its non-joiner, a family and a heart (joiners, a variation selector), the flag of Scotland (tags).
  const real = ['\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}', '\u2764\ufe0f\u200d\u{1f525}', '\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}'];
  for (const name of real) expect([termSafe(name), termLines(name), toTable([{ name }]).split('\n')[1]]).toEqual([name, name, name]);
  for (const c of ['\u202e', '\u2066', '\u2069', '\u200e', '\u200b', '\u2060', '\ufeff', '\u00ad', '\u{e0001}', '\u0000', '\u001b', '\u009b', '\u007f', '\n', '\u2028', '\u2029']) expect([c, termSafe(`a${c}b`)]).toEqual([c, 'a?b']);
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

test('a line separator in an error code or a --debug line does not start a line', async () => {
  const r = await pt('api', 'POST', '/v1/separator', '-d', '{"note":"a\u2028\u2713 b\u2029c"}', '--debug');
  expect([r.code, /[\u2028\u2029]/.test(r.err), r.err.includes('"a?\u2713 b?c"'), r.err.includes('[bad?\u2713 code]')]).toEqual([1, false, true, true]);
}, 30_000);

test('the box commands that print an error by themselves print it safely', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pt-error-'));
  const env = { HOME: home, XDG_CONFIG_HOME: home, PT_LINK: '0', PT_LINK_DAEMON: '1' };
  try {
    const attach = Bun.spawn(['python3', '-c', TERMINAL, process.execPath, MAIN, 'box', 'attach', 'work'], { stdin: 'ignore', stdout: 'pipe', env: { ...process.env, ...pt.env(), ...env } });
    const shown = (await new Response(attach.stdout).text()).replaceAll('\r\n', '\n');
    expect([await attach.exited, shown.slice(shown.indexOf('✗ '), shown.indexOf('✗ ') + CLEAN.length + 9)]).toEqual([1, `✗ work: ${CLEAN}\n`]);
    // The link tries again for ever, so it is stopped once it said why.
    const p = Bun.spawn([process.execPath, MAIN, 'box', 'link', 'work'], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', env: { ...process.env, ...pt.env(), ...env } });
    let said = '';
    for await (const b of p.stderr) { said += new TextDecoder().decode(b); if (said.includes('no such thing') && said.endsWith('\n')) break; }
    p.kill();
    expect([said.includes(`link: ${CLEAN}\n`), UNSAFE.test(said)]).toEqual([true, false]);
  } finally { rmSync(home, { recursive: true, force: true }); }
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

test('progress prints safely, on a terminal and as lines', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pt-progress-'));
  const { NO_COLOR: _, ...env } = { ...process.env, ...pt.env(), HOME: home, XDG_CONFIG_HOME: home, TERM: 'xterm' } as Record<string, string | undefined>;
  const shown = async (argv: string[]) => {
    const p = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env });
    return (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])).join('');
  };
  try {
    // The animated line, then the lines of a run whose output is JSON. The second goes on until the mock API refuses something.
    const [line, lines] = await Promise.all([shown(['python3', '-c', TERMINAL, process.execPath, MAIN, 'box', 'image']),
      shown([process.execPath, MAIN, 'box', 'onboard', '--yes', '--only', 'none', '-o', 'json'])]);
    for (const said of [line, lines]) expect([said.includes(`building the box image (${termSafe(BAD)}, 0s)`), /\u001b\]0;|\u001b\[2K|\u009b|\u202e|\n✓/.test(said)]).toEqual([true, false]);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 60_000);
