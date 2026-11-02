import { expect, test } from 'bun:test';
import { pageCacheBytes } from './memoryWatch';

const MiB = 1024 ** 2;

// The control plane's cgroup at the 2026-10-29 22:39 handover, from memory.stat:
// 1.79 GB anon and 2.13 GB of file pages, the volume block sweep's spill files.
test('clean page cache is the file LRU pages, less dirty and writeback', () => {
  const stat = [
    `anon ${1793 * MiB}`, `file ${2126 * MiB}`, `kernel ${79 * MiB}`,
    `active_file ${1200 * MiB}`, `inactive_file ${926 * MiB}`,
    `file_dirty ${20 * MiB}`, `file_writeback ${6 * MiB}`, `shmem 0`,
  ].join('\n');
  expect(pageCacheBytes(stat)).toBe((1200 + 926 - 20 - 6) * MiB);
});

test('an unreadable or empty memory.stat counts no cache', () => {
  expect(pageCacheBytes('')).toBe(0);
  expect(pageCacheBytes('anon 5\nfile_dirty 9')).toBe(0);
});
