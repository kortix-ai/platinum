// The in-guest release step (profileArchiveGuest.ts releaseHoldCmd), run for real: after a
// capture whose exec failed, it ends a capture still running and continues a supervisor shell
// that capture left stopped. The two are stand-ins with the same command lines; nothing else on
// the machine matches them. Linux only.

import { afterAll, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOLD_WATCHDOG_NAME, HOLD_WATCHDOG_SH, releaseHoldCmd } from './profileArchiveGuest';

const procs: ChildProcess[] = [];
afterAll(() => { for (const p of procs) { try { process.kill(p.pid!, 'SIGKILL'); } catch {} } });
const state = (pid: number) => { try { const s = readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2)[0]; } catch { return 'gone'; } };

test.skipIf(process.platform !== 'linux')('a failed capture\'s release continues the stopped supervisor and ends the capture', async () => {
  // bash's exec -a names the process: /proc/<pid>/cmdline then reads as the real ones do.
  const sup = spawn('bash', ['-c', 'exec -a "sh -c exec >>/var/log/pt-app.log 2>&1" sleep 300'], { stdio: 'ignore' });
  const cap = spawn('bash', ['-c', 'exec -a "node -e <script> archive-capture" sleep 300'], { stdio: 'ignore' });
  procs.push(sup, cap);
  await Bun.sleep(200);
  process.kill(sup.pid!, 'SIGSTOP');
  await Bun.sleep(100);
  expect(state(sup.pid!)).toBe('T');
  const [cmd, ...args] = releaseHoldCmd();
  expect(spawnSync(cmd, args).status).toBe(0);
  await Bun.sleep(200);
  expect(state(sup.pid!)).toBe('S');
  expect(['gone', 'Z']).toContain(state(cap.pid!));
});

/** The capture's watchdog as the guest script starts it: its own process group, named for release. */
const watchdog = (file: string, id: string, sup: number, sleepS: number) => {
  const w = spawn('sh', ['-c', HOLD_WATCHDOG_SH, HOLD_WATCHDOG_NAME, file, id, String(sup), String(sleepS)], { detached: true, stdio: 'ignore' });
  procs.push(w);
  return w;
};
const stoppedSupervisor = async () => {
  const sup = spawn('bash', ['-c', 'exec -a "sh -c exec >>/var/log/pt-app.log 2>&1" sleep 300'], { stdio: 'ignore' });
  procs.push(sup);
  await Bun.sleep(150);
  process.kill(sup.pid!, 'SIGSTOP');
  await Bun.sleep(50);
  return sup.pid!;
};

test.skipIf(process.platform !== 'linux')('a stale watchdog (its hold is no longer the current one) never lets the supervisor go; the current one does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-hold-'));
  const file = join(dir, 'hold');
  const sup = await stoppedSupervisor();
  writeFileSync(file, 'hold-new');
  watchdog(file, 'hold-old', sup, 0.3);
  await Bun.sleep(800);
  expect(state(sup)).toBe('T');
  expect(existsSync(file)).toBe(true);
  watchdog(file, 'hold-new', sup, 0.3);
  await Bun.sleep(800);
  expect(state(sup)).toBe('S');
  expect(existsSync(file)).toBe(false);
});

test.skipIf(process.platform !== 'linux')('the release after a failed capture ends that capture\'s watchdog too, so it cannot fire into a later save', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-hold-'));
  const file = join(dir, 'hold');
  writeFileSync(file, 'hold-1');
  const sup = await stoppedSupervisor();
  const w = watchdog(file, 'hold-1', sup, 300);
  await Bun.sleep(150);
  const [cmd, ...args] = releaseHoldCmd();
  expect(spawnSync(cmd, args).status).toBe(0);
  await Bun.sleep(200);
  expect(['gone', 'Z']).toContain(state(w.pid!));
  expect(state(sup)).toBe('S');
});
