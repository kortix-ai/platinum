import { expect, test } from 'bun:test';
import { normalizeFilesPath } from './paths';
import { sfsHeadCommit, sfsSizeAt, type SfsHistory } from './sharedfsHistory';
import type { SfsFiles } from './sharedfsFiles';
import { VolConflict } from './volConflict';

test('the files API takes a relative path as below the volume root', () => {
  expect(normalizeFilesPath('stems/x.wav')).toBe('stems/x.wav');
  expect(normalizeFilesPath('/stems/x.wav')).toBe('stems/x.wav');
  expect(normalizeFilesPath('./stems//x.wav')).toBe('stems/x.wav');
  expect(() => normalizeFilesPath('../x')).toThrow('escapes');
  expect(() => normalizeFilesPath('')).toThrow('required');
});

test('a commit without recorded sizes is measured once from a listing as of its stamp', async () => {
  let calls = 0;
  const files = {
    async list(_v: string, q: { at?: string }) {
      calls++;
      expect(q.at).toBe('0000000000000000002a');
      return {
        stamp: q.at!, next_cursor: null,
        entries: [
          { path: '/d', type: 'dir', size: 0 }, { path: '/d/a', type: 'file', size: 10 },
          { path: '/b', type: 'file', size: 5 }, { path: '/l', type: 'symlink', size: 3 },
        ],
      };
    },
  } as unknown as SfsFiles;
  expect(await sfsSizeAt('vol_parity_unit', '0000000000000000002a', files)).toEqual({ files: 4, bytes: 15 });
  expect(await sfsSizeAt('vol_parity_unit', '0000000000000000002a', files)).toEqual({ files: 4, bytes: 15 });
  expect(calls).toBe(1);
  const big = { async list() { throw new VolConflict(413, 'too_many_entries', 'too many'); } } as unknown as SfsFiles;
  expect(await sfsSizeAt('vol_parity_big', '0000000000000000002a', big)).toBeNull();
});

test('the head commit is the newest stamp, at its earliest snapshot time', async () => {
  const h = {
    async snapshots() {
      return {
        head: '00000000000000000030',
        snapshots: [
          { name: 'api-1', stamp: '00000000000000000010', ns: 1_000_000_000_000 },
          { name: 'sync-2', stamp: '00000000000000000020', ns: 3_000_000_000_000 },
          { name: 'tag:v', stamp: '00000000000000000020', ns: 2_000_000_000_000 },
        ],
      };
    },
  } as unknown as SfsHistory;
  expect(await sfsHeadCommit({ id: 'v' }, h)).toEqual({ id: '00000000000000000020', at: new Date(2_000_000).toISOString() });
  const none = { async snapshots() { return { head: null, snapshots: [] }; } } as unknown as SfsHistory;
  expect(await sfsHeadCommit({ id: 'v' }, none)).toBeNull();
});
