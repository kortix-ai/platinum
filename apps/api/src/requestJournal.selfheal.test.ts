// THE JOURNAL HANDLE MUST OUTLIVE ITS FILE. `requestJournal()` is a
// process-lifetime singleton, and capture is fail-closed: a raised error is a
// 503 on a request the sandbox already served. So a handle that goes bad and
// stays bad is not a metering bug, it is a serving outage — every proxied
// request on this colour 503s until someone restarts it, and both colours share
// /var/lib/platinum, so one directory event takes down both.
//
// Measured before the fix: with the journal file removed under a live process,
// 20/20 requests returned 503 and stayed 503 even after a valid journal was
// restored at the same path. The reopen turns that into a blip.
//
// The narrowness is the point. A read-only database is SQLite REFUSING a write;
// reopening there would launder a refusal into a silent success and serve usage
// unmetered. Only I/O-class faults (the file went away, the image is unreadable)
// mean the handle itself is worthless.
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, unlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestJournal, withJournal } from './requestJournal';

const dir = mkdtempSync(join(tmpdir(), 'request-journal-selfheal-'));
process.env.PT_REQUEST_METER_PATH = join(dir, 'journal.sqlite');
const capture = () =>
  withJournal(j => j.capture('sbx_heal', 'org_heal', null, 7, true, true, new Date()));

test('a journal file that vanishes under a live process is reopened, not fatal forever', () => {
  capture();
  expect(withJournal(j => j.counts()).get('sbx_heal')).toBe(1);

  for (const s of ['', '-wal', '-shm']) { try { unlinkSync(process.env.PT_REQUEST_METER_PATH! + s); } catch {} }

  // Before the fix this threw `disk I/O error` here and on every later call.
  expect(() => { capture(); capture(); }).not.toThrow();
  expect(withJournal(j => j.counts()).get('sbx_heal')).toBe(2);
});

test('a write the database refuses is NOT laundered into a success by reopening', () => {
  const j = requestJournal();
  j.db.exec('PRAGMA query_only=ON');
  try {
    // A refusal must surface so the proxy fails closed, never serve unmetered.
    expect(() => capture()).toThrow();
  } finally { j.db.exec('PRAGMA query_only=OFF'); }
});

test('an unwritable state directory still fails closed after the reopen attempt', async () => {
  // Its own process: the singleton caches the first path it opened, so the
  // dead-disk case cannot be staged inside a process that already has a good one.
  const solo = mkdtempSync(join(tmpdir(), 'request-journal-dead-'));
  const child = Bun.spawn([process.execPath, '-e', `
    import { withJournal } from ${JSON.stringify(import.meta.dir + '/requestJournal.ts')};
    import { unlinkSync, chmodSync } from 'node:fs';
    const dir = process.argv[1];
    process.env.PT_REQUEST_METER_PATH = dir + '/journal.sqlite';
    const cap = () => withJournal(j => j.capture('s', 'o', null, 7, true, true, new Date()));
    cap();
    for (const s of ['', '-wal', '-shm']) { try { unlinkSync(process.env.PT_REQUEST_METER_PATH + s); } catch {} }
    chmodSync(dir, 0o500);
    try { cap(); console.log('SERVED-UNMETERED'); } catch { console.log('FAILED-CLOSED'); }
  `, solo], { stdout: 'pipe', stderr: 'pipe' });
  const out = (await new Response(child.stdout).text()).trim();
  chmodSync(solo, 0o700);
  rmSync(solo, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
  expect(out).toContain('FAILED-CLOSED');
});
