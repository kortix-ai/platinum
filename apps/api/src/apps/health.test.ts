// How a VM is asked about its app without HTTP: the shell that finds its program, run on a made-up /proc by each shell
// this machine has, and how the answers are read. Run: bun test src/apps/health.test.ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALIVE_SH, cmdSaid, healthOf } from './health';

let root = '';
const put = (path: string, text: string) => writeFileSync(join(root, path), text);
const boot = (id: string, up: number) => { put('proc/sys/kernel/random/boot_id', `${id}\n`); put('proc/uptime', `${up}.42 99.10\n`); };
const end = (pid: number) => rmSync(join(root, 'proc', String(pid)), { recursive: true, force: true });
/** A process as /proc shows it. `out`: what its output goes to. */
function runs(pid: number, o: { name?: string; parent?: number; began?: number; state?: string; out?: string } = {}) {
  end(pid);
  mkdirSync(join(root, `proc/${pid}/fd`), { recursive: true });
  put(`proc/${pid}/stat`, `${pid} (${o.name ?? 'node'}) ${o.state ?? 'S'} ${o.parent ?? 1} ${pid} ${pid} 0 -1 4194560 1 0 0 0 7 3 0 0 20 0 11 0 ${o.began ?? 500} 1000 200 18446744073709551615\n`);
  symlinkSync(join(root, o.out ?? 'app.log'), join(root, `proc/${pid}/fd/1`));
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'alive-'));
  mkdirSync(join(root, 'proc/sys/kernel/random'), { recursive: true });
  put('app.log', ''); put('other.log', ''); boot('one', 5);
  runs(1, { name: 'pt-init', parent: 0, out: 'other.log' }); runs(40, { name: 'invm-agent', out: 'other.log' });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const shells = [['sh'], ['bash'], ['dash'], ['busybox', 'sh']].filter(([name]) => Bun.which(name!));
describe.each(shells.map((s) => [s.join(' '), s] as const))('the program, by %s', (_name, shell) => {
  const ask = () => {
    const r = Bun.spawnSync([...shell, '-c', ALIVE_SH, 'pt-alive', `${root}/proc`, `${root}/app.log`, `${root}/mark`, '30', '10']);
    expect(r.stderr.toString()).toBe('');
    return r.stdout.toString().trim();
  };

  test('is up once it has run for ten seconds, and has ended when it is gone', () => {
    expect(ask()).toBe('starting');
    runs(50);
    expect(ask()).toBe('new');
    boot('one', 14); expect(ask()).toBe('new');
    boot('one', 15); expect(ask()).toBe('up');
    end(50);
    expect(ask()).toBe('ended');
  });
  test('is not what it left behind, nor another process that was given its number', () => {
    runs(50); ask(); boot('one', 60);
    runs(51, { name: 'child' });
    expect(ask()).toBe('up');
    end(50);
    expect(ask()).toBe('ended');
    runs(50, { began: 900 });
    expect(ask()).toBe('ended');
  });
  test('is the first of several, whatever their numbers', () => {
    runs(300, { began: 700 }); runs(50, { began: 500 }); runs(6, { began: 900 }); ask(); boot('one', 60);
    end(300); end(6);
    expect(ask()).toBe('up');
    end(50);
    expect(ask()).toBe('ended');
  });
  test('that has died and is not reaped has ended', () => { runs(50); ask(); boot('one', 60); runs(50, { state: 'Z' }); expect(ask()).toBe('ended'); });
  test('that waits for its volumes is starting, however long that takes', () => { runs(50, { name: 'pt-app' }); boot('one', 600); expect(ask()).toBe('starting'); });
  test('that was never seen is none, after half a minute', () => { boot('one', 29); expect(ask()).toBe('starting'); boot('one', 30); expect(ask()).toBe('none'); });
  test('is looked for again after a boot', () => { runs(50); ask(); boot('two', 3); expect(ask()).toBe('new'); boot('two', 13); expect(ask()).toBe('up'); });
  test('that sends all it prints elsewhere is not found, whatever else pid 1 runs', () => { runs(50, { out: 'other.log' }); boot('one', 60); expect(ask()).toBe('none'); });
  test('can have any name', () => {
    runs(50, { name: 'a) S 7 (b\n* $(touch x) c' }); ask(); boot('one', 60);
    expect(ask()).toBe('up');
  });
});

test('what a release is asked for: its command, else its path, else whether its program runs', () => {
  expect(healthOf({ health_path: '/up' })).toEqual({ by: 'http', path: '/up' });
  expect(healthOf({ health_path: '/up', health_cmd: ['ask'] })).toEqual({ by: 'cmd', cmd: ['ask'] });
  expect(healthOf({ health_path: null, health_cmd: null })).toEqual({ by: 'program' });
});

test('a health command that prints more than is read is judged by how it ended, as any other', () => {
  // What the guest sends then (hosts/invm-agent execcap.go writeExecReply): the exit code, no output, and its own word in `error`.
  const large = { ok: false, error: 'output_too_large', output_too_large: true };
  expect(cmdSaid({ ...large, exit_code: 0 })).toEqual({ is: 'well' });
  expect(cmdSaid({ ...large, exit_code: 3 })).toEqual({ is: 'cmd_failed', detail: 'the health command exited 3', exit: 3 });
  expect(cmdSaid({ ...large, exit_code: -1, timed_out: true })).toEqual({ is: 'cmd_failed', detail: 'the health command was still running after 5 s' });
  expect(cmdSaid(large)).toEqual({ is: 'cmd_failed', detail: 'the health command printed too much for its result to be read' });
});

test('a health command is well when it exits 0, and otherwise says its last line', () => {
  expect(cmdSaid({ ok: true, exit_code: 0, stderr: 'a warning' })).toEqual({ is: 'well' });
  expect(cmdSaid({ ok: true, exit_code: 2, stdout: 'one\nno response\n' })).toEqual({ is: 'cmd_failed', detail: 'the health command exited 2: no response', exit: 2, printed: { stdout: 'one\nno response\n', stderr: '' } });
  expect(cmdSaid({ ok: false, exit_code: 127, error: 'no such file' })).toMatchObject({ detail: 'the health command exited 127: no such file' });
  expect(cmdSaid({ ok: false, exit_code: -1, error: 'timeout' })).toMatchObject({ detail: 'the health command was still running after 5 s' });
  expect(cmdSaid({ ok: false, error: 'fork failed' })).toBeNull();
});
