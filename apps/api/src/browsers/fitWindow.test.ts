// The control plane's side of a person's window (fitWindow.ts): a restore counts only when the guest says every
// window is back. A refusal (Chromium would not take the bounds, no session yet: exit 7) is asked again while the
// budget lasts; one that never clears is false, never a silent true (the security review of #4290).
import { afterEach, expect, test } from 'bun:test';
import { _test, restoreFittedWindows } from './fitWindow';

afterEach(() => _test.setExec(null));
const answers = (seq: Array<{ exit_code: number; stdout: string }>) => {
  const calls: string[] = [];
  _test.setExec(async (_sbx, cmd) => { calls.push(String(cmd.at(-1))); return seq.shift() ?? { exit_code: 7, stdout: 'fit x refused: still not' }; });
  return calls;
};

test('a refused restore is asked again, and true once the guest says every window is back', async () => {
  const calls = answers([
    { exit_code: 7, stdout: 'fit aa refused: 1 window(s) of hnd_A not put back (Chromium refused their bounds); trying again' },
    { exit_code: 0, stdout: 'fit bb: restored 1 window(s) of hnd_A (pt-window-fit/v1)' },
  ]);
  expect(await restoreFittedWindows('sbx_A', 'hnd_A', 2000)).toBe(true);
  expect(calls).toHaveLength(2);
  expect(JSON.parse(calls[0]!)).toEqual({ op: 'restore', handoff: 'hnd_A' });
});

test('a restore the guest keeps refusing is false at the end of its budget, never true', async () => {
  const calls = answers([]);
  const t0 = Date.now();
  expect(await restoreFittedWindows('sbx_A', 'hnd_A', 1200)).toBe(false);
  expect(calls.length).toBeGreaterThanOrEqual(2);
  expect(Date.now() - t0).toBeLessThan(2000);
});

test('a guest without its CDP proxy (exit 4) or one that never answers: false', async () => {
  answers([{ exit_code: 4, stdout: '' }, { exit_code: 4, stdout: '' }, { exit_code: 4, stdout: '' }, { exit_code: 4, stdout: '' }, { exit_code: 4, stdout: '' }]);
  expect(await restoreFittedWindows('sbx_A', 'hnd_A', 800)).toBe(false);
  _test.setExec(() => new Promise(() => {}));
  expect(await restoreFittedWindows('sbx_A', 'hnd_A', 600)).toBe(false);
});

test('a guest from before window fitting (exit 9) has nothing to put back: true at once, asked once, no 3 s wait', async () => {
  const calls = answers(Array.from({ length: 20 }, () => ({ exit_code: 9, stdout: '' })));
  const t0 = Date.now();
  expect(await restoreFittedWindows('sbx_A', 'hnd_A', 2000)).toBe(true);
  expect(calls).toHaveLength(1);
  expect(Date.now() - t0).toBeLessThan(500);
});
