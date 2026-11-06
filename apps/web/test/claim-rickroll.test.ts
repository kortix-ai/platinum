// node:test like the other web tests.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isRickrolled } from '../lib/claim-rickroll';

const BEFORE = Date.parse('2026-11-06T18:00:00Z');
const AT_END = Date.parse('2026-11-07T00:00:00Z');

describe('the printed links joke', () => {
  it('plays on both printed links today', () => {
    assert.equal(isRickrolled('/G4J42', BEFORE), true);
    assert.equal(isRickrolled('/0X4E', BEFORE), true);
  });

  it('ends by itself at the deadline', () => {
    assert.equal(isRickrolled('/G4J42', AT_END - 1), true);
    assert.equal(isRickrolled('/G4J42', AT_END), false);
    assert.equal(isRickrolled('/0X4E', AT_END + 1), false);
  });

  it('touches nothing else on the site', () => {
    for (const path of ['/', '/pricing', '/G4J42/x', '/G4J4', '/TEST-CODE']) {
      assert.equal(isRickrolled(path, BEFORE), false);
    }
  });
});
