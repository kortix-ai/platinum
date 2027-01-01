// The strict flag reader (src/flags.ts): what a command declares is what it takes.
import { expect, test } from 'bun:test';
import { readCommand, readFlags } from '../src/flags';

const DEFS = {
  id: { type: 'positional', required: true },
  output: { type: 'string', alias: 'o' }, quiet: { type: 'boolean', alias: 'q' }, 'no-input': { type: 'boolean' }, debug: { type: 'boolean', alias: 'd' },
  name: { type: 'string', empty: true }, port: { type: 'string' }, 'health-path': { type: 'string' },
  volume: { type: 'string', alias: 'v', repeatable: true }, 'clear-volumes': { type: 'boolean' },
};
const read = (...words: string[]) => { const { _, id, ...flags } = readFlags(DEFS, ['app_1', ...words]); return flags; };

test('every spelling of a declared flag reads the same', () => {
  expect(read('--port', '80')).toEqual({ port: '80' });
  expect(read('--port=80')).toEqual({ port: '80' });
  expect(read('--healthPath', '/up')).toEqual({ 'health-path': '/up' });
  expect(read('-qd', '-o', 'json')).toEqual({ quiet: true, debug: true, output: 'json' });
  expect(read('--no-input')).toEqual({ 'no-input': true });
  expect(read('--clear-volumes')).toEqual({ 'clear-volumes': true });
  expect(read('--clear-volumes=true')).toEqual({ 'clear-volumes': true });
  expect(read('--clear-volumes=false')).toEqual({ 'clear-volumes': false });
  expect(read('--no-clear-volumes')).toEqual({ 'clear-volumes': false });
  expect(read('--name', 'a=b', '--port=-1')).toEqual({ name: 'a=b', port: '-1' });
});

test('the last letter of a group can take a value', () => {
  expect(read('-qo', 'json')).toEqual({ quiet: true, output: 'json' });
  expect(read('-qdo=json', '--port', '80')).toEqual({ quiet: true, debug: true, output: 'json', port: '80' });
  expect(read('-qv', 'a:/a', '-v', 'b:/b')).toEqual({ quiet: true, volume: ['a:/a', 'b:/b'] });
  for (const [words, says] of [[['-qo'], '-o needs a value'], [['-qo', '--port', '80'], '-o needs a value'], [['-oq', 'json'], 'write -o on its own'], [['-vo', 'json'], 'write -v on its own'], [['-xo', 'json'], 'unknown flag -x'], [['-o', 'json', '-qo', 'yaml'], '-o was given more than once']] as const) expect(() => read(...words)).toThrow(says);
});

test('of a flag and its negation the last one counts', () => {
  expect(read('--clear-volumes', '--no-clear-volumes')).toEqual({ 'clear-volumes': false });
  expect(read('--no-clear-volumes', '--clear-volumes')).toEqual({ 'clear-volumes': true });
  expect(read('-q', '--no-quiet')).toEqual({ quiet: false });
});

test('the same thing said twice is said once; a repeatable flag still keeps both', () => {
  expect(read('-q', '--quiet', '-qd', '-q')).toEqual({ quiet: true, debug: true });
  expect(read('--clear-volumes=false', '--clear-volumes', 'false')).toEqual({ 'clear-volumes': false });
  expect(read('--no-clear-volumes', '--no-clear-volumes')).toEqual({ 'clear-volumes': false });
  expect(read('--port', '80', '--port=80', '-o', 'json', '-qo', 'json')).toEqual({ port: '80', output: 'json', quiet: true });
  expect(read('--name', '', '--name=')).toEqual({ name: '' });
  expect(read('-v', 'a:/a', '-v', 'a:/a')).toEqual({ volume: ['a:/a', 'a:/a'] });
  for (const words of [['--port', '80', '--port', '080'], ['--name', '', '--name', 'x'], ['--clear-volumes', '--clear-volumes=false'], ['--port', '80', '--port', '80', '--port', '90']]) expect(() => read(...words)).toThrow('was given more than once');
});

test('a bare - is a value like any other', () => {
  expect(readFlags(DEFS, ['-'])).toEqual({ _: ['-'], id: '-' });
  expect(read('--name', '-', '-o', '-')).toEqual({ name: '-', output: '-' });
});

test('a repeatable flag keeps every value, whichever way each was written', () => {
  expect(read('-v', 'a:/a', '--volume', 'b:/b', '--volume=c:/c', '-v=d:/d')).toEqual({ volume: ['a:/a', 'b:/b', 'c:/c', 'd:/d'] });
  expect(read('-v', 'a:/a')).toEqual({ volume: ['a:/a'] });
});

test('empty is a value only where the flag says so', () => {
  expect(read('--name', '')).toEqual({ name: '' });
  expect(read('--name=')).toEqual({ name: '' });
});

test('an on/off flag takes true or false, written on it or after it, and no other word', () => {
  expect(read('--clear-volumes', 'false')).toEqual({ 'clear-volumes': false });
  expect(readFlags(DEFS, ['--quiet', 'true', 'app_1'])).toEqual({ _: ['app_1'], id: 'app_1', quiet: true });
  expect(readFlags(DEFS, ['--quiet', 'app_1'])).toEqual({ _: ['app_1'], id: 'app_1', quiet: true });
});

test('whatever is not declared is refused', () => {
  for (const [words, says] of [
    [['--prot', '80'], 'unknown flag --prot'], [['-x'], 'unknown flag -x'], [['--v', 'a:/a'], 'unknown flag --v'], [['--no-port'], 'unknown flag --no-port'], [['--input'], 'unknown flag --input'],
    [['--no-q'], 'unknown flag --no-q'], [['--no-no-input'], 'unknown flag --no-no-input'],
    [['--port', '80', '--port', '90'], '--port was given more than once'], [['-q', '--quiet=false'], '--quiet was given more than once'],
    [['--port'], '--port needs a value'], [['--port', ''], '--port needs a value'], [['--port=', '80'], '--port needs a value'], [['--volume', 'a:/a', '--volume', ''], '--volume needs a value'],
    [['--name'], '--name needs a value'], [['--name', '--port', '80'], '--name needs a value'], [['--name', '--'], '--name needs a value'],
    [['--clear-volumes=yes'], '--clear-volumes is on or off'], [['--no-clear-volumes=true'], '--no-clear-volumes takes no value'], [['--clear-volumes', 'yes'], 'only ID is expected'],
    [['-vq', 'a:/a'], 'write -v on its own'], [['-va:/a'], 'write -v on its own'], [['-ojson'], 'write -o on its own'], [['-qx'], 'unknown flag -x'], [['-qd=true'], '-d is on or off'],
    [['other'], 'only ID is expected'], [['--', 'other'], 'only ID is expected'],
  ] as const) expect(() => read(...words)).toThrow(says);
  expect(() => readFlags(DEFS, [])).toThrow('ID is missing');
  expect(() => readFlags({ port: { type: 'string', required: true } }, [])).toThrow('--port is missing');
});

test('a last positional that takes the rest gets every word, flags after -- included', () => {
  const defs = { id: { type: 'positional' }, command: { type: 'positional', rest: true }, cwd: { type: 'string' } };
  expect(readFlags(defs, ['app_1', '--cwd', '/srv', '--', 'ls', '-la', '--cwd='])).toEqual({ _: ['app_1', 'ls', '-la', '--cwd='], id: 'app_1', command: 'ls', cwd: '/srv' });
});

const GLOBALS = { profile: { type: 'string' }, 'api-url': { type: 'string' }, 'no-input': { type: 'boolean' }, quiet: { type: 'boolean', alias: 'q' }, debug: { type: 'boolean', alias: 'd' }, output: { type: 'string', alias: 'o' } };
const TOP: any = { subCommands: {
  list: { args: GLOBALS }, deploy: { args: { ...GLOBALS, id: { type: 'positional' }, wait: { type: 'boolean' } } },
  exec: { args: { ...GLOBALS, id: { type: 'positional' }, command: { type: 'positional', rest: true } } }, domain: { subCommands: { rm: { args: GLOBALS } } },
} };
const line = (...words: string[]) => { const t = readCommand(words, 'app', TOP, ['sandbox', 'app'], GLOBALS); return t && { path: t.path.slice(2).join(' '), ...(t.args ? { args: t.args } : t.badToken ? { bad: t.badToken } : { usage: true }) }; };

test('a line names one command: flags of every command go before app or after the command', () => {
  expect(line('--profile', 'deploy', 'app', 'list')).toEqual({ path: 'list', args: { _: [], profile: 'deploy' } });
  expect(line('-q', 'app', 'deploy', 'a', '--profile', 'p')).toEqual({ path: 'deploy', args: { _: ['a'], id: 'a', quiet: true, profile: 'p' } });
  expect(line('--no-quiet', '--apiUrl=http://x', 'app', 'list')).toEqual({ path: 'list', args: { _: [], quiet: false, 'api-url': 'http://x' } });
  expect(line('--quiet', 'app', 'list', '--no-quiet')).toEqual({ path: 'list', args: { _: [], quiet: false } });
  expect(line('--no-quiet', 'app', 'list', '-q')).toEqual({ path: 'list', args: { _: [], quiet: true } });
  expect(line('--no-quiet', 'app', 'list', '-q', '--no-quiet')).toEqual({ path: 'list', args: { _: [], quiet: false } });
  expect(line('-q', '--profile', 'p', 'app', 'list', '--quiet', '--profile=p')).toEqual({ path: 'list', args: { _: [], quiet: true, profile: 'p' } });
  expect(() => line('-q', 'app', 'list', '--quiet=false')).toThrow('--quiet was given more than once');
  expect(() => line('--profile', 'p', 'app', 'list', '--profile', 'q')).toThrow('--profile was given more than once');
  for (const words of [['--apiUrl', 'http://x', 'app', 'list'], ['--no-wait', 'app', 'deploy', 'a'], ['--no-no-input', 'app', 'list'], ['--no-profile', 'app', 'list']]) expect(() => line(...words)).toThrow('is in the wrong place');
  expect(line('app', 'domain', 'rm')).toEqual({ path: 'domain rm', args: { _: [] } });
  for (const [words, says] of [
    [['app', '--profile', 'deploy', 'list'], '--profile is in the wrong place'], [['app', 'domain', '-q', 'rm'], '-q is in the wrong place'], [['app', '--', 'list'], '-- is in the wrong place'],
    [['--wait', 'app', 'deploy', 'a'], '--wait is in the wrong place'], [['--wait', 'x', 'app', 'deploy', 'a'], '--wait is in the wrong place'], [['-q', 'true', 'app', 'list'], 'a word is in the wrong place'], [['-q', 'app', 'deploy', 'true', 'a'], 'only ID is expected'], [['--Profile=p', 'app', 'list'], '--Profile is in the wrong place'], [['--profile', 'a', 'app', 'list', '--profile', 'b'], '--profile was given more than once'],
  ] as const) expect(() => line(...words)).toThrow(says);
});

test('a group of short flags in front of app reads as it does after the command', () => {
  for (const group of [['-qd'], ['-qq'], ['-qo=json'], ['-qo', 'json'], ['-qdo', 'app'], ['-qo', 'deploy']]) {
    const front = line(...group, 'app', 'deploy', 'a');
    expect([group, front]).toEqual([group, line('app', 'deploy', 'a', ...group)]);
    expect(front).toMatchObject({ path: 'deploy', args: { id: 'a', quiet: true } });
  }
  // The word after a group of on/off flags is not their value, and the first one after app is not either.
  expect(line('-qd', 'app', 'deploy', 'false')).toEqual({ path: 'deploy', args: { _: ['false'], id: 'false', quiet: true, debug: true } });
  expect(() => line('-qd', 'false', 'app', 'list')).toThrow('a word is in the wrong place');
  expect(() => line('-qo', 'json', 'app', 'list', '-o', 'yaml')).toThrow('-o was given more than once');
  for (const [group, says] of [[['-oq', 'json'], 'write -o on its own'], [['-ojson'], 'write -o on its own'], [['-qo='], '-o needs a value'], [['-qd=true'], '-d is on or off'], [['-qx'], 'is in the wrong place'], [['-qw'], 'is in the wrong place']] as const) expect(() => line(...group, 'app', 'list')).toThrow(says);
  // A group that lacks its value takes the next word, as -o alone does: the line is not one of app.
  for (const o of ['-o', '-qo']) expect([line(o, 'app', 'list'), line(o, 'app', 'sandbox', 'list')]).toEqual([null, null]);
});

test('an empty word in the place of an argument is refused, not read as no argument', () => {
  const defs = { id: { type: 'positional', required: false }, command: { type: 'positional', required: false, rest: true } };
  expect(readFlags(defs, [])).toEqual({ _: [] });
  for (const [words, says] of [[[''], 'ID is empty'], [['--', ''], 'ID is empty'], [['a', ''], 'COMMAND is empty']] as const) expect(() => readFlags(defs, [...words])).toThrow(says);
  expect(() => readFlags(DEFS, [''])).toThrow('ID is empty');
  expect(readFlags(defs, ['a', 'printf', ''])._).toEqual(['a', 'printf', '']);
});

test('a line for another command is left alone', () => {
  for (const words of [[], ['sandbox', 'list'], ['--profile', 'app', 'sandbox', 'list'], ['--wait', 'sandbox', 'app'], ['vol', 'cp', 'app'], ['--', 'app', 'list'], ['-q']]) expect([words, line(...words)]).toEqual([words, null]);
});

test('usage is shown for --help and for no command; after -- it is the words of a command that passes them on', () => {
  for (const words of [['app'], ['app', '--help'], ['app', '--help', 'deploy'], ['--help', 'app', 'deploy'], ['app', 'deploy', 'a', '--', '-h'], ['app', 'deploy', '--bogus', '-h'], ['app', '--profile', 'p', 'deploy', '--help'], ['app', '--bogus', 'x', '--help']]) expect([words, line(...words)?.usage]).toEqual([words, true]);
  expect(line('app', 'exec', 'a', '--', 'ls', '--help')).toEqual({ path: 'exec', args: { _: ['a', 'ls', '--help'], id: 'a', command: 'ls' } });
  expect(line('app', 'deplpy')).toEqual({ path: '', bad: 'deplpy' }); expect(line('app', 'constructor')).toEqual({ path: '', bad: 'constructor' });
});
