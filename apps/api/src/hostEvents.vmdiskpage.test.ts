// A per-KIND page window is right for a storm and wrong for a SIEGE.
//
// PROD, five days to 2026-09-02:
//
//   SELECT sandbox_id, count(*), min(usedPct), max(usedPct)
//     FROM host_events WHERE kind='vm_disk_pressure' …
//   → sbx_01M12R2XWZNZSJHTTF09Y279D1 | 71 | 86 | 100      (one row. one box.)
//
// Seventy-one events, all one sandbox, sitting between 86% and 100% for five
// days. In the same window the self-heal ran five times and freed 140 KB in
// total, two of those runs freeing nothing at all — because the disk is full of
// the TENANT's own data and freeTempSpaceInvm only sweeps /tmp.
//
// The reconciler emits per sandbox once an hour (dedupeWithinMinutes = 60) and
// the 5-minute per-kind capture window never binds at that cadence, so it paged
// roughly hourly, for days, with the same sentence. Better Stack's own rollup
// said it out loud: "10th occurrence of Error in production".
//
// The condition is real and stays an error — a guest at 100% is about to fail at
// everything it does. What changes is only WHO HEARS IT and HOW OFTEN, which is
// the same trade the host-agent makes for the frozen-capture refusal
// (capture_page_dedupe.go): keep the record, narrow the page, and key it so a
// DIFFERENT box, or a WORSE band on the same box, still pages immediately.

import { test, expect, describe, beforeEach } from 'bun:test';
import { shouldCapture, _resetCaptureWindows } from './hostEvents';

const HOUR = 3_600_000;
const SIEGE = 'sbx_01M12R2XWZNZSJHTTF09Y279D1';   // the real one
const OTHER = 'sbx_01OTHERBOXAAAAAAAAAAAAAAAAAA';

describe('the five-day siege that paged hourly', () => {
  beforeEach(() => _resetCaptureWindows());

  test('the first one pages — this is a real condition and must be heard', () => {
    expect(shouldCapture('vm_disk_pressure', 'error', 0, SIEGE, 'full').send).toBe(true);
  });

  test('and the next five days of it do not', () => {
    const t0 = Date.parse('2026-08-28T13:30:13Z');
    expect(shouldCapture('vm_disk_pressure', 'error', t0, SIEGE, 'full').send).toBe(true);
    let paged = 0;
    // The real cadence: once an hour, for the five days it actually ran.
    for (let h = 1; h <= 24 * 5; h++) {
      if (shouldCapture('vm_disk_pressure', 'error', t0 + h * HOUR, SIEGE, 'full').send) paged++;
    }
    // One per rolling 24h — enough to keep "still full" on the board, not 120.
    expect(paged).toBe(5);
  });

  test('the suppressed count still rides along, so the page says how held it is', () => {
    const t0 = 1_000_000;
    shouldCapture('vm_disk_pressure', 'error', t0, SIEGE, 'full');
    for (let h = 1; h <= 23; h++) shouldCapture('vm_disk_pressure', 'error', t0 + h * HOUR, SIEGE, 'full');
    const after = shouldCapture('vm_disk_pressure', 'error', t0 + 25 * HOUR, SIEGE, 'full');
    expect(after.send).toBe(true);
    expect(after.suppressed).toBe(23);
  });
});

describe('what a narrowed page must NOT hide', () => {
  beforeEach(() => _resetCaptureWindows());

  test('a SECOND box going critical pages immediately', () => {
    // The whole reason this is keyed per sandbox. A second box filling up is
    // news, and news the first box's open window must not swallow — the same
    // argument the host-agent's frozen-capture dedupe makes, and the same one
    // behind the sandbox_id fix in insertEvent's dedupe.
    const t0 = 2_000_000;
    expect(shouldCapture('vm_disk_pressure', 'error', t0, SIEGE, 'full').send).toBe(true);
    expect(shouldCapture('vm_disk_pressure', 'error', t0 + 60_000, OTHER, 'full').send).toBe(true);
  });

  test('a WORSE band on the same box pages immediately', () => {
    // 86% and 99% are different facts. The second says this is not stabilising,
    // and it is the one an operator would want to see.
    const t0 = 3_000_000;
    expect(shouldCapture('vm_disk_pressure', 'error', t0, SIEGE, 'high').send).toBe(true);
    expect(shouldCapture('vm_disk_pressure', 'error', t0 + 60_000, SIEGE, 'critical').send).toBe(true);
    expect(shouldCapture('vm_disk_pressure', 'error', t0 + 120_000, SIEGE, 'full').send).toBe(true);
  });

  test('but oscillating INSIDE a band does not re-page', () => {
    // A guest bouncing 97/98/99 is one fact. Keying on the raw integer would
    // page three times for it, which is the noise this is removing.
    const t0 = 4_000_000;
    expect(shouldCapture('vm_disk_pressure', 'error', t0, SIEGE, 'critical').send).toBe(true);
    expect(shouldCapture('vm_disk_pressure', 'error', t0 + 60_000, SIEGE, 'critical').send).toBe(false);
  });
});

describe('every other kind is untouched', () => {
  beforeEach(() => _resetCaptureWindows());

  test('the 5-minute per-kind storm collapse still works', () => {
    // 250 archive failures an hour must still collapse to one page carrying the
    // rate — that is the number that matters and the reason the window exists.
    const t0 = 5_000_000;
    expect(shouldCapture('cmd_failed', 'error', t0).send).toBe(true);
    let sent = 0;
    for (let i = 1; i <= 250; i++) if (shouldCapture('cmd_failed', 'error', t0 + i * 1000).send) sent++;
    expect(sent).toBe(0);
    expect(shouldCapture('cmd_failed', 'error', t0 + 6 * 60_000).send).toBe(true);
  });

  test('a per-kind kind is NOT split by sandbox — that would be the storm again', () => {
    // Passing a sandboxId must change nothing for a kind that is not in the
    // per-sandbox table. Otherwise 250 archive failures across 250 boxes become
    // 250 pages: the exact flood the window was built to stop.
    const t0 = 6_000_000;
    expect(shouldCapture('cmd_failed', 'error', t0, SIEGE).send).toBe(true);
    expect(shouldCapture('cmd_failed', 'error', t0 + 1000, OTHER).send).toBe(false);
    expect(shouldCapture('cmd_failed', 'error', t0 + 2000, null).send).toBe(false);
  });

  test('warn and info still never page, at any band', () => {
    // The WARNING band of this same kind (85-94%) is severity 'warn' and has
    // always been silent. Nothing here changes that.
    expect(shouldCapture('vm_disk_pressure', 'warn', 1000, SIEGE, 'high').send).toBe(false);
    expect(shouldCapture('host_recovered', 'info', 1000).send).toBe(false);
  });
});

describe('the record is not narrowed, only the page', () => {
  test('insertEvent still writes per sandbox once an hour', () => {
    // The lesson from the sandbox_id dedupe fix (2026-07-31) is that an
    // incomplete timeline is worse than a noisy one: "Alerts you can't trust to
    // be complete are worse than no alerts." So the ROW cadence is untouched —
    // reconciler.ts keeps dedupeWithinMinutes: 60 — and the events tab still
    // shows every hour of a siege. Only captureHostEvent is gated.
    const rec = Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
    return rec.then((code) => {
      const block = code.slice(code.indexOf("kind: 'vm_disk_pressure'"));
      expect(block.slice(0, 600)).toContain('dedupeWithinMinutes: 60');
    });
  });
});
