// `pt vol` operand parsing: a misread `:ro` mounts read-write, and a misread
// NAME:/path sends a local file somewhere else. Both are table-driven here.
import { describe, test, expect } from 'bun:test';
import { parseRemote, parseVolumeFlag } from '../src/commands/volume';
import { execCommand } from '../src/commands/sandbox';

describe('parseRemote', () => {
  const cases: Array<[string, unknown]> = [
    ['data:/a/b.txt', { volume: 'data', path: '/a/b.txt' }],
    ['data:', { volume: 'data', path: '/' }],
    ['data:/a/../b', { volume: 'data', path: '/b' }],
    ['vol_01J0000000000000000000000A:/x', { volume: 'vol_01J0000000000000000000000A', path: '/x' }],
    ['./data:/a', null],
    ['/tmp/x', null],
    ['data', null],
    ['C:\\Users\\x', null],
  ];
  for (const [input, want] of cases) test(input, () => expect(parseRemote(input)).toEqual(want as any));
});

describe('parseVolumeFlag', () => {
  const cases: Array<[string, string | undefined, unknown]> = [
    ['data:/data', undefined, { path: '/data', mount: { volume: 'data', read_only: false, subdir: '' } }],
    ['data:/data:ro', undefined, { path: '/data', mount: { volume: 'data', read_only: true, subdir: '' } }],
    ['data:/d:ro:subdir=/u/42', undefined, { path: '/d', mount: { volume: 'data', read_only: true, subdir: '/u/42' } }],
    ['data', '/mnt', { path: '/mnt/data', mount: { volume: 'data', read_only: false, subdir: '' } }],
    ['data:ro', '/mnt', { path: '/mnt/data', mount: { volume: 'data', read_only: true, subdir: '' } }],
    ['data:/d:share=node', undefined, { path: '/d', mount: { volume: 'data', read_only: false, subdir: '', share: 'node' } }],
    ['data:/d:ro:share=private:subdir=/u', undefined, { path: '/d', mount: { volume: 'data', read_only: true, subdir: '/u', share: 'private' } }],
    ['data:/d:share=node:fallback=refuse', undefined, { path: '/d', mount: { volume: 'data', read_only: false, subdir: '', share: 'node', share_fallback: 'refuse' } }],
    ['drive:/drives/company:subdir=/Company:optional', undefined, { path: '/drives/company', mount: { volume: 'drive', read_only: false, subdir: '/Company', required: false } }],
  ];
  for (const [input, root, want] of cases) test(input, () => expect(parseVolumeFlag(input, root)).toEqual(want as any));
  for (const bad of ['data', 'data:/d:rx', 'data:/d:subdir=rel', '../x:/d', 'data:/d:share=cluster', 'data:/d:share=', 'data:/d:fallback=maybe', 'data:/d:optional=yes']) {
    test(`rejects ${bad}`, () => expect(() => parseVolumeFlag(bad)).toThrow());
  }
});

describe('sandbox exec operands', () => {
  const cases: Array<[string[], string]> = [
    [['sbx', 'echo hi | tr a-z A-Z'], 'echo hi | tr a-z A-Z'],   // one operand: a shell line, as written
    [['sbx', 'echo', 'hi', 'there'], 'echo hi there'],           // several: every word runs
    [['sbx', 'sh', '-c', 'echo a b'], "sh -c 'echo a b'"],
    [['sbx', 'printf', "it's"], "printf 'it'\\''s'"],
  ];
  for (const [argv, want] of cases) test(argv.slice(1).join(' '), () => expect(execCommand({ _: argv, command: argv[1] })).toBe(want));
});
