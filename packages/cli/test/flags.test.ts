// The strict flag reader (src/flags.ts): what a command declares is what it takes.
import { expect, test } from 'bun:test';
import { readFlags } from '../src/flags';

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

test('whatever is not declared is refused', () => {
  for (const [words, says] of [
    [['--prot', '80'], 'unknown flag --prot'], [['-x'], 'unknown flag -x'], [['--v', 'a:/a'], 'unknown flag --v'], [['--no-port'], 'unknown flag --no-port'], [['--input'], 'unknown flag --input'],
    [['--port', '80', '--port', '90'], '--port was given more than once'], [['--clear-volumes=false', '--clear-volumes=false'], 'more than once'], [['--quiet', '-q'], '-q was given more than once'],
    [['--port'], '--port needs a value'], [['--port', ''], '--port needs a value'], [['--port=', '80'], '--port needs a value'], [['--volume', 'a:/a', '--volume', ''], '--volume needs a value'],
    [['--name'], '--name needs a value'], [['--name', '--port', '80'], '--name needs a value'], [['--name', '--'], '--name needs a value'],
    [['--clear-volumes=yes'], 'takes no value'], [['--no-clear-volumes=true'], 'takes no value'], [['--clear-volumes', 'false'], 'unexpected "false"'],
    [['-qv', 'a:/a'], '-qv: write -v on its own'], [['-vq', 'a:/a'], 'write -v on its own'], [['-va:/a'], 'write -v on its own'], [['-ojson'], 'write -o on its own'], [['-qx'], 'unknown flag -x in -qx'],
    [['other'], 'unexpected "other"'], [['--', 'other'], 'unexpected "other"'],
  ] as const) expect(() => read(...words)).toThrow(says);
  expect(() => readFlags(DEFS, [])).toThrow('id is missing');
  expect(() => readFlags({ port: { type: 'string', required: true } }, [])).toThrow('--port is missing');
});

test('a last positional that takes the rest gets every word, flags after -- included', () => {
  const defs = { id: { type: 'positional' }, command: { type: 'positional', rest: true }, cwd: { type: 'string' } };
  expect(readFlags(defs, ['app_1', '--cwd', '/srv', '--', 'ls', '-la', '--cwd='])).toEqual({ _: ['app_1', 'ls', '-la', '--cwd='], id: 'app_1', command: 'ls', cwd: '/srv' });
});
