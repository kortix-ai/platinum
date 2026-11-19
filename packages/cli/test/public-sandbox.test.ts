import { describe, expect, test } from 'bun:test';
import { publicSandbox } from '../src/commands/sandbox';

describe('publicSandbox memory_saved', () => {
  test('a stop that saved memory says so', () => {
    expect(publicSandbox({ id: 'sbx_1', state: 'stopped', memory_saved: true }).memory_saved).toBe(true);
  });
  test('a disk-only stop says false, never hides it', () => {
    expect(publicSandbox({ id: 'sbx_1', state: 'stopped', memory_saved: false }).memory_saved).toBe(false);
  });
  test('unknown (null) or a running sandbox keeps the view unchanged', () => {
    expect('memory_saved' in publicSandbox({ id: 'sbx_1', state: 'stopped', memory_saved: null })).toBe(false);
    expect('memory_saved' in publicSandbox({ id: 'sbx_1', state: 'running' })).toBe(false);
  });
});
