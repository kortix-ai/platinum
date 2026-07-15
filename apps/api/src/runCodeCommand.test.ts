import { describe, expect, test } from 'bun:test';
import { runCodeCommand } from './runCodeCommand';

describe('runCodeCommand', () => {
  test.each([
    ['python', 'python3', '-c'],
    ['node', 'node', '-e'],
    ['bash', 'bash', '-c'],
    ['sh', 'sh', '-c'],
  ] as const)('%s uses its documented interpreter', (lang, bin, flag) => {
    expect(runCodeCommand(lang, 'echo ok')).toEqual([bin, flag, 'echo ok']);
  });

  test('preserves the validated env argv prefix', () => {
    expect(runCodeCommand('sh', 'echo "$A"', ['env', '--', 'A=ok']))
      .toEqual(['env', '--', 'A=ok', 'sh', '-c', 'echo "$A"']);
  });
});
