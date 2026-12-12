// THE UNDO MUST NOT OUTLIVE THE CHUNKS IT RESTORES.
//
// An undo only re-checks that the memory manifest still HEADs; the chunks it
// names are gone once the trash purge has reached them. The purge's age floor
// is configurable (storage.cas_trash_purge_min_age_days), so the undo window
// has to shrink with it, or a row would be pointed at a purged RAM image.
import { describe, expect, test } from 'bun:test';
import { ARCHIVE_MEM_RESTORE_MAX_AGE_DAYS, archiveMemRestoreMaxAgeDays } from './archiveMemoryDrop';

describe('archiveMemRestoreMaxAgeDays', () => {
  test('at the default floor the window is the full 7 days', () => {
    expect(archiveMemRestoreMaxAgeDays(undefined, 7)).toBe(ARCHIVE_MEM_RESTORE_MAX_AGE_DAYS);
  });
  test('a shorter trash floor shortens the undo, even when more is asked for', () => {
    expect(archiveMemRestoreMaxAgeDays(undefined, 3)).toBe(3);
    expect(archiveMemRestoreMaxAgeDays(7, 3)).toBe(3);
  });
  test('a longer floor never widens it past 7 days', () => {
    expect(archiveMemRestoreMaxAgeDays(undefined, 30)).toBe(ARCHIVE_MEM_RESTORE_MAX_AGE_DAYS);
  });
  test('a smaller request is honoured, and an unreadable floor takes the shortest window', () => {
    expect(archiveMemRestoreMaxAgeDays(1, 7)).toBe(1);
    expect(archiveMemRestoreMaxAgeDays(undefined, NaN)).toBe(2);
  });
});
