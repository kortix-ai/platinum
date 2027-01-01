// Every spelling of the flags every command has, in front of `app`, between it and the command, and after it, over
// four commands: a request is sent only by a valid line, and it is the one the line names. In one process, with the
// API's answers in place of fetch.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appListing, readApp } from '../src/commands/app';

const OTHERS = ['sandbox', 'app', 'api', 'vol'];
/** `gives`: the flags it gives, when it is a valid spelling. `after`: valid only there. `off`: it is a --no-. */
const SPELLINGS: { words: string[]; gives?: Record<string, string>; after?: true; off?: true }[] = [
  { words: [] },
  ...[['--profile', 'deploy'], ['--profile=deploy']].map((words) => ({ words, gives: { profile: 'deploy' } })), { words: ['--profile', 'app'], gives: { profile: 'app' } },
  ...[['--api-url', 'http://x.test'], ['--api-url=http://x.test'], ['--apiUrl=http://x.test']].map((words) => ({ words, gives: { 'api-url': 'x' } })),
  ...[['-o', 'json'], ['-o=json'], ['--output', 'json']].map((words) => ({ words, gives: { output: 'json' } })), { words: ['--output=yaml'], gives: { output: 'yaml' } },
  ...[['-q'], ['--quiet'], ['--quiet=true']].map((words) => ({ words, gives: { quiet: 'true' } })), { words: ['--quiet=false'], gives: { quiet: 'false' } },
  { words: ['-q', 'true'], gives: { quiet: 'true' }, after: true }, { words: ['--apiUrl', 'http://x.test'], gives: { 'api-url': 'x' }, after: true },
  ...[['-qo', 'json'], ['-qo=json'], ['-qqo', 'json']].map((words) => ({ words, gives: { quiet: 'true', output: 'json' } })), { words: ['-qq'], gives: { quiet: 'true' } }, { words: ['--no-quiet'], gives: { quiet: 'false' }, off: true },
  { words: ['--no-input'], gives: { 'no-input': 'true' } }, { words: ['--'], gives: {}, after: true },
  ...[['-ojson'], ['-oq', 'json'], ['-qo'], ['-qx'], ['--o', 'json'], ['--o=json'], ['--output', 'xml'], ['-o'], ['--profile'], ['--quiet=maybe'], ['--no-q'], ['--json'], ['--bogus'], ['--wait', 'list']].map((words) => ({ words })),
];
/** Names that are also words of the command line: a misread line acts on the wrong one. */
const COMMANDS: { words: string[]; sends: string }[] = [
  { words: ['create', 'list', '--image', 'nginx:1.27', '--port', '80'], sends: 'POST /v1/apps list' }, { words: ['deploy', 'list'], sends: 'POST /v1/apps/list/deploy' },
  { words: ['rm', 'false'], sends: 'DELETE /v1/apps/false' }, { words: ['list'], sends: 'GET /v1/apps' },
];

let sent: string[] = [];
const real = { fetch: globalThis.fetch, exit: process.exit, out: process.stdout.write, err: process.stderr.write, env: { ...process.env } };
beforeAll(() => {
  Object.assign(process.env, { PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: 'http://x.test', NO_COLOR: '1' });
  delete process.env.PLATINUM_OUTPUT;
  globalThis.fetch = (async (url: any, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    sent.push([init?.method, new URL(String(url)).pathname, body.slug].filter(Boolean).join(' '));
    return Response.json(init?.method === 'GET' ? [] : { id: 'app_1', deployment: { id: 'dpl_1', seq: 1, status: 'queued' } });
  }) as any;
  process.exit = ((code: number) => { throw new Error(`exit ${code}`); }) as any;
});
afterAll(() => { globalThis.fetch = real.fetch; process.exit = real.exit; process.env = real.env; });

test('a request is sent only by a valid line, and it is the one the line names', async () => {
  const wrong: unknown[] = [];
  let lines = 0, valid = 0;
  process.stdout.write = process.stderr.write = (() => true) as any;
  try {
    for (const command of COMMANDS) for (const front of SPELLINGS) for (const mid of SPELLINGS) for (const end of SPELLINGS) {
      const words = [...front.words, 'app', ...mid.words, ...command.words, ...end.words];
      const good = !mid.words.length && [front, end].every((s) => !s.words.length || s.gives) && !front.after && !Object.entries(front.gives ?? {}).some(([k, v]) => front.off === end.off && end.gives?.[k] !== undefined && end.gives[k] !== v);
      sent = []; lines++;
      let ran = false;
      try { const t = readApp(words, OTHERS); if (t?.args) { ran = true; await t.cmd.run!({ args: t.args as any, rawArgs: words, cmd: t.cmd }); } } catch { /* refused */ }
      if (good) valid++;
      if (ran !== good || sent.join() !== (good ? command.sends : '')) wrong.push([words.join(' '), sent, good]);
    }
  } finally { process.stdout.write = real.out; process.stderr.write = real.err; }
  expect(wrong.slice(0, 20)).toEqual([]);
  expect([lines > 80_000, valid > 500]).toEqual([true, true]);
}, 120_000);

test('citty has nothing of app to run: its entry lists it and refuses, saying nothing that was typed', () => {
  expect([(appListing as any).subCommands, (appListing as any).args]).toEqual([undefined, undefined]);
  expect(() => appListing.run!({ rawArgs: ['--secret', 'x'], args: { _: ['x'] } } as any)).toThrow('this pt app line could not be read');
});
