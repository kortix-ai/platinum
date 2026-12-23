// `pt app` lines, against what the same lines did when citty read them (recorded on main at fe4bdff29). A line that
// was understood does the same thing; one that was misread, or that dropped a flag, is refused before any request.
// With PT_MAIN=<a checkout of that main>/packages/cli/src/main.ts the recording itself is what is checked.
import { expect, test } from 'bun:test';
import { outcomes } from './app-lines';

const DEPLOYS = '0 | POST /v1/apps/app_1/deploy';
const FOLLOWS = `${DEPLOYS} | GET /v1/apps/app_1/deployments/dpl_1/logs | GET /v1/apps/app_1/deployments/dpl_1`;
const LISTS = '0 | GET /v1/apps';
const IMAGE = '"source":{"image":"nginx:1.27","kind":"image"}';
const FOLDER = '0 | GET /v1/apps | POST /v1/templates/from-build/presign | PUT /upload | POST /v1/apps';
const d = (...more: string[]) => ['app', 'deploy', 'app_1', ...more];
const c = (...more: string[]) => ['app', 'create', 'shop', '--image', 'nginx:1.27', ...more];

/** The line, exactly what it did, and what it is refused with now (none: it does the same). */
const LINES: [string[], string, string?][] = [
  [d(), DEPLOYS],
  [d('--unknown'), DEPLOYS, 'unknown flag --unknown'],
  [['app', 'deploy', '--bogus', 'app_1'], '1 | Missing required positional argument: ID', 'unknown flag --bogus'],
  [d('--wait'), FOLLOWS],
  [d('--wait=false', '--wait=false'), FOLLOWS, '--wait was given more than once'],
  [d('--wait=maybe'), FOLLOWS, '--wait is on or off'],
  [d('--wait', 'false'), DEPLOYS],
  [['app', 'deploy', '--wait', 'true', 'app_1'], FOLLOWS],
  [d('--no-wait'), DEPLOYS],
  [d('--no-wait=false'), DEPLOYS, '--no-wait takes no value'],
  [d('-qo', 'json'), DEPLOYS, 'write -o on its own, with its value after it'],
  [d('--no-q'), DEPLOYS, 'unknown flag --no-q'],
  [d('--no-no-input'), DEPLOYS, 'unknown flag --no-no-input'],
  [d('--no-input'), DEPLOYS],
  [d('--image', ''), DEPLOYS, '--image needs a value'],
  [d('--image=-foo'), `${DEPLOYS} {"source":{"image":"-foo","kind":"image"}}`],
  [d('--image', '-foo'), DEPLOYS, '--image needs a value'],
  [d('--image=nginx:1.27', '--branch=dev'), `${DEPLOYS} {${IMAGE}}`, '--branch, --dockerfile, --subdir and --connection go with --repo'],
  [d('--', '--wait'), DEPLOYS, 'too many words: only ID is expected'],
  [['app', 'deploy', '--', '-foo'], '0 | POST /v1/apps/-foo/deploy'],
  [d('--', '--help'), '0 | help app deploy'], [d('--help'), '0 | help app deploy'], [['app', '--help'], '0 | help pt app'], [['app'], '0 | help pt app'], [['app', '--help', 'deploy'], '0 | help app deploy'], [['--help', 'app', 'deploy'], '0 | help app deploy'],
  [['app', 'bogus'], '1 | unknown command "bogus" for "pt app"'],
  [c('--port', '80'), `0 | POST /v1/apps {"port":80,"slug":"shop",${IMAGE}}`],
  [['app', 'create', '--unknown', 'shop', '--image', 'nginx:1.27', '--port', '80'], '1 | Missing required positional argument: SLUG', 'unknown flag --unknown'],
  [c('--port=-1'), `0 | POST /v1/apps {"port":-1,"slug":"shop",${IMAGE}}`, 'the port must be a whole number from 1 to 65535'],
  [c('--port', '-1'), `0 | POST /v1/apps {"port":0,"slug":"shop",${IMAGE}}`, '--port needs a value'],
  [c('--port', '80', '--env', 'A=1', '--env', 'B=2'), `0 | POST /v1/apps {"port":80,"runtime_env":{"A":{"value":"1"},"B":{"value":"2"}},"slug":"shop",${IMAGE}}`],
  [['app', 'deploy', '.', '--app', 'shop'], `${FOLDER} {"port":8080,"slug":"shop","source":{"context_s3_key":"k","kind":"source"}}`],
  [['--wait', ...d()], FOLLOWS, '--wait is in the wrong place'],
  [['--image=nginx:1.27', ...d()], `${DEPLOYS} {${IMAGE}}`, '--image is in the wrong place'],
  [['--port=80', ...c()], `0 | POST /v1/apps {"port":80,"slug":"shop",${IMAGE}}`, '--port is in the wrong place'],
  [['--port', '80', ...c()], '1 | unknown command "80" for "pt"', '--port is in the wrong place'],
  [['app', '--profile', 'deploy', 'list'], '0 | POST /v1/apps/list/deploy', '--profile is in the wrong place'],
  [['app', '--wait', 'deploy', 'app_1'], DEPLOYS, '--wait is in the wrong place'],
  [['app', 'list', 'extra'], LISTS, 'too many words: none is expected'],
  // Not as recorded: it read the app first, and sent the whole list back.
  [['app', 'env', 'app_1', '--set', 'A=1', '--set', 'B=2'], '0 | PATCH /v1/apps/app_1 {"env_mode":"merge","runtime_env":{"A":{"value":"1"},"B":{"value":"2"}}}'],
  [['app', 'env', 'app_1', '--unset', 'A', '--sett', 'B=1'], '0 | GET /v1/apps/app_1 | PATCH /v1/apps/app_1 {"runtime_env":{"A":null}}', 'unknown flag --sett'],
  [['app', 'logs', 'app_1', '--deploymnt', 'dpl_1'], '0 | GET /v1/apps/app_1/logs', 'unknown flag --deploymnt'],
  [['--version', 'app', 'list'], LISTS, '--version is in the wrong place'], [['app', 'list', '--version'], LISTS, 'unknown flag --version'], [['app', 'list', '--json'], LISTS, 'unknown flag --json'],
  // The flags every command has, in each place: before app, after the command, at the end.
  // Written another way, a flag every command has is not one: what followed it was read by guesswork.
  [['-ojson', ...d('--bogus')], DEPLOYS, '-o is in the wrong place'], [['--o', ...d('--bogus')], DEPLOYS, '--o is in the wrong place'], [['-ojson', 'app', '--profile', 'deploy', 'list'], '0 | POST /v1/apps/list/deploy', '--profile is in the wrong place'],
  // A word after app is never the value of a flag before it.
  [['-q', 'app', 'rm', 'false'], '0 | DELETE /v1/apps/false'], [['-q', 'app', 'rm', 'false', 'shop'], '0 | DELETE /v1/apps/false', 'too many words: only ID is expected'],
  [['--debug', 'app', 'delete', 'true', 'shop'], '0 | DELETE /v1/apps/true', 'too many words: only ID is expected'], [['--no-input', 'app', 'deploy', 'false', 'shop'], '0 | POST /v1/apps/false/deploy', 'too many words: only ID is expected'],
  [['--output=xml', 'app', 'rm', 'app_1'], '0 | DELETE /v1/apps/app_1', '--output is not table, json or yaml'], [d('--output', 'csv'), DEPLOYS, '--output is not table, json or yaml'],
  [c('--port', '80', '--env', '__proto__=x'), `0 | POST /v1/apps {"port":80,"runtime_env":{},"slug":"shop",${IMAGE}}`, '--env: entry 1 has a name no variable can have'], [c('--port', '80', '--secret', ','), `0 | POST /v1/apps {"port":80,"runtime_env":{},"slug":"shop",${IMAGE}}`, '--secret names nothing'],
  [['app', '--profile', 'p', 'deploy', '--help'], '0 | help app deploy'],
  ...[['--profile', 'p'], ['--profile=p'], ['--api-url', 'URL'], ['--api-url=URL'], ['-o', 'json'], ['-o=json'], ['--output', 'json'], ['-q'], ['--debug']].flatMap((f): [string[], string, string?][] => [
    [[...f, 'app', 'list'], LISTS], [['app', 'list', ...f], LISTS], [['app', 'deploy', ...f, 'app_1'], DEPLOYS], [d(...f), DEPLOYS],
    // Between app and the command, a value written apart was read as the command, and one written on it was dropped.
    [['app', ...f, 'list'], f.length === 2 ? `1 | Unknown command \`${f[1]}\`` : LISTS, `${f[0]!.split('=')[0]} is in the wrong place`],
  ]),
];

test('every line does what it did before, or is refused before any request', async () => {
  const now = await outcomes(LINES.map(([line]) => line));
  expect(LINES.map(([line], i) => [line.join(' '), now[i]!.did])).toEqual(LINES.map(([line, did, refused]) => [line.join(' '), refused && !process.env.PT_MAIN ? `1 | ${refused}` : did]));
}, 120_000);

test('no refusal repeats a value: only the name of its flag', async () => {
  const S = 'hunter2secret', create = c('--port', '80');
  const lines = [
    [...create, '--env', `--secret=FOO=${S}`], ['app', `--secret=FOO=${S}`, ...create.slice(1)], ['app', '--secret', `FOO=${S}`, ...create.slice(1)], [`--secret=FOO=${S}`, ...create], ['--secret', `FOO=${S}`, ...create],
    [...create, '--secret', S], [...create, '--secret', `A=1,${S}`], [...create, '--secret', `1A=${S}`], [...create, '--secret', `A=1,x ${S}=2`], [...create, '--secret', 'A=1', `B=${S}`], [...create, `--sercet=A=${S}`], [...create, '--sercet', `A=${S}`],
    [...create, `-s${S}`], [...create, `-sA=${S}`], [...create, `--quiet=${S}`], [...create, `-q=${S}`], [...create, '--cpu', S], [...create, '--access', S], [...create, '--access-secret', S], [...create, '--access', 'public', '--access-secret', S], [...create, '--access', 'token', '--access-secret', `${S} `], [...create, '--region', S.repeat(9)],
    ['-ojson', 'app', '--secret', `FOO=${S}`, ...create.slice(1)], ['--o', 'app', '--secret', `FOO=${S}`, ...create.slice(1)], ['-ojson', '--secret', `FOO=${S}`, ...create], ['--output', S, 'app', 'list'], ['app', 'list', `-o=${S}`],
    [...c(), '--port', S], ['app', 'deploy', '.', '--app', `${S}_`], ['app', 'deploy', '.', '--dockerfile', S], ['app', 'env', 'app_1', '--set', S], ['app', 'set', 'app_1', '--access', S], ['app', 'set', 'app_1', '--access-secret', S], ['app', 'set', 'app_1', '--access', 'token', '--access-secret', `${S} `], ['app', 'list', `--quiet=${S}`, S],
  ];
  const now = await outcomes(lines);
  expect(lines.map((_, i) => [i, now[i]!.did.startsWith('1 | '), now[i]!.err.includes(S)])).toEqual(lines.map((_, i) => [i, true, false]));
}, 120_000);
