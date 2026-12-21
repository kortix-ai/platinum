// `pt sandbox --profile rm exec ID`: the value of a flag typed before the command is never run as the command.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const home = mkdtempSync(join(tmpdir(), 'pt-mixup-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** One line against an API of its own: how it ended, and the requests it made. */
async function pt(line: string) {
  const calls: string[] = [];
  const server = Bun.serve({ port: 0, fetch(req) {
    // Not the CLI: a dev machine that looks at every port that opens asks HEAD /.
    if (req.method !== 'HEAD') calls.push(`${req.method} ${new URL(req.url).pathname}`);
    return Response.json({ id: 'x', state: 'running' });
  } });
  // bun test's NODE_ENV=test silences the usage text.
  const { NODE_ENV: _, ...env } = process.env;
  const p = Bun.spawn([process.execPath, MAIN, ...line.split(' ')], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...env, HOME: home, XDG_CONFIG_HOME: home, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  server.stop(true);
  return { code, out, err, calls };
}
async function each<T>(cases: T[], see: (c: T) => Promise<void>): Promise<void> {
  const left = [...cases];
  await Promise.all(Array.from({ length: 4 }, async () => { while (left.length) await see(left.shift()!); }));
}

test('a flag\'s value before the command is refused, whichever command or flag it is, and nothing is sent', async () => {
  await each([
    ['sandbox --profile rm exec sbx_1 -- ls', '--profile'], ['sandbox --profile exec rm sbx_1', '--profile'], ['sandbox --api-url rm get sbx_1', '--api-url'], ['sandbox -o rm get sbx_1', '-o'], ['sandbox -q --output rm get sbx_1', '--output'],
    ['sandbox --name rm create', '--name'], ['runner --profile delete run sbx_1 -- ls', '--profile'], ['runner --name delete create', '--name'], ['box --profile rm exec main -- ls', '--profile'],
    ['volume --profile rm list', '--profile'], ['key --profile revoke list', '--profile'], ['app --profile rm stop app_1', '--profile'], ['sandbox --profile p rm sbx_1', '--profile'],
    ['--profile p sandbox --output rm get sbx_1', '--output'],
  ] as const, async ([line, flag]) => {
    const r = await pt(line);
    expect([line, r.code, r.err.includes(`${flag} is in the wrong place`), r.calls]).toEqual([line, 1, true, []]);
  });
}, 60_000);

test('every other place for a flag runs the command it ran before', async () => {
  await each([
    ['sandbox rm sbx_1', 'DELETE /v1/sandboxes/sbx_1'], ['sandbox -q rm sbx_1', 'DELETE /v1/sandboxes/sbx_1'], ['sandbox --profile=p rm sbx_1', 'DELETE /v1/sandboxes/sbx_1'],
    ['--profile rm sandbox get sbx_1', 'GET /v1/sandboxes/sbx_1'], ['sandbox get sbx_1 --profile rm', 'GET /v1/sandboxes/sbx_1'], ['-o json sandbox get sbx_1', 'GET /v1/sandboxes/sbx_1'],
    ['sandbox exec sbx_1 -- ls --profile rm', 'POST /v1/sandboxes/sbx_1/exec'], ['app stop app_1 -o json', 'POST /v1/apps/app_1/stop'],
  ] as const, async ([line, call]) => expect([line, (await pt(line)).calls.at(-1)]).toEqual([line, call]));
  const help = await pt('sandbox --profile rm exec sbx_1 -- ls --help');
  expect([help.code, help.out.includes('USAGE'), help.calls]).toEqual([0, true, []]);
}, 60_000);
