// `pt sandbox --profile rm exec ID`, `pt sandbox --profile=p rm ID`: a flag typed between a group and its command is
// refused. Its value was run as the command, or it was dropped and the command ran without it.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SRC = join(import.meta.dir, '..', 'src');
const home = mkdtempSync(join(tmpdir(), 'pt-mixup-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** One line against an API of its own: how it ended, and the requests it made. */
async function pt(line: string, program = 'main') {
  const calls: string[] = [];
  const server = Bun.serve({ port: 0, fetch(req) {
    // Not the CLI: a dev machine that looks at every port that opens asks HEAD /.
    if (req.method !== 'HEAD') calls.push(`${req.method} ${new URL(req.url).pathname}`);
    return Response.json({ id: 'x', state: 'running' });
  } });
  // bun test's NODE_ENV=test silences the usage text.
  const { NODE_ENV: _, ...env } = process.env;
  const p = Bun.spawn([process.execPath, join(SRC, `${program}.ts`), ...line.split(' ')], {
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

test('a flag before the command is refused, whichever command or flag it is, and nothing is sent', async () => {
  await each([
    ['sandbox --profile rm exec sbx_1 -- ls', '--profile'], ['sandbox --profile exec rm sbx_1', '--profile'], ['sandbox --api-url rm get sbx_1', '--api-url'], ['sandbox -o rm get sbx_1', '-o'], ['sandbox -q --output rm get sbx_1', '--output'],
    ['sandbox --name rm create', '--name'], ['runner --profile delete run sbx_1 -- ls', '--profile'], ['runner --name delete create', '--name'], ['box --profile rm exec main -- ls', '--profile'],
    ['volume --profile rm list', '--profile'], ['key --profile revoke list', '--profile'], ['app --profile rm stop app_1', '--profile'], ['sandbox --profile p rm sbx_1', '--profile'],
    ['--profile p sandbox --output rm get sbx_1', '--output'],
    // These ran with the flag dropped: in the default profile, against the default API, without --yes.
    ['sandbox --profile=p rm sbx_1', '--profile'], ['sandbox -q rm sbx_1', '-q'], ['sandbox --api-url=http://127.0.0.1:1 rm sbx_1', '--api-url'], ['sandbox -o=json get sbx_1', '-o'], ['sandbox --debug get sbx_1', '--debug'],
    ['runner --profile=p delete sbx_1', '--profile'], ['volume --profile=p rm vol_1', '--profile'], ['key --profile=p revoke key_1', '--profile'], ['secret -q list', '-q'], ['box --profile=p rm main', '--profile'],
    ['browser --no-input list', '--no-input'], ['volume --yes rm vol_1', '--yes'], ['sandbox --nope rm sbx_1', '--nope'], ['app --profile=p rm app_1', '--profile'],
  ] as const, async ([line, flag]) => {
    const r = await pt(line);
    expect([line, r.code, r.err.includes(`${flag} is in the wrong place`), r.calls]).toEqual([line, 1, true, []]);
  });
}, 60_000);

test('every other place for a flag runs the command it ran before', async () => {
  await each([
    ['sandbox rm sbx_1', 'DELETE /v1/sandboxes/sbx_1'], ['-q sandbox rm sbx_1', 'DELETE /v1/sandboxes/sbx_1'], ['--profile=p sandbox rm sbx_1', 'DELETE /v1/sandboxes/sbx_1'], ['sandbox rm sbx_1 --profile=p -q', 'DELETE /v1/sandboxes/sbx_1'],
    ['--profile rm sandbox get sbx_1', 'GET /v1/sandboxes/sbx_1'], ['sandbox get sbx_1 --profile rm', 'GET /v1/sandboxes/sbx_1'], ['-o json sandbox get sbx_1', 'GET /v1/sandboxes/sbx_1'],
    ['sandbox exec sbx_1 -- ls --profile rm', 'POST /v1/sandboxes/sbx_1/exec'], ['app stop app_1 -o json', 'POST /v1/apps/app_1/stop'],
  ] as const, async ([line, call]) => expect([line, (await pt(line)).calls.at(-1)]).toEqual([line, call]));
  const help = await pt('sandbox --profile rm exec sbx_1 -- ls --help');
  expect([help.code, help.out.includes('USAGE'), help.calls]).toEqual([0, true, []]);
}, 60_000);

test('ptxp, which is pt box, takes the flags in front of its command as pt does', async () => {
  const boxes = await pt('list -o json', 'ptxp');
  expect(boxes.calls.length).toBeGreaterThan(0);
  await each(['--profile p list -o json', '--profile=p list -o json', '-o json list', '-q list -o json', '--profile p box list -o json'], async (line) => {
    const r = await pt(line, 'ptxp');
    expect([line, r.code, r.calls]).toEqual([line, boxes.code, boxes.calls]);
  });
  const help = await pt('--help', 'ptxp');
  expect([help.code, help.out.includes('USAGE'), help.calls]).toEqual([0, true, []]);
}, 60_000);
