// `pt browser create --extension … --credential …` against a stub API: the lists the create sends.
import { expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');

test('create sends the extensions and credentials it names, comma-separated or repeated, and refuses a flag that names none', async () => {
  const sent: unknown[] = [];
  const server = Bun.serve({ port: 0, async fetch(req) { sent.push(await req.json()); return Response.json({ id: 'brw_1', cdp_url: 'wss://cdp.example/x' }, { status: 201 }); } });
  const create = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, MAIN, 'browser', 'create', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
      stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return [code, out + err];
  };
  try {
    expect(await create()).toEqual([0, 'wss://cdp.example/x\n']);
    expect((await create('--extension', 'bex_1'))[0]).toBe(0);
    expect((await create('--extension', 'bex_1, bex_2', '--extension', 'bex_3', '--credential', 'shop', '--credential', 'bcr_1'))[0]).toBe(0);
    expect(sent).toEqual([{}, { extensions: ['bex_1'] }, { extensions: ['bex_1', 'bex_2', 'bex_3'], credentials: ['shop', 'bcr_1'] }]);
    for (const flag of ['extension', 'credential']) for (const v of [',', 'bex_1,,bex_2', 'bex_1,', ' ']) expect(await create(`--${flag}`, v)).toEqual([1, expect.stringContaining(`--${flag} has an empty place in its list`)]);
    for (const v of ['user:DUMMY', 'shop,user:DUMMY', 'DUMMY@a.example', '-DUMMY', 'DUMMY'.repeat(13)]) {
      const [code, said] = await create(`--credential=${v}`, '--debug');
      expect([v, code, String(said).includes('--credential takes the name or id of a saved login'), String(said).includes('DUMMY')]).toEqual([v, 1, true, false]);
    }
    // A line that is not read whole starts nothing.
    for (const [args, says] of [
      [['--extensions', 'bex_1'], 'unknown flag'], [['--credentials', 'shop'], 'unknown flag'], [['--extension'], '--extension needs a value'],
      [['shop'], 'too many words'], [['--record=maybe'], '--record is on or off'], [['--name', 'a', '--name', 'b'], 'more than once'], [['-dry-run'], 'unknown flag'],
      [['--idle-timeout', '0x10'], '--idle-timeout must be a whole number'], [['--max-duration', '1e2'], '--max-duration must be a whole number'],
      [['--captcha-max-solves', '5'], '--captcha-max-solves needs --captcha'], [['--captcha-max-spend', 'x'], '--captcha-max-spend needs --captcha'],
      [['--captcha', 'auto', '--captcha-max-solves', '1e2'], 'must be a positive whole number'], [['--captcha', 'auto', '--captcha-max-spend', '0x1'], 'must be a positive number of USD'],
    ] as const) expect([args, await create(...args)]).toEqual([args, [1, expect.stringContaining(says)]]);
    expect(sent).toHaveLength(3);
    expect((await create('--captcha', 'auto', '--captcha-max-solves', '5'))[0]).toBe(0);
    expect(sent[3]).toEqual({ captcha: { solve: 'auto', max_solves: 5 } });
  } finally { server.stop(true); }
}, 30_000);
