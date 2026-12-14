// Source guards for browsers.answer_at_restore (service.ts):
// - every create's exit check goes through one function, exitStep, with one options object built
//   once per create, so a change to how an exit is checked, moved or looked up (#4034's rotation,
//   #4059's host lookup) reaches the path before the answer and the path after it alike: applyProxy
//   is named nowhere in apps/api/src but its own module and exitStep (no alias, no second call);
// - a shutdown waits for the checks still running after their answer (server.ts gracefulShutdown);
// - the check after an early answer is capped below the guest's client hold, so a held client gets
//   the check's own 502, not the hold's 504;
// - the stranded-start reaper fails a browser only through failNeverReady, whose UPDATE requires
//   ready_at IS NULL (the proof destruction.ts's never-handed-out names).
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(import.meta.dir, '..');
const read = (p: string) => readFileSync(join(SRC, p), 'utf8');
/** Comment lines out: prose about a function is not a use of it. */
const code = (s: string) => s.split('\n').map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l)).join('\n');
const body = (s: string, head: string) => {
  const at = s.indexOf(head);
  expect(at, `${head} not found`).toBeGreaterThan(-1);
  return s.slice(at, s.indexOf('\n}\n', at));
};
const service = code(read('browsers/service.ts'));

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) tsFiles(p, out);
    else if (p.endsWith('.ts') && !p.includes('.test.')) out.push(p);
  }
  return out;
}

test('applyProxy is named only by its module and once inside exitStep: no alias, no other caller', () => {
  const users = tsFiles(SRC).filter((p) => /\bapplyProxy\b/.test(code(readFileSync(p, 'utf8')))).map((p) => relative(SRC, p)).sort();
  expect(users).toEqual(['browsers/proxy.ts', 'browsers/service.ts']);
  // In service.ts: the import, and the call in exitStep. An alias (`applyProxy as x`, `const x =
  // applyProxy`) or a second call would be a third mention.
  const mentions = [...service.matchAll(/\bapplyProxy\b/g)].map((m) => m.index!);
  expect(mentions.length).toBe(2);
  expect(service.slice(0, mentions[0])).toMatch(/import \{[^}]*$/);
  expect(service).not.toMatch(/applyProxy\s+as\b/);
  expect(body(service, 'async function exitStep(')).toContain('applyProxy(');
});

test('the exit options are built once per create and the same object reaches both paths', () => {
  expect([...service.matchAll(/\bexitOpts = \{/g)].length).toBe(1);
  // exitStep and every path into it take the whole object, never loose fields.
  expect(body(service, 'async function exitStep(')).toMatch(/opts: ExitOptions/);
  expect(body(service, 'async function setUpProxy(')).toMatch(/opts: ExitOptions/);
  expect(body(service, 'async function checkThenRelease(')).toMatch(/opts: ExitOptions/);
  // The create's steps (initialize runs them, initializeSteps holds them since #4034's abandon):
  // the restored and the waited path both reach setUpProxy through proxyStep, which adds the
  // profile's sticky-exit bookkeeping; the early answer reaches finishAfterAnswer.
  const init = body(service, 'async function initializeSteps(');
  const calls = [...init.matchAll(/\b(setUpProxy|finishAfterAnswer)\(([^;]*)\)/g)];
  expect(calls.length).toBeGreaterThanOrEqual(2);
  expect([...init.matchAll(/\bproxyStep\(sid, /g)].length).toBeGreaterThanOrEqual(2);
  for (const c of calls) expect(c[2], c[0]).toMatch(/\bexitOpts!?\b/);
});

test('a graceful shutdown waits for the exit checks still running after their answer', () => {
  expect(body(read('server.ts'), 'async function gracefulShutdown(')).toContain('drainBrowserFinishes(');
});

test('the check after an early answer ends before the guest stops holding its clients', () => {
  const cap = Number(/EARLY_CHECK = \{ capMs: ([\d_]+) \}/.exec(service)?.[1]?.replace(/_/g, ''));
  const hold = Number(/PT_EXIT_HOLD_WAIT_MS \|\| (\d+)/.exec(read('browsers/guest/cdp-proxy.cjs'))?.[1]);
  expect(cap).toBeGreaterThan(0);
  expect(hold).toBeGreaterThan(0);
  // The refusal is written within the cap plus one exec (10 s at most, ms in practice).
  expect(cap).toBeLessThan(hold);
});

test('failedNeverReady picks only failed browsers that were never made ready', () => {
  const fn = body(service, 'async function failedNeverReady(');
  expect(fn).toContain('isNull(browsers.readyAt)');
  expect(fn).toContain('isNotNull(browsers.failedAt)');
  expect(fn).toContain('isNull(sandboxes.deletedAt)');
});

test('failNeverReady fails a browser only while it was never made ready', () => {
  const fn = body(service, 'async function failNeverReady(');
  expect(fn).toContain('isNull(browsers.readyAt)');
  expect(fn).toContain('isNull(browsers.failedAt)');
  expect(fn).toContain('isNull(browsers.deletedAt)');
  expect(fn).toContain('.returning()');
});
