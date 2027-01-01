// Asking an app's program to end (askToEnd.ts): what the script does to the
// processes of a VM (for how long it is waited for: gracefulStop.int.test.ts). The script runs in a pid
// namespace of its own, where the test's shell is pid 1 as pt-init is: Linux only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASK_SH, programEnded } from './askToEnd';

test('only what the VM says itself is waited for: nobody answers, the script fails, or it says what makes no sense, and it is over', async () => {
  const says = (s: string | null) => programEnded('sbx_ask', 100, async () => s);
  expect([await says('ended'), await says('ending'), await says('younger')]).toEqual([true, false, false]);
  for (const s of [null, '', '-5', 'later']) expect(await says(s)).toBe(true);
  expect(await programEnded('sbx_ask', 100, async () => { throw new Error('no answer'); })).toBe(true);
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
    for (const f of readdirSync(dir)) if (f.startsWith('mark')) rmSync(join(dir, f));
    writeFileSync(join(dir, 'app.sh'), app);
    writeFileSync(join(dir, 'init.sh'), `cd ${dir}; ask() { ${shell} ask.sh "$PWD/mark" "$PWD/log" "\${1:-0}" >> out; }\n: > out; env --default-signal=INT sh app.sh </dev/null >log 2>&1 &\nsleep 0.5\n${then}\nkill -9 -1 2>/dev/null; true\n`);
    Bun.spawnSync([...own, 'sh', join(dir, 'init.sh')], { timeout: 20_000 });
    const lines = (f: string) => readFileSync(join(dir, f), 'utf8').trim().split('\n');
    return { said: lines('out'), log: lines('log') };
  };
  const on = canRun ? test : test.skip;
  const TRAPS = `trap 'echo term' TERM; trap 'echo int' INT; echo up; while :; do sleep 0.1; done`;

  on('a program that ends at the signal has ended in the first call', () => {
    expect(run(`trap 'echo bye; exit 0' TERM; while :; do sleep 0.1; done`, 'ask')).toEqual({ said: ['ended'], log: ['bye'] });
  });
  on('one that does not is asked once, however often it is looked at', () => {
    const r = run(TRAPS, 'ask; sleep 1; ask; ask');
    expect(r.log).toEqual(['up', 'term']);
    expect(r.said).toEqual(['ending', 'ending', 'ending']);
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
  on('asked by several at the same moment it still gets one signal', () => {
    // Two signals in a row can look like one to a shell: each that is sent is written down.
    const r = run(TRAPS, `{ echo 'kill() { echo "$1 $2" >> out; command kill "$@"; }'; cat ask.sh; } > a2; all=; for i in 1 2 3 4 5 6 7 8; do sh a2 "$PWD/mark" "$PWD/log" 0 >> out & all="$all $!"; done; wait $all`);
    expect(r.log).toEqual(['up', 'term']);
    expect([r.said.filter((l) => l.startsWith('-TERM')).length, r.said.filter((l) => l === 'ending').length]).toEqual([1, 8]);
  });
  on('a file of an earlier boot is none, and one that cannot be written sends no signal', () => {
    expect(run(TRAPS, 'for p in 1 2 3 4 5 6 7 8 9; do : > mark-another-boot-$p; done; ask')).toEqual({ said: ['ending'], log: ['up', 'term'] });
    expect(run(TRAPS, 'sh ask.sh "$PWD/none/mark" "$PWD/log" 0 >> out || echo refused >> out')).toEqual({ said: ['refused'], log: ['up'] });
  });
  on('a VM booted since it was sent is left alone: what runs there was not to end', () => {
    // The test's machine has been up for more than 20 s: half of what the row says will do, less will not.
    expect(run(TRAPS, 'read -r u _ < /proc/uptime; ask $((${u%%.*} * 2 + 9))')).toEqual({ said: ['younger'], log: ['up'] });
    expect(run(TRAPS, 'read -r u _ < /proc/uptime; ask $((${u%%.*} + 5))')).toEqual({ said: ['ending'], log: ['up', 'term'] });
    // One that has just booted.
    const young = (up: number) => run(TRAPS, `sed 's#/proc/uptime#uptime#' ask.sh > a2; echo '3.10 1' > uptime; sh a2 "$PWD/mark" "$PWD/log" ${up} >> out`);
    expect([young(4), young(3)]).toEqual([{ said: ['younger'], log: ['up'] }, { said: ['ending'], log: ['up', 'term'] }]);
  });
});
