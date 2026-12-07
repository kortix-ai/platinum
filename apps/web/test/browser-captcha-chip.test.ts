// The CAPTCHA chip in the full-size view's address bar (app/dashboard/browser-view.ts captchaChip, drawn by
// BrowserView.tsx CaptchaChip): what the browser's newest solve (GET /v1/browsers/:id/captcha, solves[0]) shows
// for the shown tab, and how often the view reads it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CAPTCHA_AFTER_MOVE_MS, CAPTCHA_CHIP_TEXT, CAPTCHA_FRESH_MS, CAPTCHA_NEEDS_MS, CAPTCHA_PENDING_MAX_MS, CAPTCHA_PENDING_READ_MS,
  CAPTCHA_SOLVED_MS, captchaChip, captchaReadable, newestSolve,
} from '../app/dashboard/browser-view';

const now = Date.parse('2026-12-06T18:00:00Z');
const ago = (ms: number) => new Date(now - ms).toISOString();
const at = (o: Partial<{ host: string; seenAt: number; driving: boolean }> = {}) =>
  ({ now, host: 'www.google.com', seenAt: now, driving: false, ...o });
const solve = (status: string, more: object = {}) => ({ id: 'cap_1', status, host: 'www.google.com', created_at: ago(8000), settled_at: null, ...more });

test('a solve under way: "Solving CAPTCHA…" while it is pending, until the API would have given it up', () => {
  assert.equal(captchaChip(solve('pending'), at()), 'solving');
  assert.equal(captchaChip(solve('pending', { created_at: ago(CAPTCHA_PENDING_MAX_MS - 1000) }), at()), 'solving');
  assert.equal(captchaChip(solve('pending', { created_at: ago(CAPTCHA_PENDING_MAX_MS + 1000) }), at()), null);
  assert.equal(CAPTCHA_CHIP_TEXT.solving, 'Solving CAPTCHA…');
});

test('solved (by the solver, or passed by waiting): "CAPTCHA solved" for 3 s from when the view saw it, and only news', () => {
  for (const s of ['solved', 'passed']) {
    const done = solve(s, { settled_at: ago(1000) });
    assert.equal(captchaChip(done, at({ seenAt: now })), 'solved', s);
    assert.equal(captchaChip(done, at({ seenAt: now - (CAPTCHA_SOLVED_MS - 100) })), 'solved', s);
    assert.equal(captchaChip(done, at({ seenAt: now - CAPTCHA_SOLVED_MS })), null, s);
  }
  assert.equal(CAPTCHA_SOLVED_MS, 3000);
  // A view opened long after the solve does not flash it.
  assert.equal(captchaChip(solve('solved', { settled_at: ago(CAPTCHA_FRESH_MS + 1000) }), at()), null);
  assert.equal(CAPTCHA_CHIP_TEXT.solved, 'CAPTCHA solved');
});

test('failed: "CAPTCHA needs you" for two minutes, not while the person already drives', () => {
  const failed = solve('failed', { code: 'captcha_unsolvable', settled_at: ago(5000) });
  assert.equal(captchaChip(failed, at()), 'needs');
  assert.equal(captchaChip(failed, at({ driving: true })), null);
  assert.equal(captchaChip(solve('failed', { settled_at: ago(CAPTCHA_NEEDS_MS + 1000) }), at()), null);
  assert.equal(CAPTCHA_CHIP_TEXT.needs, 'CAPTCHA needs you');
});

test('the chip is the shown tab\'s: a solve on another site shows nothing; www and a port do not make another site', () => {
  const s = solve('pending', { host: 'www.google.com' });
  assert.equal(captchaChip(s, at({ host: 'example.com' })), null);
  assert.equal(captchaChip(s, at({ host: 'google.com' })), 'solving');
  assert.equal(captchaChip(s, at({ host: 'WWW.GOOGLE.COM:443' })), 'solving');
  // A solve without a host, or a tab without one, is not ruled out by it.
  assert.equal(captchaChip(solve('pending', { host: null }), at({ host: 'example.com' })), 'solving');
  assert.equal(captchaChip(null, at()), null);
  assert.equal(captchaChip(solve('weird'), at()), null);
});

test('what is read: a browser created with solving (auto or manual) has a report; its newest solve is solves[0]', () => {
  assert.equal(captchaReadable({ captcha: { solve: 'auto' } }), true);
  assert.equal(captchaReadable({ captcha: { solve: 'manual' } }), true);
  assert.equal(captchaReadable({ captcha: { solve: 'off' } }), false);
  assert.equal(captchaReadable({ captcha: null }), false);
  assert.equal(captchaReadable(null), false);
  const report = { settings: { solve: 'auto' }, totals: { solved: 1 }, solves: [{ id: 'cap_2', status: 'pending', host: 'a.example' }, { id: 'cap_1', status: 'solved' }] };
  assert.deepEqual(newestSolve(report), { id: 'cap_2', status: 'pending', host: 'a.example' });
  assert.equal(newestSolve({ solves: [] }), null);
  assert.equal(newestSolve({}), null);
  assert.equal(newestSolve(null), null);
});

test('the view reads the report with its own reads, once after the tabs move, and at its 2 s pace only while pending', () => {
  assert.equal(CAPTCHA_PENDING_READ_MS, 2000);
  // After the tabs move: reads spread over the agent's free wait (up to 10 s), never closer than 2 s apart.
  assert.deepEqual([...CAPTCHA_AFTER_MOVE_MS], [2500, 5000, 8000, 11_000]);
  for (let i = 1; i < CAPTCHA_AFTER_MOVE_MS.length; i++) assert.ok(CAPTCHA_AFTER_MOVE_MS[i] - CAPTCHA_AFTER_MOVE_MS[i - 1] >= CAPTCHA_PENDING_READ_MS);
  const view = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/BrowserView.tsx'), 'utf8');
  assert.match(view, /api\.get\(`\/v1\/browsers\/\$\{id\}\/captcha\?limit=1`, \{ quiet: true \}\)/);
  // No read unless the browser was created with solving and runs.
  assert.match(view, /const capOn = captchaReadable\(b\) && b\.status === 'running';/);
  // The view's own read tick (15 s live, 2 s while it changes state), not a clock of its own.
  assert.match(view, /useEffect\(\(\) => \{ if \(capOn\) readCaptcha\(\); \}, \[capOn, tick, readCaptcha\]\);/);
  assert.match(view, /const ts = CAPTCHA_AFTER_MOVE_MS\.map\(\(ms\) => setTimeout\(readCaptcha, ms\)\);\n    return \(\) => \{ for \(const t of ts\) clearTimeout\(t\); \};/);
  assert.match(view, /if \(!capOn \|\| !capPending\) return undefined;\n    const t = setInterval\(readCaptcha, CAPTCHA_PENDING_READ_MS\);/);
  // The only intervals in the view: its clock, its read tick, the frame size and the pending read.
  assert.equal((view.match(/setInterval\(/g) || []).length, 4);
  // "CAPTCHA needs you" is a button that takes control (take(): the same as "Take control").
  assert.match(view, /chip, chipTakes: canDrive && phase === 'live' && !hidden && controller !== 'other', onChip: \(\) => \{ void take\(\); \}/);
  assert.match(view, /h\('button', \{ type: 'button', className: 'bv-chip needs', disabled: !takes, onClick: onTake,/);
  // Hidden only while an address is typed: a focused bar (a New Tab focuses it) still shows it (Dev E2E, 12-06:
  // three views that never typed kept their bar focused and never showed the chip).
  assert.match(view, /h\('span', \{ className: 'bv-chips', role: 'status' \}, chip && !editing && h\(CaptchaChip,/);
  // Never a vendor's or the solver's name in what the person reads.
  assert.doesNotMatch(Object.values(CAPTCHA_CHIP_TEXT).join(' '), /recaptcha|hcaptcha|turnstile|cloudflare|google|solver/i);
});
