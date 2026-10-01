import { expect, test } from 'bun:test';
import pkg from '../package.json';
import { VERSION } from '../src/version';

test('the CLI reports the version in its manifest', () => {
  expect(VERSION).toBe(pkg.version);
});
