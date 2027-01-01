// Pasting a .env block into the env-variable editor (lib/dotenv.ts) turns it into rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { envPairsFrom, mergeEnvPairs, parseDotenv } from '../lib/dotenv';

test('KEY=value lines become pairs', () => {
  assert.deepEqual(parseDotenv('JAY=akddjdd\nVEIEKD=wkrjlr'), [
    { key: 'JAY', value: 'akddjdd' }, { key: 'VEIEKD', value: 'wkrjlr' },
  ]);
});

test('export, quotes, comments, blank lines and CRLF are handled', () => {
  assert.deepEqual(parseDotenv('# db\r\nexport A="x y"\r\n\r\nB=\'z\' # note\nC=1 # trailing\nD=a=b'), [
    { key: 'A', value: 'x y' }, { key: 'B', value: 'z' }, { key: 'C', value: '1' }, { key: 'D', value: 'a=b' },
  ]);
});

test('text that is not .env is left for a normal paste', () => {
  assert.equal(parseDotenv('sk-live-123'), null);
  assert.equal(parseDotenv('A=1\njust words'), null);
  assert.equal(parseDotenv('# only a comment'), null);
});

test('a paste fills the empty row, updates existing keys, and leaves one empty row', () => {
  const rows = [{ key: 'A', value: 'old' }, { key: '', value: '' }];
  const r = mergeEnvPairs(rows, 1, [{ key: 'A', value: 'new' }, { key: 'B', value: '2' }]);
  assert.deepEqual(r.rows, [{ key: 'A', value: 'new' }, { key: 'B', value: '2' }, { key: '', value: '' }]);
  assert.equal(r.added, 1);
  assert.equal(r.updated, 1);
});

test('a comment with quotes after a quoted value stays out of the value', () => {
  assert.deepEqual(parseDotenv('A="value" # user said "ok"\nB="say \\"hi\\""'), [
    { key: 'A', value: 'value' }, { key: 'B', value: 'say "hi"' },
  ]);
});

// The same table as the CLI's `--env-file` has (packages/cli/test/app-env-file.test.ts).
test('in double quotes \\n, \\" and \\\\ stand for a line break, a quote and a backslash, each read once; nothing else does', () => {
  const B = '\\';
  for (const [written, value] of [
    [`C:${B}${B}new`, `C:${B}new`], [`a${B}nb`, 'a\nb'], [`a${B}${B}${B}nb`, `a${B}\nb`], [`a${B}${B}${B}${B}nb`, `a${B}${B}nb`],
    [`say ${B}"hi${B}"`, 'say "hi"'], [`end${B}${B}`, `end${B}`], [`${B}${B}${B}"`, `${B}"`], [`${B}t${B}d${B}$`, `${B}t${B}d${B}$`],
  ] as const) assert.deepEqual(parseDotenv(`A="${written}"\nB=1`), [{ key: 'A', value }, { key: 'B', value: '1' }], written);
  const raw = `C:${B}${B}new${B}n`;
  assert.deepEqual(parseDotenv(`A='${raw}'\nB=${raw}`), [{ key: 'A', value: raw }, { key: 'B', value: raw }]);
});

test('a pasted key updates every duplicate row, so the value submitted (the last) is the pasted one', () => {
  const rows = [{ key: 'A', value: 'first' }, { key: 'A', value: 'last' }, { key: '', value: '' }];
  const r = mergeEnvPairs(rows, 2, [{ key: 'A', value: 'pasted' }]);
  assert.deepEqual(r.rows.filter(x => x.key === 'A').map(x => x.value), ['pasted', 'pasted']);
  assert.equal(r.updated, 1);
});

test('an unterminated quote is not .env', () => {
  assert.equal(parseDotenv('KEY="value'), null);
});

test('several KEY=value words on one line become pairs', () => {
  assert.deepEqual(parseDotenv('JAY=akddjdd VEIEKD=wkrjlr'), [
    { key: 'JAY', value: 'akddjdd' }, { key: 'VEIEKD', value: 'wkrjlr' },
  ]);
});

test('a one-line value with a plain word in it stays one pair', () => {
  assert.deepEqual(parseDotenv('NOTE=hello world'), [{ key: 'NOTE', value: 'hello world' }]);
  assert.deepEqual(parseDotenv('MSG="a b=c"'), [{ key: 'MSG', value: 'a b=c' }]);
});

test('a value field spreads only several pairs; a key field spreads any', () => {
  assert.equal(envPairsFrom('https://x.dev/?a=1', 'value'), null);
  assert.equal(envPairsFrom('A=1', 'value'), null);
  assert.deepEqual(envPairsFrom('A=1 B=2', 'value'), [{ key: 'A', value: '1' }, { key: 'B', value: '2' }]);
  assert.deepEqual(envPairsFrom('A=1', 'key'), [{ key: 'A', value: '1' }]);
  assert.equal(envPairsFrom('JUSTAKEY', 'key'), null);
});
