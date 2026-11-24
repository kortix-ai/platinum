// Pasting a .env block into the env-variable editor (lib/dotenv.ts) turns it into rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeEnvPairs, parseDotenv } from '../lib/dotenv';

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
