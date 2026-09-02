// A per-KIND page window is right for a storm and wrong for a SIEGE.
//
// PROD, the 7 days to 2026-09-02 — split by severity, because severity is what
// decides whether anything pages at all:
//
//   69 events  86-94%  warn   → never paged (shouldCapture drops warn)
//    1 event   95%     error  → paged, 2026-08-29
//    1 event   100%    error  → paged, 2026-09-02
//
// All 71 are one sandbox, sbx_01M12R2XWZNZSJHTTF09Y279D1, and in that window the
// in-guest self-heal ran five times and freed 140 KB in total, twice freeing
// nothing — the disk is full of the TENANT's own data and freeTempSpaceInvm only
// sweeps /tmp. The first version of this comment said "71 pages"; that was wrong
// and is corrected here, because a test that misstates its own evidence teaches
// the next reader to distrust the rest of it.
//
// WHAT ACTUALLY JUSTIFIES THE CHANGE is the case this particular window does not
// contain. The reconciler emits per sandbox once an hour (dedupeWithinMinutes =
// 60) and the 5-minute per-kind capture window never binds at that cadence, so a
// box that SITS at 96% pages hourly for as long as it sits there — ~168 times a
// week, every page carrying the sentence before it. This box spent most of the
// window at 91%, in the warn band, which is why the count is 2 and not 168.
// Better Stack's "10th occurrence of Error" rollup spans the issue's lifetime,
// which is longer than the 7-day host_events retention measured here.
//
// So against the 7 days above this change suppresses NOTHING: 95% and 100% are
// different bands and both still page. That is the honest bound on it, and the
// band test below is what makes it true rather than a happy accident.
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

describe('replaying the real 7 days, to pin the honest bound', () => {
  beforeEach(() => _resetCaptureWindows());

  test('the 69 warn events page zero times, before and after this change', () => {
    // 86-94% is the warn band and shouldCapture drops warn outright. None of
    // these ever reached anyone, which is most of why "71 pages" was wrong.
    let paged = 0;
    const t0 = Date.parse('2026-08-26T00:00:00Z');
    for (let h = 0; h < 69; h++) {
      if (shouldCapture('vm_disk_pressure', 'warn', t0 + h * HOUR, SIEGE, 'high').send) paged++;
    }
    expect(paged).toBe(0);
  });

  test('the two real error events BOTH still page — different bands, days apart', () => {
    // 2026-08-29 at 95% (critical) and 2026-09-02 at 100% (full). A change that
    // silenced the second would be hiding the box getting WORSE, which is the
    // one thing in this stream an operator can act on.
    _resetCaptureWindows();
    const aug29 = Date.parse('2026-08-29T18:45:45Z');
    const sep02 = Date.parse('2026-09-02T13:15:25Z');
    expect(shouldCapture('vm_disk_pressure', 'error', aug29, SIEGE, 'critical').send).toBe(true);
    expect(shouldCapture('vm_disk_pressure', 'error', sep02, SIEGE, 'full').send).toBe(true);
  });

  test('and they would page even inside one 24h window', () => {
    // The two real events are four days apart, so the window alone would have
    // let both through and this would prove nothing about the BAND key. Compress
    // them into one hour: the escalation must still be heard.
    _resetCaptureWindows();
    const t = 1_000_000;
    expect(shouldCapture('vm_disk_pressure', 'error', t, SIEGE, 'critical').send).toBe(true);
    expect(shouldCapture('vm_disk_pressure', 'error', t + HOUR, SIEGE, 'full').send).toBe(true);
  });

  test('the case it DOES suppress: a box parked in one band for a week', () => {
    // 168 hourly pages at a steady 96% become 7 — one per rolling day. This is
    // the whole justification, and it is not in the 7 days measured above.
    _resetCaptureWindows();
    const t0 = 2_000_000;
    let paged = 0;
    for (let h = 0; h < 168; h++) {
      if (shouldCapture('vm_disk_pressure', 'error', t0 + h * HOUR, SIEGE, 'critical').send) paged++;
    }
    expect(paged).toBe(7);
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
