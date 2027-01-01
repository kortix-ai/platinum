// The capture builder leaves Chromium's files in the guest page cache for the template image to
// keep (image.ts READ_CHROMIUM; the host keeps a browser template's page cache, seedBaker.ts
// keepsPageCache), so a restored browser's first Chromium start reads none of them from its disk.

import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROWSER_SUPERVISOR, BROWSER_TEMPLATE_BUILD, guestFiles } from './image';
import { TEMPLATE_ENTRYPOINT_MAX_GLOBAL } from '../api/templateSpecSteps';

const READ = 'cat /opt/chrome-for-testing/* /usr/local/bin/node >/dev/null 2>&1';

test('the builder reads Chromium in after its warm-up is dead and before it says it is ready', () => {
  // The supervisor sources its capture hold from the guest bundle (image.ts guestScripts): the
  // hold put back where it is sourced, and its kill scan is the supervisor's `kc` (KILL_CHROMIUM).
  expect(BROWSER_SUPERVISOR).toContain('. $R/hold.sh\n');
  const s = BROWSER_SUPERVISOR.replace('. $R/hold.sh\n', guestFiles(BROWSER_SUPERVISOR)['hold.sh']);
  const hold = s.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]');
  const read = s.indexOf(READ);
  const lastKill = s.lastIndexOf('\n  kc\n', read);
  const warmGone = s.indexOf('rm -rf /run/pt-browser/warm-profile');
  const ready = s.indexOf(': >/run/pt-browser/warm\n');
  const end = s.indexOf('\nfi\n', hold);
  expect(hold).toBeGreaterThan(0);
  // Inside the hold, so only the builder runs it: a cold boot has no CAPTURE_ENV, and a restored
  // guest resumes in the wait after the ready mark.
  expect(lastKill).toBeGreaterThan(hold);
  expect(warmGone).toBeGreaterThan(lastKill);
  expect(read).toBeGreaterThan(warmGone);
  expect(ready).toBeGreaterThan(read);
  expect(end).toBeGreaterThan(ready);
  expect(s.split(READ).length).toBe(2);
  expect(Buffer.byteLength(BROWSER_TEMPLATE_BUILD.entrypoint, 'utf8')).toBeLessThanOrEqual(TEMPLATE_ENTRYPOINT_MAX_GLOBAL);
});

test('the read takes every top-level file of the install and node, past its directories, and nothing under them', () => {
  // Both paths point into a temp dir: the real ones would read a whole binary on a machine that has it.
  const d = mkdtempSync(join(tmpdir(), 'chromium-install-'));
  try {
    const install = join(d, 'opt-chrome');
    const node = join(d, 'node');
    mkdirSync(join(install, 'locales'), { recursive: true });
    mkdirSync(join(install, 'WidevineCdm'));
    writeFileSync(join(install, 'chromium'), 'BINARY\n');
    writeFileSync(join(install, 'resources.pak'), 'PAK\n');
    writeFileSync(join(install, 'icudtl.dat'), 'ICU\n');
    writeFileSync(join(install, 'locales', 'de.pak'), 'LOCALE\n');
    writeFileSync(join(install, 'WidevineCdm', 'manifest.json'), 'WIDEVINE\n');
    writeFileSync(node, 'NODE\n');
    const out = join(d, 'read');
    const line = READ.replace('/opt/chrome-for-testing', install).replace('/usr/local/bin/node', node).replace('>/dev/null', `>${out}`);
    expect(line).not.toContain('/opt/chrome-for-testing');
    expect(line).not.toContain('/usr/local/bin/node');
    const r = Bun.spawnSync(['sh', '-c', `${line}; echo next`]);
    // A directory in the glob is an error for cat, which goes on to the next file; the hold goes on too.
    expect(r.stdout.toString()).toBe('next\n');
    const got = readFileSync(out, 'utf8');
    for (const want of ['BINARY', 'PAK', 'ICU', 'NODE']) expect(got).toContain(want);
    for (const not of ['LOCALE', 'WIDEVINE']) expect(got).not.toContain(not);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
