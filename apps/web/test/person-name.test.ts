// The forms ask for a first and a last name; the API stores one name.
// node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fullName } from '../lib/person-name';

test('first and last join into the one name the API stores', () => {
  assert.equal(fullName('Ada', 'Lovelace'), 'Ada Lovelace');
  assert.equal(fullName('  Ada ', ' Lovelace '), 'Ada Lovelace');
  assert.equal(fullName('Ada', ''), 'Ada');
  assert.equal(fullName('', 'Lovelace'), 'Lovelace');
  assert.equal(fullName(' ', ''), '');
});
