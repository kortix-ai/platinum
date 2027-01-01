// run-code on a template without the interpreter (pt-base has no node) answered exit 127 and no `error`
// whenever the sandbox had env vars: env(1) runs first and prints "env: 'node': No such file or directory",
// and the detection required an empty stderr. Found by the docs E2E on Dev (2026-11-27).
import { expect, test } from 'bun:test';
import { interpreterMissingStderr } from './sandboxes';

test('empty stderr is a missing interpreter (the guest exec failed)', () => {
  expect(interpreterMissingStderr('', 'node')).toBe(true);
  expect(interpreterMissingStderr('  \n', 'python3')).toBe(true);
});

test("env(1)'s one line about the interpreter is a missing interpreter", () => {
  expect(interpreterMissingStderr("env: 'node': No such file or directory\n", 'node')).toBe(true);
  expect(interpreterMissingStderr('/usr/bin/env: ‘python3’: No such file or directory', 'python3')).toBe(true);
  expect(interpreterMissingStderr('env: bash: No such file or directory', 'bash')).toBe(true);
});

test('anything a script printed is not', () => {
  expect(interpreterMissingStderr("env: 'nodejs': No such file or directory", 'node')).toBe(false);
  expect(interpreterMissingStderr("env: 'node': No such file or directory\nmore", 'node')).toBe(false);
  expect(interpreterMissingStderr('sh: 1: foo: not found', 'bash')).toBe(false);
  expect(interpreterMissingStderr('Traceback (most recent call last):', 'python3')).toBe(false);
});
