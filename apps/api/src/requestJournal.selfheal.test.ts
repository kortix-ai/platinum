// THE JOURNAL HANDLE MUST OUTLIVE ITS FILE. `requestJournal()` is a
// process-lifetime singleton, and capture is fail-closed: a raised error is a
// 503 on a request the sandbox already served. So a handle that goes bad and
// STAYS bad is not a metering gap, it is a serving outage — every proxied
// request on this colour 503s until someone restarts it, and both colours share
// /var/lib/platinum, so one directory event takes down both.
//
// Measured on macOS before the fix, with the journal file removed under a live
// process: 20/20 requests 503'd, and stayed 503 even after a valid journal was
// restored at the same path.
//
// The faults here are injected through the handle rather than the filesystem, on
// purpose. `chmod` proves nothing when the test runs as root (it does, on CI),
// and unlinking an open SQLite file is platform-divergent: Linux keeps serving
// the live inode, macOS poisons it. Closing the handle is the one thing that
// means "dead handle" identically everywhere.
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestJournal, withJournal } from './requestJournal';

const dir = mkdtempSync(join(tmpdir(), 'request-journal-selfheal-'));
process.env.PT_REQUEST_METER_PATH = join(dir, 'journal.sqlite');
const capture = (sbx = 'sbx_heal') =>
  withJournal(j => j.capture(sbx, 'org_heal', null, 7, true, true, new Date()));
const count = (sbx = 'sbx_heal') => withJournal(j => j.counts().get(sbx) ?? 0);

test('a dead journal handle is reopened, and nothing already captured is lost', () => {
  capture();
  expect(count()).toBe(1);

  requestJournal().db.close();                    // the handle is now worthless

  // Before the fix this threw here and on every later call for the life of the
  // process. The file is intact, so the earlier capture must still be there.
  expect(() => { capture(); capture(); }).not.toThrow();
  expect(count()).toBe(3);
});

test('a journal file that vanishes under a live process still serves', () => {
  const before = count();
  for (const s of ['', '-wal', '-shm']) { try { unlinkSync(process.env.PT_REQUEST_METER_PATH! + s); } catch {} }
  // Platform-divergent by nature: Linux keeps the unlinked inode and loses
  // nothing, macOS faults and reopens onto a fresh file. Either is fine. What
  // must NOT happen is a throw, because that is a 503 on a served request.
  expect(() => capture()).not.toThrow();
  expect(count()).toBeGreaterThanOrEqual(1);
  expect(count()).toBeLessThanOrEqual(before + 1);
});

test('a write the database refuses is NOT laundered into a success by reopening', () => {
  const j = requestJournal();
  j.db.exec('PRAGMA query_only=ON');
  try {
    // A refusal must surface so the proxy fails closed, never serve unmetered.
    expect(() => capture()).toThrow();
  } finally { j.db.exec('PRAGMA query_only=OFF'); }
});

test('when the reopen itself cannot succeed, capture still fails closed', () => {
  // A state directory that cannot be recreated: its parent is a regular file, so
  // mkdir fails with ENOTDIR for root and mortal alike.
  const blocker = join(dir, 'not-a-directory');
  writeFileSync(blocker, 'x');
  const prev = process.env.PT_REQUEST_METER_PATH!;
  requestJournal().db.close();                    // force the reopen path
  process.env.PT_REQUEST_METER_PATH = join(blocker, 'journal.sqlite');
  try {
    expect(() => capture()).toThrow();            // never silently unmetered
  } finally {
    process.env.PT_REQUEST_METER_PATH = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
