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
    [['--port', '80', '--port', '90'], '--port was given more than once'], [['--clear-volumes=false', '--clear-volumes=false'], 'more than once'], [['--quiet', '-q'], '-q was given more than once'],
    [['--port'], '--port needs a value'], [['--port', ''], '--port needs a value'], [['--port=', '80'], '--port needs a value'], [['--volume', 'a:/a', '--volume', ''], '--volume needs a value'],
    [['--name'], '--name needs a value'], [['--name', '--port', '80'], '--name needs a value'], [['--name', '--'], '--name needs a value'],
    [['--clear-volumes=yes'], '--clear-volumes is on or off'], [['--no-clear-volumes=true'], '--no-clear-volumes takes no value'], [['--clear-volumes', 'yes'], 'only ID is expected'],
    [['-qv', 'a:/a'], 'write -v on its own'], [['-vq', 'a:/a'], 'write -v on its own'], [['-va:/a'], 'write -v on its own'], [['-ojson'], 'write -o on its own'], [['-qx'], 'unknown flag -x'], [['-qd=true'], '-d is on or off'],
    [['other'], 'only ID is expected'], [['--', 'other'], 'only ID is expected'],
  ] as const) expect(() => read(...words)).toThrow(says);
  expect(() => readFlags(DEFS, [])).toThrow('ID is missing');
  expect(() => readFlags({ run: { type: 'positional', required: false } }, [''])).toThrow('RUN is missing');
  expect(() => readFlags({ port: { type: 'string', required: true } }, [])).toThrow('--port is missing');
});

test('a last positional that takes the rest gets every word, flags after -- included', () => {
  const defs = { id: { type: 'positional' }, command: { type: 'positional', rest: true }, cwd: { type: 'string' } };
  expect(readFlags(defs, ['app_1', '--cwd', '/srv', '--', 'ls', '-la', '--cwd='])).toEqual({ _: ['app_1', 'ls', '-la', '--cwd='], id: 'app_1', command: 'ls', cwd: '/srv' });
});

const GLOBALS = { profile: { type: 'string' }, quiet: { type: 'boolean', alias: 'q' } };
const TOP: any = { subCommands: {
  list: { args: GLOBALS }, deploy: { args: { ...GLOBALS, id: { type: 'positional' }, wait: { type: 'boolean' } } },
  exec: { args: { ...GLOBALS, id: { type: 'positional' }, command: { type: 'positional', rest: true } } }, domain: { subCommands: { rm: { args: GLOBALS } } },
} };
const line = (...words: string[]) => { const t = readCommand(words, 'app', TOP, ['sandbox', 'app'], GLOBALS); return t && { path: t.path.slice(2).join(' '), ...(t.args ? { args: t.args } : t.badToken ? { bad: t.badToken } : { usage: true }) }; };

test('a line names one command: flags of every command go before app or after the command', () => {
  expect(line('--profile', 'deploy', 'app', 'list')).toEqual({ path: 'list', args: { _: [], profile: 'deploy' } });
  expect(line('-q', 'app', 'deploy', 'a', '--profile', 'p')).toEqual({ path: 'deploy', args: { _: ['a'], id: 'a', quiet: true, profile: 'p' } });
  expect(line('app', 'domain', 'rm')).toEqual({ path: 'domain rm', args: { _: [] } });
  for (const [words, says] of [
    [['app', '--profile', 'deploy', 'list'], '--profile is in the wrong place'], [['app', 'domain', '-q', 'rm'], '-q is in the wrong place'], [['app', '--', 'list'], '-- is in the wrong place'],
    [['--wait', 'app', 'deploy', 'a'], '--wait is in the wrong place'], [['--wait', 'x', 'app', 'deploy', 'a'], '--wait is in the wrong place'], [['-q', 'true', 'app', 'list'], 'a word is in the wrong place'], [['-q', 'app', 'deploy', 'true', 'a'], 'only ID is expected'], [['--Profile=p', 'app', 'list'], '--Profile is in the wrong place'], [['--profile', 'a', 'app', 'list', '--profile', 'b'], '--profile was given more than once'],
  ] as const) expect(() => line(...words)).toThrow(says);
});

test('a line for another command is left alone', () => {
  for (const words of [[], ['sandbox', 'list'], ['--profile', 'app', 'sandbox', 'list'], ['--wait', 'sandbox', 'app'], ['vol', 'cp', 'app'], ['--', 'app', 'list'], ['-q']]) expect([words, line(...words)]).toEqual([words, null]);
});

test('usage is shown for --help and for no command; after -- it is the words of a command that passes them on', () => {
  for (const words of [['app'], ['app', '--help'], ['app', '--help', 'deploy'], ['--help', 'app', 'deploy'], ['app', 'deploy', 'a', '--', '-h'], ['app', 'deploy', '--bogus', '-h'], ['app', '--profile', 'p', 'deploy', '--help'], ['app', '--bogus', 'x', '--help']]) expect([words, line(...words)?.usage]).toEqual([words, true]);
  expect(line('app', 'exec', 'a', '--', 'ls', '--help')).toEqual({ path: 'exec', args: { _: ['a', 'ls', '--help'], id: 'a', command: 'ls' } });
  expect(line('app', 'deplpy')).toEqual({ path: '', bad: 'deplpy' }); expect(line('app', 'constructor')).toEqual({ path: '', bad: 'constructor' });
});
