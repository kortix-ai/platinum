// The self-heal's alerting was exactly inverted, and prod proved it in one day.
//
// PROD 2026-09-02, /var/lib/platinum/cp-handover.json:
//
//   {"attempts":[1788335548217,1788350398577,1788352138631,
//                1788353938691,1788355678746,1788357658810]}
//
// Six handovers — 09:52, 14:00, 14:29, 14:59, 15:28, 16:01 — and six production
// Error pages, one per handover. Every one of them was the self-heal WORKING:
// the peer colour started, passed its health gate, bound :3000 alongside the old
// instance via SO_REUSEPORT, and the old one drained. No request was dropped.
//
// Then the sixth spent the last slot of MAX_PER_DAY, and the CP entered the one
// state decideHandover itself describes as "the leak has outrun this mitigation
// and must be escalated, not masked further" — and said NOTHING. That branch
// reached a console.log on a box nobody is tailing. cp.memory.pressure does not
// cover it either: decideMemoryLevel announces on level TRANSITIONS, so a CP
// already parked in its top band is silent.
//
// So the channel was loud for six non-events and silent for the only event.
//
// This file pins the corrected shape: a mitigation that is covering the problem
// reports 'warning'; the moment it can no longer cover it reports 'error'.

import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { announceHandover, announceBudgetExhausted, MAX_PER_DAY } from './selfHeal';

const GB = 1024 ** 3;
const LIMIT = 6 * GB;

// capabilityLost's transport is captureMessage, which no-ops unless
// observability is wired. Rather than stand up Sentry, capture at the console
// boundary and read the level off the call the module makes into it.
//
// The level is not observable from outside capabilityLost, so this asserts on
// the module's own source instead for the level, and on behaviour for the rest.
// Both matter: a test that only read the source would pass with the call site
// deleted, and one that only ran the function could not see the level at all.

let logged: string[] = [];
const realError = console.error;
beforeEach(() => { logged = []; console.error = (m?: any) => { logged.push(String(m)); }; });
afterEach(() => { console.error = realError; });

const src = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');

describe('a handover that WORKED must not wake anyone', () => {
  test('the routine handover passes level "warning" to capabilityLost', () => {
    // The five handovers below the cap on 2026-09-02. Each one is a success.
    const code = src('selfHeal.ts');
    const call = code.slice(code.indexOf('export function announceHandover'));
    expect(call).toContain("countLast24h >= MAX_PER_DAY ? 'error' : 'warning'");
  });

  test('it is still ANNOUNCED — silence would be the opposite mistake', () => {
    // Downgrading the level must not remove the record. The frequency is the
    // health metric for the leak, and a number nobody can see is not a metric.
    announceHandover({
      usedBytes: 3.06 * GB, limitBytes: LIMIT, triggerBytes: 3 * GB,
      reason: 'rss 3.06 GB at or above the 3.00 GB handover line for 2 consecutive samples',
      countLast24h: 1, uptimeMs: 40 * 60_000,
    });
    expect(logged.join('\n')).toContain('[capability-lost] cp.memory.handover');
  });

  test('the count rides along, because the count is what is actually watched', () => {
    announceHandover({
      usedBytes: 3.01 * GB, limitBytes: LIMIT, triggerBytes: 3 * GB,
      reason: 'x', countLast24h: 4, uptimeMs: 40 * 60_000,
    });
    expect(logged.join('\n')).toContain(`Handovers in the last 24h: 4 of ${MAX_PER_DAY}`);
  });
});

describe('the handover that spends the LAST slot pages', () => {
  test('at the cap the level flips to error', () => {
    const code = src('selfHeal.ts');
    // The predicate is >= rather than ===: a state file restored from a
    // longer window, or a cap lowered by config, must not sail past the
    // escalation because it never landed on the exact number.
    expect(code).toContain('countLast24h >= MAX_PER_DAY');
    expect(code).not.toContain('countLast24h === MAX_PER_DAY');
  });

  test('and it says so in the payload, so the alert can be queried on it', () => {
    announceHandover({
      usedBytes: 3.06 * GB, limitBytes: LIMIT, triggerBytes: 3 * GB,
      reason: 'x', countLast24h: MAX_PER_DAY, uptimeMs: 40 * 60_000,
    });
    const code = src('selfHeal.ts');
    expect(code).toContain('budgetExhausted: countLast24h >= MAX_PER_DAY');
  });
});

describe('the state that had no alert at all', () => {
  test('announceBudgetExhausted exists and reports at the default error level', () => {
    announceBudgetExhausted({
      usedBytes: 3.4 * GB, limitBytes: LIMIT, triggerBytes: 3 * GB,
      reason: `6 handovers in the last 24h, at the cap of ${MAX_PER_DAY}`,
      countLast24h: 6,
    });
    const line = logged.join('\n');
    expect(line).toContain('[capability-lost] cp.memory.selfheal_exhausted');
    // No 4th argument to capabilityLost → 'error'. Asserted on the source
    // because the level is not visible from here.
    const code = src('selfHeal.ts');
    const fn = code.slice(code.indexOf('export function announceBudgetExhausted'));
    expect(fn).not.toContain("'warning'");
  });

  test('it is a DIFFERENT fingerprint from the handover alert', () => {
    // "the CP replaced itself" and "the CP can no longer replace itself" are
    // different pages with different actions. Sharing a fingerprint would let
    // the frequent one bury the rare one — which is how this got missed.
    announceBudgetExhausted({
      usedBytes: 3.4 * GB, limitBytes: LIMIT, triggerBytes: 3 * GB,
      reason: 'x', countLast24h: 6,
    });
    expect(logged.join('\n')).not.toContain('cp.memory.handover:');
  });

  test('it names the consequence, not just the condition', () => {
    // Written for someone woken at 03:00 with no context: what is off, what
    // happens now, and that nothing is down yet.
    announceBudgetExhausted({
      usedBytes: 3.4 * GB, limitBytes: LIMIT, triggerBytes: 3 * GB,
      reason: 'x', countLast24h: 6,
    });
    const line = logged.join('\n');
    expect(line).toContain('OOM');
    expect(line).toContain('DROPPED');
    expect(line).toContain('Nothing is down right now');
  });
});

describe('the wiring', () => {
  test('memoryWatch raises the exhausted alert from the refusal branch', () => {
    // The functions above would pass every test in this file with the call site
    // never added. Pin that the branch which used to only console.log now also
    // escalates, and that it is gated on exhaustion rather than on any refusal:
    // "a handover is already running" and the 15-minute interval are transient
    // and clear on their own, and paging for those would rebuild the storm.
    const code = src('memoryWatch.ts');
    expect(code).toContain('announceBudgetExhausted({');
    expect(code).toContain('recentAttempts.length >= MAX_PER_DAY');
  });

  test('and rate-limits it, because the condition is HELD, not momentary', () => {
    // The branch runs on every 30 s sample and the condition can hold for hours.
    const code = src('memoryWatch.ts');
    expect(code).toContain('lastBudgetAlertAt');
    expect(code).toContain('BUDGET_ALERT_INTERVAL_MS');
  });

  test('the first one is immediate — a held condition must not wait an hour', () => {
    const code = src('memoryWatch.ts');
    expect(code).toContain('let lastBudgetAlertAt = 0;');
  });
});

describe('capabilityLost still defaults to paging', () => {
  test('every existing caller is unchanged', () => {
    // The level is opt-in. A new degradation must be loud unless its author has
    // deliberately argued otherwise, so the default stays 'error' and the 19
    // call sites that predate this keep their behaviour.
    const code = src('capabilityLoss.ts');
    expect(code).toContain("level: 'error' | 'warning' = 'error'");
    expect(code).toContain('captureMessage(msg, level,');
  });

  test('a warning still reaches the journal', () => {
    // console.error is the floor for both levels: an operator grepping a box
    // for what happened must find them together.
    const code = src('capabilityLoss.ts');
    const body = code.slice(code.indexOf('export function capabilityLost'));
    expect(body).toContain('console.error(msg);');
  });
});
