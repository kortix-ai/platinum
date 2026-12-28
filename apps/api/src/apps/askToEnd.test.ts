// Asking an app's program to end (askToEnd.ts): how long it is waited for, and
// what the script does to the processes of a VM. The script runs in a pid
// namespace of its own, where the test's shell is pid 1 as pt-init is: Linux only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASK, ASK_SH, askToEnd } from './askToEnd';

describe('how long it is waited for', () => {
  let n = 0;
  const vm = () => `sbx_ask_${n++}`;
  const says = (s: string | null) => async () => s;

  test('it has ended: at once', async () => { expect(await askToEnd(vm(), says('ended'))).toBe(true); });
  test('still at it: not yet, until its ten seconds are over by the clock of its VM', async () => {
    const id = vm();
    expect([await askToEnd(id, says('0')), await askToEnd(id, says('9')), await askToEnd(id, says('10'))]).toEqual([false, false, true]);
  });
  test('asked by another control plane before: only what is left of the ten seconds', async () => { expect(await askToEnd(vm(), says('10'))).toBe(true); });
  test('nobody answers, the script fails, or it says what makes no sense: not waited for', async () => {
    expect(await askToEnd(vm(), async () => { throw new Error('no answer'); })).toBe(true);
    for (const s of [null, '', '-5', 'later']) expect(await askToEnd(vm(), says(s))).toBe(true);
  });
  test('a VM that always says it was just asked is not believed for longer, also when it is asked once a minute', async () => {
    for (const every of [1_000, 60_000]) {
      const id = vm();
      let t = 1_000_000, asks = 0;
      while (!await askToEnd(id, says('0'), () => t)) { asks++; t += every; }
      expect(asks).toBe(Math.ceil(ASK.maxMs / every));
    }
  });
});

const own = ['unshare', '--user', '--map-root-user', '--pid', '--fork', '--mount-proc'];
const canRun = process.platform === 'linux' && Bun.spawnSync([...own, 'true']).success;
if (!canRun) console.warn('[askToEnd] no pid namespace here: the script is not run');

describe('the script, among the processes of a VM', () => {
  let dir = '';
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'ask-')); writeFileSync(join(dir, 'ask.sh'), ASK_SH); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  /** `app` as pid 1's child with its output in the log, started as pt-app-launch does, then `then`, in which `ask` is one call of the script. */
  const run = (app: string, then: string, shell = 'sh') => {
    for (const f of ['log', 'mark', 'out']) rmSync(join(dir, f), { force: true });
    writeFileSync(join(dir, 'app.sh'), app);
    writeFileSync(join(dir, 'init.sh'), `cd ${dir}; ask() { ${shell} ask.sh "$PWD/mark" "$PWD/log" >> out; }\n: > out; env --default-signal=INT sh app.sh </dev/null >log 2>&1 &\nsleep 0.5\n${then}\nkill -9 -1 2>/dev/null; true\n`);
    Bun.spawnSync([...own, 'sh', join(dir, 'init.sh')], { timeout: 20_000 });
    const lines = (f: string) => readFileSync(join(dir, f), 'utf8').trim().split('\n');
    return { said: lines('out'), log: lines('log') };
  };
  const on = canRun ? test : test.skip;
  const TRAPS = `trap 'echo term' TERM; trap 'echo int' INT; echo up; while :; do sleep 0.1; done`;

  on('a program that ends at the signal has ended in the first call', () => {
    expect(run(`trap 'echo bye; exit 0' TERM; while :; do sleep 0.1; done`, 'ask')).toEqual({ said: ['ended'], log: ['bye'] });
  });
  on('one that does not is asked once, however often it is looked at, and the seconds are told', () => {
    const r = run(TRAPS, 'ask; sleep 1; ask; ask');
    expect(r.log).toEqual(['up', 'term']);
    expect(Number(r.said[0])).toBe(0);
    expect(Number(r.said[2])).toBeGreaterThanOrEqual(1);
  });
  on('one whose shell dies of the signal: what the shell ran is asked as well', () => {
    const r = run(`sh -c "${TRAPS.replaceAll('"', '\\"')}"; echo never`, 'ask; ask');
    expect(r.log).toEqual(['up', 'term']);
    expect(r.said).toHaveLength(2);
  });
  on('a postgres is asked with the signal at which it does not wait for its clients', () => {
    expect(run(`printf postgres > /proc/$$/comm; ${TRAPS}`, 'ask').log).toEqual(['up', 'int']);
  });
  on('a process with another output, or below the program, is left alone', () => {
    const r = run(`sh -c "trap 'echo child' TERM; while :; do sleep 0.1; done" & ${TRAPS}`, `(trap 'echo x > other' TERM; while :; do sleep 0.1; done) >/dev/null 2>&1 &\nask; [ -e other ] && echo touched >> out`);
    expect(r.log).toEqual(['up', 'term']);
    expect(r.said).toHaveLength(1);
  });
  on('a mark of an earlier boot is none, and one that cannot be written sends no signal', () => {
    expect(run(TRAPS, 'echo "another-boot 1 1 2 3 4 5 6 7 8 9" > mark; ask')).toEqual({ said: ['0'], log: ['up', 'term'] });
    expect(run(TRAPS, 'mkdir mark; ask || echo refused >> out; rmdir mark')).toEqual({ said: ['refused'], log: ['up'] });
  });
});
